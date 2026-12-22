"use strict";
const express = require("express");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");
const QRCode = require("qrcode");
const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");

const PORT = Number(process.env.PORT || 8788);
const API_ID = Number(process.env.TELEGRAM_API_ID || 0);
const API_HASH = process.env.TELEGRAM_API_HASH || "";
const API_SECRET = process.env.ACCOUNT_SERVICE_SECRET || "";
const DB_PATH = process.env.DB_PATH || path.join(process.cwd(), "data", "accounts.sqlite");
const KEY = Buffer.from(process.env.SESSION_ENCRYPTION_KEY || "", "base64");
const CONFIGURED = Boolean(API_ID && API_HASH && API_SECRET && KEY.length === 32);

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.exec("CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, label TEXT NOT NULL, session_enc TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, last_used_at TEXT); CREATE TABLE IF NOT EXISTS chat_sends (chat_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, sent_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS chat_sends_v2 (account_id TEXT NOT NULL, chat_id TEXT NOT NULL, sent_at INTEGER NOT NULL, PRIMARY KEY(account_id, chat_id));");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "64kb" }));
function auth(req, res, next) {
  const supplied = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(supplied), b = Buffer.from(API_SECRET);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "unauthorized" });
  next();
}
app.use("/v1", (req, res, next) => { if (!CONFIGURED) return res.status(503).json({ error: "service_waiting_for_secrets" }); auth(req, res, next); });

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map(x => x.toString("base64")).join(".");
}
function decrypt(value) {
  const [iv, tag, body] = value.split(".").map(x => Buffer.from(x, "base64"));
  const decipher = crypto.createDecipheriv("aes-256-gcm", KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}
function makeClient(session = "") {
  return new TelegramClient(new StringSession(session), API_ID, API_HASH, { connectionRetries: 3, requestRetries: 1, autoReconnect: true });
}
function saveAccount(client, user) {
  const accountId = crypto.randomUUID();
  const label = [user.username ? "@" + user.username : null, user.firstName, user.lastName].filter(Boolean).join(" ") || String(user.id);
  db.prepare("INSERT INTO accounts(id,label,session_enc) VALUES(?,?,?)").run(accountId, label, encrypt(client.session.save()));
  return { accountId, label };
}
function safeError(error) {
  const message = String(error?.errorMessage || error?.message || "telegram_error");
  return message.replace(/\s+/g, " ").slice(0, 180);
}
async function withClient(accountId, fn) {
  const row = db.prepare("SELECT session_enc FROM accounts WHERE id=?").get(accountId);
  if (!row) throw Object.assign(new Error("account_not_found"), { status: 404 });
  const client = makeClient(decrypt(row.session_enc));
  await client.connect();
  try {
    if (!await client.checkAuthorization()) throw new Error("telegram_session_expired");
    db.prepare("UPDATE accounts SET last_used_at=CURRENT_TIMESTAMP WHERE id=?").run(accountId);
    return await fn(client);
  } finally { await client.disconnect().catch(() => {}); }
}
function normalizeChat(dialog) {
  const e = dialog.entity;
  if (!e || !(e.className === "Chat" || (e.className === "Channel" && (e.megagroup || e.broadcast)))) return null;
  return { id: String(dialog.id), title: String(dialog.title || e.title || "Без названия"), kind: e.broadcast ? "channel" : "group", writableHint: !(e.defaultBannedRights && e.defaultBannedRights.sendMessages) };
}

const pending = new Map();
app.post("/v1/connect", (req, res) => {
  const connectId = crypto.randomUUID();
  const entry = { status: "starting", qrUrl: null, qrImage: null, error: null, passwordWaiter: null, client: null, mode: "qr" };
  pending.set(connectId, entry);
  res.status(202).json({ connectId, status: "starting", note: "Scan in Telegram Settings > Devices > Link Desktop Device." });
  (async () => {
    const client = makeClient("");
    entry.client = client;
    try {
      await client.connect();
      const user = await client.signInUserWithQrCode({ apiId: API_ID, apiHash: API_HASH }, {
        qrCode: async code => {
          const url = "tg://login?token=" + code.token.toString("base64url");
          entry.qrUrl = url;
          entry.qrImage = await QRCode.toDataURL(url, { errorCorrectionLevel: "M", margin: 2, width: 280 });
          entry.status = "waiting_for_scan";
        },
        password: async () => {
          entry.status = "waiting_for_2fa";
          return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("2FA password entry timed out")), 120000);
            entry.passwordWaiter = value => { clearTimeout(timer); entry.passwordWaiter = null; resolve(value); };
          });
        },
        onError: async error => { entry.error = error.message; return true; }
      });
      const saved = saveAccount(client, user || await client.getMe());
      entry.status = "connected";
      entry.accountId = saved.accountId;
      entry.label = saved.label;
    } catch (error) {
      entry.status = "failed";
      entry.error = error.message;
    } finally { await client.disconnect().catch(() => {}); entry.client = null; }
  })();
});

app.post("/v1/connect/phone", async (req, res) => {
  const phoneNumber = String(req.body?.phoneNumber || "").trim();
  if (!/^\+[1-9]\d{7,14}$/.test(phoneNumber)) return res.status(400).json({ error: "phone_number_must_be_e164" });
  const connectId = crypto.randomUUID();
  const entry = { status: "starting", mode: "phone", phoneNumber, phoneCodeHash: null, qrUrl: null, qrImage: null, error: null, client: null };
  pending.set(connectId, entry);
  res.status(202).json({ connectId, status: "starting", note: "Telegram will send a login code to your Telegram app or SMS." });
  (async () => {
    const client = makeClient("");
    entry.client = client;
    try {
      await client.connect();
      const sent = await client.sendCode({ apiId: API_ID, apiHash: API_HASH }, phoneNumber);
      entry.phoneCodeHash = sent.phoneCodeHash;
      entry.status = "waiting_for_code";
    } catch (error) {
      entry.status = "failed";
      entry.error = safeError(error);
      await client.disconnect().catch(() => {});
      entry.client = null;
    }
  })();
});

app.post("/v1/connect/:id/code", async (req, res) => {
  const p = pending.get(req.params.id);
  const code = String(req.body?.code || "").trim();
  if (!p || p.mode !== "phone" || p.status !== "waiting_for_code" || !p.client || !p.phoneCodeHash) return res.status(409).json({ error: "phone_code_not_expected" });
  if (!/^\d{4,8}$/.test(code)) return res.status(400).json({ error: "invalid_code_format" });
  try {
    const user = await p.client.signIn({ phoneNumber: p.phoneNumber, phoneCodeHash: p.phoneCodeHash, phoneCode: code });
    const saved = saveAccount(p.client, user || await p.client.getMe());
    p.status = "connected";
    p.accountId = saved.accountId;
    p.label = saved.label;
    await p.client.disconnect().catch(() => {});
    p.client = null;
    res.json({ status: p.status, accountId: p.accountId, label: p.label });
  } catch (error) {
    const message = safeError(error);
    if (/SESSION_PASSWORD_NEEDED/i.test(message)) {
      p.status = "waiting_for_2fa";
      return res.status(202).json({ status: p.status, note: "Two-step verification password required. Submit it only through this HTTPS service." });
    }
    p.error = message;
    if (/PHONE_CODE_INVALID|PHONE_CODE_EXPIRED|PHONE_CODE_EMPTY/i.test(message)) {
      p.status = "waiting_for_code";
      return res.status(400).json({ error: message, status: p.status });
    }
    p.status = "failed";
    await p.client.disconnect().catch(() => {});
    p.client = null;
    res.status(400).json({ error: message, status: p.status });
  }
});

app.get("/v1/connect/:id", (req, res) => {
  const p = pending.get(req.params.id);
  if (!p) return res.status(404).json({ error: "connect_not_found" });
  res.json({ status: p.status, mode: p.mode, qrUrl: p.qrUrl, qrImage: p.qrImage, accountId: p.accountId, label: p.label, error: p.error });
});
app.post("/v1/connect/:id/password", async (req, res) => {
  const p = pending.get(req.params.id);
  if (!p || p.status !== "waiting_for_2fa" || typeof req.body.password !== "string" || !req.body.password) return res.status(400).json({ error: "password_not_expected" });
  if (p.mode === "phone") {
    try {
      const user = await p.client.signInWithPassword({ apiId: API_ID, apiHash: API_HASH }, { password: async () => req.body.password });
      const saved = saveAccount(p.client, user || await p.client.getMe());
      p.status = "connected";
      p.accountId = saved.accountId;
      p.label = saved.label;
      await p.client.disconnect().catch(() => {});
      p.client = null;
      return res.json({ status: p.status, accountId: p.accountId, label: p.label });
    } catch (error) {
      const message = safeError(error);
      p.status = /PASSWORD_HASH_INVALID/i.test(message) ? "waiting_for_2fa" : "failed";
      return res.status(400).json({ error: message, status: p.status });
    }
  }
  if (!p.passwordWaiter) return res.status(409).json({ error: "password_prompt_expired" });
  p.passwordWaiter(req.body.password);
  res.json({ accepted: true });
});
app.delete("/v1/connect/:id", async (req, res) => {
  const p = pending.get(req.params.id);
  if (!p) return res.status(404).json({ error: "connect_not_found" });
  p.passwordWaiter?.("");
  await p.client?.disconnect().catch(() => {});
  pending.delete(req.params.id);
  res.json({ cancelled: true });
});

app.get("/v1/accounts", (req, res) => res.json({ accounts: db.prepare("SELECT id,label,created_at,last_used_at FROM accounts ORDER BY created_at DESC").all() }));
app.get("/v1/accounts/:id/chats", async (req, res, next) => {
  try {
    const chats = await withClient(req.params.id, async client => (await client.getDialogs({ limit: 200 })).map(normalizeChat).filter(Boolean));
    res.json({ chats });
  } catch (e) { next(e); }
});
app.post("/v1/accounts/:id/broadcast", async (req, res, next) => {
  const { chatIds, message, recipientsConsented } = req.body || {};
  if (recipientsConsented !== true) return res.status(400).json({ error: "recipient_consent_required" });
  if (!Array.isArray(chatIds) || chatIds.length < 1 || chatIds.length > 20) return res.status(400).json({ error: "chatIds_must_contain_1_to_20_chats" });
  if (typeof message !== "string" || !message.trim() || message.length > 4096) return res.status(400).json({ error: "message_must_be_1_to_4096_characters" });
  const uniqueIds = [...new Set(chatIds.map(String))];
  try {
    const results = await withClient(req.params.id, async client => {
      const dialogs = await client.getDialogs({ limit: 200 });
      const allowed = new Map(dialogs.map(d => [String(d.id), d]).filter(([, d]) => normalizeChat(d)));
      const report = [];
      for (const chatId of uniqueIds) {
        const dialog = allowed.get(chatId);
        if (!dialog) { report.push({ chatId, status: "skipped", reason: "not_a_group_or_channel_in_this_account" }); continue; }
        const previous = db.prepare("SELECT sent_at FROM chat_sends_v2 WHERE account_id=? AND chat_id=?").get(req.params.id, chatId);
        if (previous && Date.now() - previous.sent_at < 86400000) { report.push({ chatId, status: "skipped", reason: "24h_safety_cooldown" }); continue; }
        try {
          await client.sendMessage(dialog.entity, { message: message.trim() });
          db.prepare("INSERT INTO chat_sends_v2(account_id,chat_id,sent_at) VALUES(?,?,?) ON CONFLICT(account_id,chat_id) DO UPDATE SET sent_at=excluded.sent_at").run(req.params.id, chatId, Date.now());
          report.push({ chatId, status: "sent" });
          await new Promise(resolve => setTimeout(resolve, 3000));
        } catch (error) {
          const flood = Number(error.seconds || 0);
          report.push({ chatId, status: "failed", reason: flood ? "telegram_flood_wait" : "telegram_rejected_message", retryAfterSeconds: flood || undefined });
          if (flood || /CHAT_WRITE_FORBIDDEN|USER_BANNED_IN_CHANNEL|SLOWMODE_WAIT/i.test(error.message || "")) break;
        }
      }
      return report;
    });
    res.json({ results, sent: results.filter(x => x.status === "sent").length });
  } catch (e) { next(e); }
});
app.delete("/v1/accounts/:id", async (req, res, next) => {
  try {
    // Remove the encrypted local session; the account owner must also revoke this device in Telegram Settings > Devices.
    db.prepare("DELETE FROM chat_sends WHERE account_id=?").run(req.params.id);
    db.prepare("DELETE FROM chat_sends_v2 WHERE account_id=?").run(req.params.id);
    const result = db.prepare("DELETE FROM accounts WHERE id=?").run(req.params.id);
    if (!result.changes) return res.status(404).json({ error: "account_not_found" });
    res.json({ disconnected: true, note: "Local session deleted. Also remove the device in Telegram Settings > Devices." });
  } catch (e) { next(e); }
});
app.get("/health", (_req, res) => res.json({ service: "WORLD TG MAILER ACCOUNT CONNECTOR", status: CONFIGURED ? "configured" : "waiting_for_secrets" }));
app.use((err, _req, res, _next) => {
  const status = Number(err.status || 500);
  if (status >= 500) console.error("account-service error:", err.message);
  res.status(status).json({ error: status >= 500 ? "internal_error" : err.message });
});
app.listen(PORT, () => console.log("Account connector listening on " + PORT));
