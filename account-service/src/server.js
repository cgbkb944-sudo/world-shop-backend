"use strict";
const express = require("express");
const crypto = require("node:crypto");
const QRCode = require("qrcode");
const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");

const PORT = Number(process.env.PORT || 8788);
const API_ID = Number(process.env.TELEGRAM_API_ID || process.env.API_ID || 0);
const API_HASH = process.env.TELEGRAM_API_HASH || process.env.API_HASH || "";
const API_SECRET = process.env.ACCOUNT_SERVICE_SECRET || "";
const D1_API_URL = process.env.D1_API_URL || "";
const D1_API_SECRET = process.env.D1_API_SECRET || API_SECRET;
const KEY = Buffer.from(process.env.SESSION_ENCRYPTION_KEY || "", "base64");
const CONFIGURED = Boolean(API_ID && API_HASH && API_SECRET && KEY.length === 32 && D1_API_URL && D1_API_SECRET);

async function dbCall(action, data = {}) {
  const response = await fetch((D1_API_URL.endsWith("/") ? D1_API_URL.slice(0, -1) : D1_API_URL) + "/db", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + D1_API_SECRET }, body: JSON.stringify({ action, ...data }) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || "database_request_failed");
  return payload.result;
}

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
  return new TelegramClient(new StringSession(session), API_ID, API_HASH, { connectionRetries: 5, requestRetries: 5, retryDelay: 1000, timeout: 30, autoReconnect: true });
}
async function saveAccount(client, user) {
  const accountId = crypto.randomUUID();
  const label = [user.username ? "@" + user.username : null, user.firstName, user.lastName].filter(Boolean).join(" ") || String(user.id);
  await dbCall("account_insert", { id: accountId, label, session_enc: encrypt(client.session.save()) });
  return { accountId, label };
}
function safeError(error) {
  const message = String(error?.errorMessage || error?.message || "telegram_error");
  return message.replace(/\s+/g, " ").slice(0, 180);
}
async function withClient(accountId, fn) {
  const row = await dbCall("account_get", { id: accountId });
  if (!row) throw Object.assign(new Error("account_not_found"), { status: 404 });
  const client = makeClient(decrypt(row.session_enc));
  await client.connect();
  try {
    if (!await client.checkAuthorization()) throw new Error("telegram_session_expired");
    await dbCall("account_touch", { id: accountId });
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
      entry.status = "connecting_to_telegram";
      await client.connect();
      entry.status = "requesting_qr";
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
      const saved = await saveAccount(client, user || await client.getMe());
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
      entry.status = "connecting_to_telegram";
      await client.connect();
      entry.status = "requesting_phone_code";
      const sent = await client.sendCode({ apiId: API_ID, apiHash: API_HASH }, phoneNumber);
      entry.phoneCodeHash = sent.phoneCodeHash;
      const tlName = value => value ? (value.className || value.constructor?.name || value._ || null) : null;
      const sentType = tlName(sent.type) || "unknown";
      const nextType = tlName(sent.nextType);
      const typeFields = sent.type && typeof sent.type === "object" ? Object.keys(sent.type) : [];
      const sentClass = tlName(sent);
      const deliveryLabels = {
        SentCodeTypeApp: "Код отправлен в служебный чат Telegram на другом устройстве, где уже выполнен вход.",
        SentCodeTypeSms: "Telegram выбрал доставку по SMS на указанный номер.",
        SentCodeTypeCall: "Telegram выбрал голосовой звонок с кодом.",
        SentCodeTypeFlashCall: "Telegram выбрал автоматический проверочный звонок.",
        SentCodeTypeMissedCall: "Telegram выбрал проверочный пропущенный звонок.",
        SentCodeTypeEmailCode: "Telegram выбрал подтверждение через электронную почту."
      };
      entry.deliveryType = sentType;
      entry.nextDeliveryType = nextType;
      entry.deliveryHint = deliveryLabels[sentType] || "Telegram принял запрос и выбрал способ доставки: " + sentType + ". Проверь активные устройства Telegram и системные SMS.";
      if (sent.timeout) entry.deliveryHint += " Повторная попытка может быть доступна через " + sent.timeout + " сек.";
      console.log("Telegram login code request accepted; response class:", sentClass || "unknown", "delivery type:", sentType, "delivery constructor:", sent.type?.constructor?.name || "none", "type fields:", typeFields.join(",") || "none", "next type:", nextType || "none");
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
    const saved = await saveAccount(p.client, user || await p.client.getMe());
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
  res.json({ status: p.status, mode: p.mode, qrUrl: p.qrUrl, qrImage: p.qrImage, deliveryType: p.deliveryType, nextDeliveryType: p.nextDeliveryType, deliveryHint: p.deliveryHint, accountId: p.accountId, label: p.label, error: p.error });
});
app.post("/v1/connect/:id/password", async (req, res) => {
  const p = pending.get(req.params.id);
  if (!p || p.status !== "waiting_for_2fa" || typeof req.body.password !== "string" || !req.body.password) return res.status(400).json({ error: "password_not_expected" });
  if (p.mode === "phone") {
    try {
      const user = await p.client.signInWithPassword({ apiId: API_ID, apiHash: API_HASH }, { password: async () => req.body.password });
      const saved = await saveAccount(p.client, user || await p.client.getMe());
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

app.get("/v1/accounts", async (req, res, next) => { try { res.json({ accounts: await dbCall("account_list") }); } catch (e) { next(e); } });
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
        const previous = await dbCall("cooldown_get", { account_id: req.params.id, chat_id: chatId });
        if (previous && Date.now() - previous.sent_at < 86400000) { report.push({ chatId, status: "skipped", reason: "24h_safety_cooldown" }); continue; }
        try {
          await client.sendMessage(dialog.entity, { message: message.trim() });
          await dbCall("cooldown_set", { account_id: req.params.id, chat_id: chatId, sent_at: Date.now() });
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
    const result = await dbCall("account_delete", { id: req.params.id });
    if (!result || !result.meta || result.meta.changes === 0) return res.status(404).json({ error: "account_not_found" });
    res.json({ disconnected: true, note: "Local session deleted. Also remove the device in Telegram Settings > Devices." });
  } catch (e) { next(e); }
});
app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Telegram Mailer</title>
<style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:#08111f;color:#e8f1ff;font:15px system-ui,Arial,sans-serif}
main{max-width:760px;margin:0 auto;padding:24px 16px 60px}.brand{font-size:24px;font-weight:800;letter-spacing:.3px}.muted{color:#8fa4bf}.panel{background:#101d30;border:1px solid #203653;border-radius:16px;padding:18px;margin:16px 0}
h2{font-size:18px;margin:0 0 12px}input,textarea,button{font:inherit;border-radius:10px;padding:12px;border:1px solid #304b6d;background:#0a1728;color:#e8f1ff;width:100%;margin:6px 0}
button{background:#087fbd;border:0;font-weight:700;cursor:pointer}button.secondary{background:#203653}button:disabled{opacity:.5}
.chat{display:flex;gap:10px;align-items:center;padding:9px 0;border-bottom:1px solid #203653}.chat input{width:auto}.status{padding:10px;border-radius:10px;background:#0a1728;margin-top:10px;white-space:pre-wrap}.hidden{display:none}.row{display:flex;gap:8px}.row>*{flex:1}
</style></head><body><main>
<div class="brand">WORLD TG MAILER</div><div class="muted">Подключение личного Telegram-аккаунта и отправка в выбранные группы</div>
<section class="panel" id="auth"><h2>Доступ владельца</h2><input id="token" type="password" placeholder="Ключ доступа сервиса" autocomplete="current-password"><button id="login" type="button">Войти</button><div id="authstatus" class="status" role="status" aria-live="polite">Введи ключ доступа и нажми «Войти».</div><div class="muted">Ключ хранится только в этой вкладке браузера.</div></section>
<div id="app" class="hidden">
<section class="panel"><h2>1. Подключить личный Telegram</h2><div class="row"><button class="secondary" id="chooseQr" type="button">Войти по QR-коду</button><button class="secondary" id="choosePhone" type="button">Войти по номеру</button></div><div id="qrMode" class="hidden"><button id="startQr" type="button">Создать QR-код</button><div id="qrbox" class="hidden"><img id="qrimg" alt="QR-код для входа в Telegram" style="display:block;width:280px;max-width:100%;margin:12px auto;background:#fff;padding:10px;border-radius:12px"><div class="muted">Открой Telegram на телефоне → Настройки → Устройства → Подключить устройство и отсканируй QR-код.</div></div></div><div id="phoneMode" class="hidden"><input id="phone" placeholder="+375XXXXXXXXX" inputmode="tel"><button id="start">Получить код Telegram</button><div id="codebox" class="hidden"><input id="code" placeholder="Код из Telegram" inputmode="numeric"><button id="submitcode">Подтвердить код</button></div></div><div id="passbox" class="hidden"><input id="password" type="password" placeholder="Пароль двухэтапной проверки"><button id="submitpass">Подтвердить пароль</button></div><div id="connectstatus" class="status">Выбери способ входа.</div></section>
<section class="panel"><h2>2. Подключённые аккаунты</h2><button class="secondary" id="refresh">Обновить аккаунты</button><div id="accounts"></div></section>
<section class="panel"><h2>3. Выбрать группы и каналы</h2><div class="muted">Показываются только группы и каналы, где подключённый аккаунт состоит. Личные сообщения не поддерживаются.</div><div id="chats"></div></section>
<section class="panel"><h2>4. Сообщение</h2><textarea id="message" rows="5" maxlength="4096" placeholder="Текст сообщения (до 4096 символов)"></textarea><label><input id="consent" type="checkbox" style="width:auto"> Подтверждаю, что получатели согласились получать такие сообщения и правила чатов это разрешают.</label><button id="send">Отправить в выбранные чаты</button><div id="result" class="status">Отправка ещё не запускалась.</div></section>
</div></main>
<script>
let key=sessionStorage.getItem("mailer_key")||"", currentConnect="", currentAccount="";
const el=id=>document.getElementById(id);
async function api(path,opts={}){const r=await fetch("/v1"+path,{...opts,headers:{"Content-Type":"application/json","Authorization":"Bearer "+key,...(opts.headers||{})}});const d=await r.json().catch(()=>({error:"bad_response"}));if(!r.ok)throw new Error(d.error||("HTTP "+r.status));return d}
function status(id,msg){el(id).textContent=msg}
async function loadAccounts(){const d=await api("/accounts");el("accounts").replaceChildren();d.accounts.forEach(a=>{const b=document.createElement("button");b.className="secondary";b.textContent=a.label+" — открыть чаты";b.onclick=()=>loadChats(a.id);el("accounts").append(b)})}
async function loadChats(id){currentAccount=id;status("result","Аккаунт выбран. Загрузка чатов…");const d=await api("/accounts/"+encodeURIComponent(id)+"/chats");el("chats").replaceChildren();d.chats.forEach(c=>{const lab=document.createElement("label");lab.className="chat";const cb=document.createElement("input");cb.type="checkbox";cb.value=c.id;cb.style.width="auto";const span=document.createElement("span");span.textContent=c.title+" ("+c.kind+")";lab.append(cb,span);el("chats").append(lab)});status("result","Загружено чатов: "+d.chats.length+". Выбери не более 20.") }
el("login").onclick=async()=>{key=el("token").value.trim();if(!key){status("authstatus","Введи ключ доступа.");el("token").focus();return}const button=el("login");button.disabled=true;button.textContent="Проверяю ключ…";status("authstatus","Проверяю доступ к сервису…");try{await loadAccounts();sessionStorage.setItem("mailer_key",key);el("auth").classList.add("hidden");el("app").classList.remove("hidden")}catch(e){sessionStorage.removeItem("mailer_key");status("authstatus","Не удалось войти: "+e.message+" — проверь ключ и подключение. Если ошибка повторится, сообщи этот текст.");}finally{button.disabled=false;button.textContent="Войти"}};
if(key){el("token").value=key;el("login").click()}
el("refresh").onclick=()=>loadAccounts().catch(e=>status("result",e.message));
el("chooseQr").onclick=()=>{el("qrMode").classList.remove("hidden");el("phoneMode").classList.add("hidden");status("connectstatus","Выбран вход по QR-коду.")};
el("choosePhone").onclick=()=>{el("phoneMode").classList.remove("hidden");el("qrMode").classList.add("hidden");status("connectstatus","Выбран вход по номеру телефона.")};
el("startQr").onclick=async()=>{el("qrbox").classList.remove("hidden");el("qrimg").removeAttribute("src");try{const d=await api("/connect",{method:"POST",body:JSON.stringify({})});currentConnect=d.connectId;status("connectstatus","Создаю QR-код…");pollConnect()}catch(e){status("connectstatus","Не удалось создать QR-код: "+e.message)}};
el("start").onclick=async()=>{el("codebox").classList.add("hidden");el("passbox").classList.add("hidden");try{const d=await api("/connect/phone",{method:"POST",body:JSON.stringify({phoneNumber:el("phone").value.trim()})});currentConnect=d.connectId;status("connectstatus","Запрашиваю код у Telegram…");pollConnect()}catch(e){status("connectstatus","Не удалось запросить код: "+e.message)}};
async function pollConnect(){for(let i=0;i<90;i++){await new Promise(r=>setTimeout(r,2000));try{const d=await api("/connect/"+currentConnect);status("connectstatus","Статус: "+d.status+(d.error?"\\n"+d.error:""));if(d.qrImage){el("qrbox").classList.remove("hidden");if(el("qrimg").src!==d.qrImage)el("qrimg").src=d.qrImage}if(d.status==="waiting_for_code"){el("codebox").classList.remove("hidden");if(d.deliveryHint)status("connectstatus","Статус: код запрошен.\\n"+d.deliveryHint+"\\n\\nЕсли указан Telegram App — проверь служебный чат Telegram на другом устройстве с активным входом. SMS придёт только если Telegram выбрал SMS.");return}if(d.status==="waiting_for_2fa"){el("passbox").classList.remove("hidden");return}if(d.status==="connected"){await loadAccounts();return}if(d.status==="failed")return}catch(e){status("connectstatus","Ошибка проверки входа: "+e.message);return}}status("connectstatus","Время ожидания истекло. Запусти подключение заново.")}
el("submitcode").onclick=async()=>{try{const d=await api("/connect/"+currentConnect+"/code",{method:"POST",body:JSON.stringify({code:el("code").value.trim()})});status("connectstatus",d.status);if(d.status==="waiting_for_2fa"){el("passbox").classList.remove("hidden");return}await loadAccounts()}catch(e){status("connectstatus",e.message)}};
el("submitpass").onclick=async()=>{try{const d=await api("/connect/"+currentConnect+"/password",{method:"POST",body:JSON.stringify({password:el("password").value})});el("password").value="";status("connectstatus",d.status||"Пароль принят");await loadAccounts()}catch(e){status("connectstatus",e.message)}};
el("send").onclick=async()=>{const ids=[...el("chats").querySelectorAll('input[type="checkbox"]:checked')].map(x=>x.value);if(!currentAccount)return status("result","Сначала выбери аккаунт.");if(ids.length<1||ids.length>20)return status("result","Выбери от 1 до 20 чатов.");if(!el("message").value.trim())return status("result","Введи текст сообщения.");if(!el("consent").checked)return status("result","Подтверди согласие получателей.");el("send").disabled=true;try{const d=await api("/accounts/"+encodeURIComponent(currentAccount)+"/broadcast",{method:"POST",body:JSON.stringify({chatIds:ids,message:el("message").value,recipientsConsented:true})});status("result","Успешно отправлено: "+d.sent+"\\n"+JSON.stringify(d.results,null,2))}catch(e){status("result",e.message)}finally{el("send").disabled=false}};
</script></body></html>`);
});
app.get("/health", (_req, res) => res.json({ service: "WORLD TG MAILER ACCOUNT CONNECTOR", status: CONFIGURED ? "configured" : "waiting_for_secrets" }));
app.use((err, _req, res, _next) => {
  const status = Number(err.status || 500);
  if (status >= 500) console.error("account-service error:", err.message);
  res.status(status).json({ error: status >= 500 ? "internal_error" : err.message });
});
app.listen(PORT, () => console.log("Account connector listening on " + PORT));
