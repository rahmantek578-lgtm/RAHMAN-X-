import "dotenv/config";
import express from "express";
import pino from "pino";
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  default as makeWASocket,
  DisconnectReason,
  useMultiFileAuthState
} from "@whiskeysockets/baileys";
import { config, messages } from "./config.js";

const app = express();
const logger = pino({ level: process.env.LOG_LEVEL || "info" });
const sessions = new Map();
const groupSettings = new Map();
const warnings = new Map();
const recentMessages = new Map();
const panelSessions = new Map();
const panelPassword = process.env.PANEL_PASSWORD || config.apiToken;

app.use(express.json({ limit: "32kb" }));

function safePhone(value) {
  return String(value || "").replace(/\D/g, "").slice(0, 15);
}

function authorized(req, res, next) {
  const cookie = req.headers.cookie || "";
  const match = cookie.match(/(?:^|;\\s*)sx_session=([a-f0-9]+)/);
  const session = match ? panelSessions.get(match[1]) : null;
  if (!session || session.expiresAt < Date.now()) {
    if (match) panelSessions.delete(match[1]);
    return res.status(401).json({ ok: false, error: "ابتدا وارد پنل مدیریت شو / Please sign in." });
  }
  next();
}

function getText(message) {
  const m = message?.message || {};
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ""
  ).trim();
}

function getGroupSettings(groupJid) {
  if (!groupSettings.has(groupJid)) {
    groupSettings.set(groupJid, { antiLink: true, antiSpam: true, antiBadWords: true });
  }
  return groupSettings.get(groupJid);
}

async function isGroupAdmin(sock, groupJid, participant) {
  try {
    const metadata = await sock.groupMetadata(groupJid);
    const member = metadata.participants.find(p => p.id === participant);
    return Boolean(member && (member.admin === "admin" || member.admin === "superadmin"));
  } catch {
    return false;
  }
}

async function sendWarning(sock, groupJid, participant, key, lang = "fa") {
  const warningKey = groupJid + ":" + participant;
  const count = (warnings.get(warningKey) || 0) + 1;
  warnings.set(warningKey, count);
  const text = messages[lang].warning
    .replace("{count}", String(count))
    .replace("{max}", String(config.maxWarnings));
  await sock.sendMessage(groupJid, { text }).catch(() => {});
  if (count >= config.maxWarnings) {
    await sock.groupParticipantsUpdate(groupJid, [participant], "remove").catch(() => {});
    warnings.delete(warningKey);
  }
}

async function handleGroupMessage(sock, sessionPhone, msg) {
  const groupJid = msg.key.remoteJid;
  if (!groupJid?.endsWith("@g.us") || msg.key.fromMe) return;

  const participant = msg.key.participant || msg.key.remoteJid;
  const text = getText(msg);
  const settings = getGroupSettings(groupJid);
  const senderIsAdmin = await isGroupAdmin(sock, groupJid, participant);
  const command = text.match(/^\.(antilink|status)(?:\s+(on|off))?$/i);

  if (command && senderIsAdmin) {
    const action = (command[2] || "").toLowerCase();
    if (command[1].toLowerCase() === "antilink" && action) {
      settings.antiLink = action === "on";
      await sock.sendMessage(groupJid, {
        text: messages.fa[settings.antiLink ? "enabled" : "disabled"]
      });
      return;
    }
    if (command[1].toLowerCase() === "status") {
      await sock.sendMessage(groupJid, {
        text: messages.fa.status.replace("{antiLink}", settings.antiLink ? "فعال / ON" : "خاموش / OFF")
      });
      return;
    }
  } else if (command && !senderIsAdmin) {
    await sock.sendMessage(groupJid, { text: messages.fa.adminOnly });
    return;
  }

  if (senderIsAdmin || !text) return;

  let violation = false;
  if (settings.antiLink && config.linkPattern.test(text)) violation = true;
  if (settings.antiBadWords && config.blockedWords.some(word => word && text.toLowerCase().includes(word.toLowerCase()))) {
    violation = true;
  }

  if (settings.antiSpam) {
    const now = Date.now();
    const key = groupJid + ":" + participant;
    const entries = (recentMessages.get(key) || []).filter(t => now - t < config.spamWindowMs);
    entries.push(now);
    recentMessages.set(key, entries);
    if (entries.length > config.spamMessageLimit) violation = true;
  }

  if (violation) {
    await sock.sendMessage(groupJid, { delete: msg.key }).catch(() => {});
    await sendWarning(sock, groupJid, participant, msg.key);
  }
}

async function startSession(phone, requestPairing = false) {
  if (sessions.has(phone)) return sessions.get(phone).pairingCode || null;

  const authPath = path.resolve(config.sessionDirectory, phone);
  await fs.mkdir(authPath, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(authPath);
  const sock = makeWASocket({
    auth: state,
    logger: logger.child({ phone }),
    printQRInTerminal: false,
    browser: ["SENTINEL-X", "Chrome", "1.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  const record = { sock, pairingCode: null, phone };
  sessions.set(phone, record);
  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("messages.upsert", async ({ messages: incoming, type }) => {
    if (type !== "notify") return;
    for (const msg of incoming) {
      try { await handleGroupMessage(sock, phone, msg); }
      catch (error) { logger.error({ error, phone }, "Message handler failed"); }
    }
  });

  sock.ev.on("connection.update", async update => {
    const { connection, lastDisconnect } = update;
    if (connection === "open") logger.info({ phone }, "WhatsApp connected");
    if (connection === "close") {
      sessions.delete(phone);
      const status = lastDisconnect?.error?.output?.statusCode;
      if (status !== DisconnectReason.loggedOut) {
        setTimeout(() => startSession(phone).catch(err => logger.error(err)), 3000);
      } else {
        logger.warn({ phone }, "Session logged out; remove its local session and pair again");
      }
    }
  });

  if (requestPairing && !state.creds.registered) {
    await new Promise(resolve => setTimeout(resolve, 1200));
    record.pairingCode = await sock.requestPairingCode(phone);
  }
  return record.pairingCode;
}

app.post("/login", (req, res) => {
  if (!panelPassword) return res.status(503).json({ ok: false, error: "رمز مدیریت روی سرور تنظیم نشده است." });
  const supplied = Buffer.from(String(req.body?.password || ""));
  const expected = Buffer.from(panelPassword);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return res.status(401).json({ ok: false, error: "رمز مدیریت نادرست است." });
  }
  const sessionId = randomBytes(32).toString("hex");
  panelSessions.set(sessionId, { expiresAt: Date.now() + 8 * 60 * 60 * 1000 });
  res.setHeader("Set-Cookie", `sx_session=${sessionId}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=28800`);
  res.json({ ok: true });
});

app.post("/logout", (req, res) => {
  const match = (req.headers.cookie || "").match(/(?:^|;\\s*)sx_session=([a-f0-9]+)/);
  if (match) panelSessions.delete(match[1]);
  res.setHeader("Set-Cookie", "sx_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0");
  res.json({ ok: true });
});

app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="fa" dir="rtl">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#090d18">
<title>SENTINEL-X | Control Center</title>
<style>
:root{color-scheme:dark;--bg:#090d18;--panel:#111a2b;--line:#26344d;--muted:#9aabc4;--cyan:#48d9e8;--blue:#6488ff;--green:#48d597}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 85% 0%,#172b4b 0,transparent 42%),var(--bg);color:#eef5ff;font-family:Tahoma,Arial,sans-serif;min-height:100vh}
.wrap{max-width:1050px;margin:auto;padding:28px 18px 55px}.top{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:13px}.logo{width:52px;height:52px;border-radius:17px;background:linear-gradient(135deg,var(--cyan),var(--blue));display:grid;place-items:center;color:#07111e;font-size:27px;font-weight:900;box-shadow:0 8px 30px #48d9e833}
h1{font-size:23px;letter-spacing:1.5px;margin:0}.sub{color:var(--muted);font-size:12px;margin-top:5px}
.pill{border:1px solid var(--line);border-radius:30px;padding:9px 13px;color:var(--muted);font-size:12px}
.hero{padding:42px 0 27px}.eyebrow{color:var(--cyan);font-size:12px;letter-spacing:2px;font-weight:bold}.hero h2{font-size:clamp(27px,5vw,43px);line-height:1.35;margin:12px 0}.hero p{color:var(--muted);line-height:1.9;max-width:650px;margin:0}
.grid{display:grid;grid-template-columns:1.1fr .9fr;gap:17px;margin-top:22px}.card{background:linear-gradient(150deg,#152138,#101827);border:1px solid var(--line);border-radius:20px;padding:22px;box-shadow:0 16px 45px #0003}
.card h3{font-size:17px;margin:0 0 8px}.hint{font-size:12px;color:var(--muted);line-height:1.8;margin:0 0 18px}
.statusline{display:flex;align-items:center;gap:10px;margin-top:18px}.dot{width:10px;height:10px;border-radius:50%;background:#e6b65c;box-shadow:0 0 14px currentColor}.statusText{font-weight:bold}.metrics{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:20px}.metric{background:#0b1322;border:1px solid var(--line);border-radius:14px;padding:14px}.metric small{display:block;color:var(--muted);margin-bottom:8px}.metric b{font-size:22px}
label{display:block;color:#c9d7eb;font-size:12px;margin:14px 0 7px}
.loginShade{position:fixed;inset:0;z-index:20;background:#050914eF;display:grid;place-items:center;padding:18px;backdrop-filter:blur(12px)}.loginCard{width:min(420px,100%);background:linear-gradient(150deg,#17243b,#0d1524);border:1px solid #344968;border-radius:22px;padding:25px;box-shadow:0 25px 90px #0009}.loginCard h2{margin:0 0 8px}.loginCard p{color:var(--muted);font-size:12px;line-height:1.8}.loginError{color:#ff929c;font-size:12px;min-height:18px;margin-top:10px}.topActions{display:flex;gap:8px;align-items:center}.smallBtn{width:auto;margin:0;padding:9px 13px;background:#18263d;color:#dceaff;border:1px solid var(--line)}.hidden{display:none!important}input{width:100%;padding:13px 14px;border-radius:12px;border:1px solid #31425e;background:#0a1220;color:white;font-size:15px;outline:none}input:focus{border-color:var(--cyan)}
button{width:100%;border:0;border-radius:12px;padding:14px;margin-top:15px;background:linear-gradient(100deg,var(--cyan),#8295ff);color:#07111e;font-size:14px;font-weight:900;cursor:pointer}button:disabled{opacity:.55;cursor:wait}
.notice{display:none;margin-top:14px;padding:13px;border-radius:12px;background:#0a1322;border:1px solid var(--line);line-height:1.8;overflow-wrap:anywhere}.code{font-size:24px;letter-spacing:4px;color:var(--cyan);font-weight:bold;direction:ltr;text-align:center;padding:12px}
.features{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:17px}.feature{padding:17px;border-radius:16px;border:1px solid var(--line);background:#0e1727}.feature b{display:block;margin-bottom:7px}.feature span{font-size:12px;color:var(--muted);line-height:1.7}
footer{text-align:center;color:#72839c;font-size:11px;margin-top:28px;line-height:2}
@media(max-width:720px){.grid{grid-template-columns:1fr}.features{grid-template-columns:1fr}.hero{padding-top:32px}.wrap{padding-inline:14px}}
</style></head>
<body>
<div class="loginShade" id="loginShade"><form class="loginCard" id="loginForm"><div class="logo">X</div><h2 style="margin-top:16px">ورود مدیر / Admin Login</h2><p>برای محافظت از اتصال واتساپ، رمز مدیریت را وارد کن. این رمز با کلید داخلی API فرق دارد و در صفحه عمومی نمایش داده نمی‌شود.</p><label for="adminPassword">رمز مدیریت / Admin password</label><input id="adminPassword" type="password" autocomplete="current-password" required><button id="loginBtn" type="submit">ورود امن / SECURE LOGIN</button><div class="loginError" id="loginError"></div></form></div>
<main class="wrap">
<header class="top"><div class="brand"><div class="logo">X</div><div><h1>SENTINEL-X</h1><div class="sub">WHATSAPP GROUP SECURITY • CONTROL CENTER</div></div></div><div class="topActions"><div class="pill">🛡️ Protect Your Group</div><button class="smallBtn" id="logoutBtn">خروج / Logout</button></div></header>
<section class="hero"><div class="eyebrow">SMART GROUP PROTECTION</div><h2>امنیت گروهت، تحت کنترل توست.</h2><p>پنل رسمی SENTINEL-X برای بررسی وضعیت سرور و شروع اتصال واتساپ. ساده، سریع و با هویت مستقل برند رحمان.</p></section>
<section class="grid">
<div class="card"><h3>وضعیت سیستم <span style="color:var(--cyan)">/ SYSTEM STATUS</span></h3><p class="hint">وضعیت سرویس از سرور خوانده می‌شود.</p>
<div class="statusline"><span class="dot" id="dot"></span><span class="statusText" id="status">در حال بررسی...</span></div>
<div class="metrics"><div class="metric"><small>اتصال‌های فعال / Connected</small><b id="count">—</b></div><div class="metric"><small>نام سیستم / Service</small><b style="font-size:17px">SENTINEL-X</b></div></div>
</div>
<div class="card"><h3>اتصال واتساپ <span style="color:var(--cyan)">/ PAIR DEVICE</span></h3><p class="hint">پس از ورود مدیر، شماره را با کد کشور وارد کن و کد اتصال را دریافت کن.</p>
<form id="pairForm"><label for="phone">شماره واتساپ با کد کشور / Phone number</label><input id="phone" inputmode="numeric" autocomplete="tel" placeholder="مثلاً 937XXXXXXXX" required>
<button id="submit" type="submit">دریافت کد اتصال / GET PAIRING CODE</button></form><div class="notice" id="notice" role="status"></div>
</div></section>
<section class="features"><div class="feature"><b>🔗 ضدلینک / Anti-link</b><span>کنترل لینک‌های ارسالی در گروه</span></div><div class="feature"><b>⚡ ضداسپم / Anti-spam</b><span>شناسایی پیام‌های پیاپی و مزاحم</span></div><div class="feature"><b>🛡️ مدیریت گروه / Moderation</b><span>ابزارهای پایه محافظت و اخطار</span></div></section>
<footer>SENTINEL-X © 2026 • Created by RAIS RAHMAN<br>این پنل نسخهٔ اولیه است؛ قابلیت‌ها ممکن است در حال توسعه باشند.</footer>
</main>
<script>
const statusEl=document.getElementById("status"),countEl=document.getElementById("count"),dot=document.getElementById("dot");
async function refresh(){try{const r=await fetch("/health",{cache:"no-store"});if(!r.ok)throw new Error();const d=await r.json();statusEl.textContent="سرور فعال است / SERVER ONLINE";dot.style.background="var(--green)";countEl.textContent=d.connectedSessions??0}catch{statusEl.textContent="سرور در دسترس نیست / OFFLINE";dot.style.background="#e36b78";countEl.textContent="—"}}
refresh();setInterval(refresh,15000);
const loginShade=document.getElementById("loginShade");
document.getElementById("loginForm").addEventListener("submit",async e=>{e.preventDefault();const btn=document.getElementById("loginBtn"),err=document.getElementById("loginError");btn.disabled=true;err.textContent="در حال بررسی...";try{const r=await fetch("/login",{method:"POST",headers:{"Content-Type":"application/json"},credentials:"same-origin",body:JSON.stringify({password:document.getElementById("adminPassword").value})});const d=await r.json();if(!r.ok)throw new Error(d.error||"ورود ناموفق بود");loginShade.classList.add("hidden");err.textContent="";}catch(x){err.textContent=x.message;}finally{btn.disabled=false;}});
document.getElementById("logoutBtn").addEventListener("click",async()=>{await fetch("/logout",{method:"POST",credentials:"same-origin"});loginShade.classList.remove("hidden");document.getElementById("adminPassword").value="";});
document.getElementById("pairForm").addEventListener("submit",async e=>{e.preventDefault();const btn=document.getElementById("submit"),box=document.getElementById("notice");box.style.display="block";box.textContent="درخواست در حال ارسال است...";btn.disabled=true;
try{const r=await fetch("/pair",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({phone:document.getElementById("phone").value})});const d=await r.json();if(!r.ok)throw new Error(d.error||"درخواست ناموفق بود");box.innerHTML='<div>کد اتصال / PAIRING CODE</div><div class="code"></div><div>در واتساپ به بخش دستگاه‌های متصل برو و گزینهٔ اتصال با شماره را انتخاب کن.</div>';box.querySelector(".code").textContent=d.pairingCode}catch(err){box.textContent="خطا: "+err.message}finally{btn.disabled=false}});
</script></body></html>`);
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    name: "SENTINEL-X",
    connectedSessions: [...sessions.values()].filter(s => s.sock.user).length
  });
});

app.post("/pair", authorized, async (req, res) => {
  const phone = safePhone(req.body?.phone);
  if (phone.length < 8) {
    return res.status(400).json({ ok: false, error: "Send a valid phone number with country code, digits only." });
  }
  try {
    const code = await startSession(phone, true);
    if (!code) return res.status(409).json({ ok: false, error: "This number is already paired or connecting." });
    res.json({ ok: true, phone, pairingCode: code, message: "Enter this code in WhatsApp > Linked devices > Link a device." });
  } catch (error) {
    sessions.delete(phone);
    logger.error({ error, phone }, "Pairing request failed");
    res.status(500).json({ ok: false, error: "Pairing could not be started. Check server logs." });
  }
});

async function restoreSessions() {
  await fs.mkdir(config.sessionDirectory, { recursive: true });
  const entries = await fs.readdir(config.sessionDirectory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && /^\d{8,15}$/.test(entry.name)) {
      startSession(entry.name).catch(error => logger.error({ error }, "Session restore failed"));
    }
  }
}

app.listen(config.port, "0.0.0.0", async () => {
  logger.info({ port: config.port }, "SENTINEL-X server started");
  await restoreSessions().catch(error => logger.error(error, "Session restore failed"));
});
