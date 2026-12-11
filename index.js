import "dotenv/config";
import express from "express";
import pino from "pino";
import fs from "node:fs/promises";
import path from "node:path";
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

app.use(express.json({ limit: "32kb" }));

function safePhone(value) {
  return String(value || "").replace(/\D/g, "").slice(0, 15);
}

function authorized(req, res, next) {
  const supplied = req.get("x-api-token") || req.query.token;
  if (!config.apiToken || supplied !== config.apiToken) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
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
  await sock.sendMessage(groupJid, { text }, { quoted: { key, message: { conversation: "" } } }).catch(() => {});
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
  const command = text.match(/^\.(antilink|status|security)(?:\s+(on|off))?$/i);

  if (command && senderIsAdmin) {
    const action = (command[2] || "").toLowerCase();
    if (command[1].toLowerCase() === "antilink" && action) {
      settings.antiLink = action === "on";
      await sock.sendMessage(groupJid, {
        text: messages.fa[settings.antiLink ? "enabled" : "disabled"]
      });
      return;
    }
    if (command[1].toLowerCase() === "status" || command[1].toLowerCase() === "security") {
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
