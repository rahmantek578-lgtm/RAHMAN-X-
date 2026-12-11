import "dotenv/config";
import express from "express";
import pino from "pino";
import fs from "node:fs/promises";
import path from "node:path";
import * as baileys from "@whiskeysockets/baileys";

const makeWASocket =
  typeof baileys.default === "function" ? baileys.default :
  typeof baileys.default?.default === "function" ? baileys.default.default :
  baileys.makeWASocket;

const { DisconnectReason, useMultiFileAuthState } = baileys;
import { config, messages } from "./config.js";

const app = express();
const logger = pino({ level: process.env.LOG_LEVEL || "info" });
const sessions = new Map();
const groupSettings = new Map();
const warnings = new Map();
const recentMessages = new Map();
const pairAttempts = new Map();

app.use(express.json({ limit: "32kb" }));

function safePhone(value) {
  return String(value || "").replace(/\D/g, "").slice(0, 15);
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
      if (state.creds.registered && status !== DisconnectReason.loggedOut) {
        setTimeout(() => startSession(phone).catch(err => logger.error(err)), 3000);
      } else {
        logger.warn({ phone, status, reason: lastDisconnect?.error?.message }, "Unregistered pairing session closed; waiting for a fresh pairing request");
      }
    }
  });

  if (requestPairing && !state.creds.registered) {
    await new Promise(resolve => setTimeout(resolve, 1200));
    record.pairingCode = await sock.requestPairingCode(phone);
  }
  return record.pairingCode;
}

app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="fa" dir="rtl">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#0b1020">
<title>SENTINEL-X | Pairing Center</title>
<style>
:root{color-scheme:dark;--bg:#0b1020;--surface:#121a2c;--surface2:#172239;--line:#293751;--text:#f3f6ff;--muted:#a3afc4;--accent:#77e3d0;--accent2:#8da7ff;--good:#54d6a0;--bad:#ff7e8b;--shadow:0 22px 65px #02061180}
:root.light{color-scheme:light;--bg:#f2f5fb;--surface:#fff;--surface2:#f6f8fc;--line:#dce3ef;--text:#172238;--muted:#64748b;--accent:#087f78;--accent2:#526fe0;--good:#16885d;--bad:#c63c52;--shadow:0 18px 45px #20365c16}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 80% -10%,#253d6b70,transparent 42%),var(--bg);color:var(--text);font-family:Tahoma,Arial,sans-serif;min-height:100vh;transition:background .2s,color .2s}
a{color:inherit;text-decoration:none}.shell{max-width:1180px;margin:auto;padding:22px 20px 60px}
.nav{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:12px 0 22px;border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:12px}.logo{width:48px;height:48px;border-radius:15px;display:grid;place-items:center;background:linear-gradient(135deg,var(--accent),var(--accent2));color:#071321;font-size:25px;font-weight:1000;box-shadow:0 8px 28px #68d9c52b}
.brand strong{display:block;font-size:19px;letter-spacing:2px}.brand small{display:block;color:var(--muted);font-size:10px;letter-spacing:1.2px;margin-top:4px;direction:ltr}
.navright{display:flex;align-items:center;gap:10px}.navlink{font-size:12px;color:var(--muted);padding:9px 11px;border-radius:10px}.navlink:hover{background:var(--surface2);color:var(--text)}
.theme{border:1px solid var(--line);background:var(--surface);color:var(--text);padding:10px 13px;border-radius:11px;font:inherit;font-size:12px;cursor:pointer}
.hero{padding:42px 0 27px;display:flex;align-items:end;justify-content:space-between;gap:22px}.eyebrow{color:var(--accent);font-size:11px;font-weight:bold;letter-spacing:2px;direction:ltr;text-align:right}.hero h1{font-size:clamp(27px,5vw,42px);line-height:1.4;margin:10px 0}.hero p{max-width:650px;color:var(--muted);font-size:13px;line-height:2;margin:0}
.online{white-space:nowrap;border:1px solid #54d6a04c;color:var(--good);background:#54d6a012;border-radius:30px;padding:10px 14px;font-size:11px;direction:ltr}
.layout{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(270px,.75fr);gap:18px;align-items:start}
.card{background:linear-gradient(145deg,var(--surface),var(--surface2));border:1px solid var(--line);border-radius:20px;padding:23px;box-shadow:var(--shadow)}
.cardhead{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px}.card h2{font-size:18px;margin:0}.tag{font-size:10px;color:var(--accent);border:1px solid #77e3d04a;padding:6px 9px;border-radius:30px;direction:ltr}
.desc{color:var(--muted);font-size:12px;line-height:1.9;margin:8px 0 20px}
.server{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 14px;border:1px solid var(--line);background:var(--bg);border-radius:13px;margin:15px 0 20px}.server small{display:block;color:var(--muted);font-size:10px;margin-bottom:5px}.server b{font-size:13px}.serverstate{color:var(--good);font-size:11px;direction:ltr}
label{display:block;font-size:12px;font-weight:bold;margin:16px 0 8px}
input{width:100%;padding:15px;border:1px solid var(--line);background:var(--bg);border-radius:12px;color:var(--text);font:inherit;font-size:16px;direction:ltr;text-align:left;outline:none}input:focus{border-color:var(--accent);box-shadow:0 0 0 3px #77e3d018}
.help{color:var(--muted);font-size:10px;line-height:1.8;margin-top:7px}
.primary{width:100%;margin-top:17px;padding:15px;border:0;border-radius:12px;background:linear-gradient(100deg,var(--accent),var(--accent2));color:#071321;font-size:13px;font-weight:900;cursor:pointer}.primary:disabled{opacity:.55;cursor:wait}
.result{display:none;margin-top:16px;padding:15px;border:1px solid var(--line);background:var(--bg);border-radius:13px;line-height:1.8;font-size:12px;overflow-wrap:anywhere}.paircode{font-size:27px;letter-spacing:5px;font-weight:900;text-align:center;color:var(--accent);direction:ltr;padding:12px 0}
.copy{display:block;margin:5px auto 0;padding:9px 15px;border:1px solid var(--line);border-radius:9px;background:var(--surface2);color:var(--text);font-size:11px;cursor:pointer}
.sidecard{margin-bottom:16px}.sidecard h3{font-size:14px;margin:0 0 13px}.steps{padding:0 19px 0 0;margin:0;color:var(--muted);font-size:11px;line-height:2.25}.steps li{padding-right:3px;margin-bottom:5px}.tip{padding:12px;border-radius:12px;background:#77e3d012;border:1px solid #77e3d02e;color:var(--muted);font-size:11px;line-height:1.9;margin-top:14px}
.stats{display:grid;grid-template-columns:1fr 1fr;gap:11px;margin-top:18px}.stat{background:var(--bg);border:1px solid var(--line);border-radius:13px;padding:13px}.stat small{display:block;color:var(--muted);font-size:10px;margin-bottom:8px}.stat b{font-size:19px}
.features{display:grid;grid-template-columns:repeat(3,1fr);gap:13px;margin-top:18px}.feature{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:17px}.feature strong{display:block;font-size:12px;margin-bottom:7px}.feature span{font-size:10px;color:var(--muted);line-height:1.8}
.faq{margin-top:18px}.faq details{border-top:1px solid var(--line);padding:13px 0}.faq summary{cursor:pointer;font-size:12px;font-weight:bold}.faq details p{color:var(--muted);font-size:11px;line-height:1.9}
footer{text-align:center;color:var(--muted);font-size:10px;line-height:2.2;margin-top:35px}
@media(max-width:780px){.layout{grid-template-columns:1fr}.hero{display:block;padding-top:32px}.online{display:inline-block;margin-top:16px}.features{grid-template-columns:1fr}.navlink{display:none}.shell{padding-inline:14px}.card{padding:18px}}
</style></head>
<body><main class="shell">
<header class="nav"><div class="brand"><div class="logo">X</div><div><strong>SENTINEL-X</strong><small>WHATSAPP SECURITY • PAIRING CENTER</small></div></div><div class="navright"><a class="navlink" href="#connect">اتصال دستگاه</a><a class="navlink" href="#security">امکانات امنیتی</a><button class="theme" id="themeBtn" type="button">روشن / تاریک</button></div></header>
<section class="hero"><div><div class="eyebrow">SMART WHATSAPP GROUP PROTECTION</div><h1>مرکز اتصال SENTINEL-X</h1><p>شماره واتساپ خودت را وارد کن، کد اتصال را دریافت کن و دستگاه خودت را به ربات وصل کن. / Enter your own WhatsApp number to generate a pairing code.</p></div><div class="online" id="serverBadge">● CHECKING SERVER</div></section>
<section class="layout">
<div class="card" id="connect"><div class="cardhead"><h2>ساخت کد اتصال</h2><span class="tag">PAIR DEVICE</span></div><p class="desc">برای هر شماره، اتصال جداگانه ساخته می‌شود. شماره را همراه با کد کشور وارد کن؛ علامت + و فاصله لازم نیست.</p>
<div class="server"><div><small>سرور انتخاب‌شده / SELECTED SERVER</small><b>SENTINEL-X • MAIN SERVER</b></div><span class="serverstate">● AUTO</span></div>
<form id="pairForm"><label for="phone">شماره واتساپ / WHATSAPP NUMBER</label><input id="phone" inputmode="numeric" autocomplete="tel" maxlength="16" placeholder="937XXXXXXXX" required><div class="help">نمونه: 937XXXXXXXX — کد کشور را در ابتدای شماره بنویس.</div><button class="primary" id="submit" type="submit">دریافت کد اتصال / GENERATE PAIR CODE</button></form>
<div class="result" id="result" role="status" aria-live="polite"></div>
</div>
<aside>
<div class="card sidecard"><h3>راهنمای اتصال / HOW TO CONNECT</h3><ol class="steps"><li>واتساپ را در گوشی خود باز کن.</li><li>بخش «دستگاه‌های متصل» را باز کن.</li><li>گزینه «اتصال دستگاه» را انتخاب کن.</li><li>گزینه «اتصال با شماره تلفن» را بزن.</li><li>کد نمایش‌داده‌شده را فقط در واتساپ خودت وارد کن.</li></ol><div class="tip">🔒 کد اتصال محرمانه است. آن را برای هیچ‌کس نفرست و فقط در برنامه رسمی واتساپ وارد کن.</div></div>
<div class="card"><h3>وضعیت سرویس / SERVICE STATUS</h3><div class="stats"><div class="stat"><small>اتصال‌های فعال / CONNECTED</small><b id="count">—</b></div><div class="stat"><small>نام سیستم / SERVICE</small><b style="font-size:14px">SENTINEL-X</b></div></div></div>
</aside></section>
<section class="features" id="security"><div class="feature"><strong>🔗 ضدلینک / ANTI-LINK</strong><span>کنترل لینک‌های ناخواسته در گروه‌های تحت مدیریت ربات.</span></div><div class="feature"><strong>⚡ ضداسپم / ANTI-SPAM</strong><span>شناسایی پیام‌های پیاپی و مزاحمت‌های تکراری.</span></div><div class="feature"><strong>🛡️ مدیریت گروه / MODERATION</strong><span>ابزارهای پایه برای مدیران و تنظیمات امنیتی گروه.</span></div></section>
<section class="card faq"><h2 style="font-size:15px;margin:0 0 8px">پرسش‌های رایج / FAQ</h2><details><summary>اگر کد اتصال ساخته نشد چه کنم؟</summary><p>چند دقیقه بعد دوباره امتحان کن. اگر خطا ادامه داشت، مدیر سرویس باید گزارش خطای سرور را بررسی کند.</p></details><details><summary>آیا باید شماره شخص دیگری را وارد کنم؟</summary><p>خیر. فقط شماره واتساپی را وارد کن که مالک آن هستی یا اجازه روشن و مشخص برای اتصالش داری.</p></details></section>
<footer>SENTINEL-X © 2026 • Created by RAIS RAHMAN<br>Protect Your Group. • استفاده مسئولانه و مطابق قوانین واتساپ.</footer>
</main>
<script>
const root=document.documentElement;
document.getElementById("themeBtn").addEventListener("click",()=>{root.classList.toggle("light")});
const statusEl=document.getElementById("serverBadge"),countEl=document.getElementById("count");
async function refresh(){try{const r=await fetch("/health",{cache:"no-store"});if(!r.ok)throw new Error();const d=await r.json();statusEl.textContent="● SERVER ONLINE";countEl.textContent=d.connectedSessions??0}catch{statusEl.textContent="● SERVER OFFLINE";countEl.textContent="—"}}
refresh();setInterval(refresh,15000);
document.getElementById("pairForm").addEventListener("submit",async e=>{e.preventDefault();const btn=document.getElementById("submit"),box=document.getElementById("result");box.style.display="block";box.textContent="درخواست در حال بررسی است... / REQUESTING";btn.disabled=true;
try{const r=await fetch("/pair",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({phone:document.getElementById("phone").value})});const d=await r.json();if(!r.ok)throw new Error(d.error||"اتصال شروع نشد.");box.innerHTML='<div style="text-align:center">کد اتصال شما / YOUR PAIRING CODE</div><div class="paircode"></div><button class="copy" type="button">کپی کد / COPY CODE</button><div style="text-align:center;color:var(--muted)">کد را فقط در واتساپ خودت وارد کن.</div>';box.querySelector(".paircode").textContent=d.pairingCode;box.querySelector(".copy").addEventListener("click",async()=>{await navigator.clipboard.writeText(d.pairingCode);box.querySelector(".copy").textContent="کپی شد / COPIED"});}catch(err){box.textContent="خطا / ERROR: "+err.message;}finally{btn.disabled=false}});
</script></body></html>`);
});
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    name: "SENTINEL-X",
    connectedSessions: [...sessions.values()].filter(s => s.sock.user).length
  });
});

app.post("/pair", async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const recent = (pairAttempts.get(ip) || []).filter(t => now - t < 15 * 60 * 1000);
  if (recent.length >= 5) return res.status(429).json({ ok: false, error: "تعداد درخواست زیاد است؛ ۱۵ دقیقه بعد دوباره تلاش کن. / Too many requests; try again in 15 minutes." });
  recent.push(now);
  pairAttempts.set(ip, recent);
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
    logger.error({ err: error, phone }, "Pairing request failed");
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
