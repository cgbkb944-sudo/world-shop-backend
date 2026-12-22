const API = "https://api.telegram.org";

export default {
  async scheduled(controller, env, ctx) {
    if (!env.TELEGRAM_BOT_TOKEN || !env.WEBHOOK_SECRET || !env.DB) return;
    const marker = await env.DB.prepare("SELECT state FROM admin_state WHERE admin_id='__webhook_setup__'").first();
    if (marker?.state === "registered") return;
    const webhookUrl = "https://world-tg-mailer.worldtgshop.workers.dev";
    await tg(env, "setWebhook", { url: webhookUrl, secret_token: env.WEBHOOK_SECRET, allowed_updates: ["message"] });
    const info = await tg(env, "getWebhookInfo", {});
    if (info.url !== webhookUrl) throw new Error("Telegram webhook URL verification failed");
    await env.DB.prepare("INSERT INTO admin_state(admin_id,state,updated_at) VALUES('__webhook_setup__','registered',CURRENT_TIMESTAMP) ON CONFLICT(admin_id) DO UPDATE SET state='registered',updated_at=CURRENT_TIMESTAMP").run();
  },
  async fetch(request, env) {
    if (request.method === "GET") {
      return Response.json({
        service: "WORLD TG MAILER",
        status: env.TELEGRAM_BOT_TOKEN ? "configured" : "waiting_for_telegram_token",
        database: Boolean(env.DB)
      });
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    if (!env.TELEGRAM_BOT_TOKEN) return new Response("Telegram bot token is not configured", { status: 503 });
    const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (env.WEBHOOK_SECRET && secret !== env.WEBHOOK_SECRET) return new Response("Forbidden", { status: 403 });
    let update;
    try { update = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
    try {
      if (update.message) await handleMessage(update.message, env);
      return new Response("ok");
    } catch (e) {
      console.error("Update failed", e);
      return new Response("ok");
    }
  }
};

const isAdmin = (id, env) => (env.ADMIN_IDS || "8127900151").split(",").map(x => x.trim()).filter(Boolean).includes(String(id));
async function tg(env, method, body) {
  const r = await fetch(`${API}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  });
  const data = await r.json();
  if (!data.ok) throw new Error(data.description || "Telegram API error");
  return data.result;
}
async function say(env, chat_id, text, extra = {}) {
  return tg(env, "sendMessage", { chat_id, text, ...extra });
}
async function handleMessage(m, env) {
  const id = String(m.chat.id), from = m.from || {}, text = (m.text || "").trim();
  const cmd = text.split(/\s+/)[0].split("@")[0].toLowerCase();

  if (cmd === "/start") {
    await env.DB.prepare(`INSERT INTO subscribers(chat_id,username,first_name,status,updated_at)
      VALUES(?,?,?,'active',CURRENT_TIMESTAMP)
      ON CONFLICT(chat_id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name,status='active',updated_at=CURRENT_TIMESTAMP`)
      .bind(id, from.username || null, from.first_name || null).run();
    await say(env, id, "Вы подписаны на рассылку. Чтобы отказаться, отправьте /stop.");
    return;
  }
  if (cmd === "/stop") {
    await env.DB.prepare("UPDATE subscribers SET status='stopped',updated_at=CURRENT_TIMESTAMP WHERE chat_id=?").bind(id).run();
    await say(env, id, "Вы отписаны от рассылки. Для повторной подписки отправьте /start.");
    return;
  }
  if (!isAdmin(from.id, env)) return;

  if (cmd === "/help") {
    await say(env,id,"Команды администратора:\n/stats — статистика\n/broadcast — начать рассылку\n/cancel — отменить подготовку\n\nПосле /broadcast отправьте боту сообщение, фото, видео или документ. Затем подтвердите отправку командой /confirm.");
    return;
  }
  if (cmd === "/stats") {
    const row = await env.DB.prepare("SELECT COUNT(*) total, SUM(status='active') active, SUM(status='stopped') stopped FROM subscribers").first();
    const campaigns = await env.DB.prepare("SELECT COUNT(*) total, COALESCE(SUM(sent),0) sent, COALESCE(SUM(failed),0) failed FROM campaigns").first();
    await say(env,id,`Подписчики: ${row.total || 0}\nАктивные: ${row.active || 0}\nОтписались: ${row.stopped || 0}\nКампаний: ${campaigns.total || 0}\nДоставлено: ${campaigns.sent}\nОшибок: ${campaigns.failed}`);
    return;
  }
  if (cmd === "/cancel") {
    await env.DB.prepare("DELETE FROM admin_state WHERE admin_id=?").bind(String(from.id)).run();
    await say(env,id,"Подготовка рассылки отменена.");
    return;
  }
  if (cmd === "/broadcast") {
    await env.DB.prepare("INSERT INTO admin_state(admin_id,state) VALUES(?,'waiting_message') ON CONFLICT(admin_id) DO UPDATE SET state='waiting_message',source_chat_id=NULL,source_message_id=NULL,updated_at=CURRENT_TIMESTAMP").bind(String(from.id)).run();
    await say(env,id,"Отправьте следующим сообщением текст, фото, видео или документ для рассылки. Поддерживаются подписи и медиа.");
    return;
  }
  const state = await env.DB.prepare("SELECT state FROM admin_state WHERE admin_id=?").bind(String(from.id)).first();
  if (state?.state === "waiting_message" && !text.startsWith("/")) {
    await env.DB.prepare("UPDATE admin_state SET state='ready',source_chat_id=?,source_message_id=?,updated_at=CURRENT_TIMESTAMP WHERE admin_id=?")
      .bind(id,String(m.message_id),String(from.id)).run();
    const count = await env.DB.prepare("SELECT COUNT(*) n FROM subscribers WHERE status='active'").first();
    await say(env,id,`Предпросмотр подготовлен. Получателей: ${count.n}.\nПроверьте исходное сообщение и отправьте /confirm для запуска или /cancel для отмены.`);
    return;
  }
  if (cmd === "/confirm") {
    const draft = await env.DB.prepare("SELECT * FROM admin_state WHERE admin_id=? AND state='ready'").bind(String(from.id)).first();
    if (!draft) { await say(env,id,"Нет подготовленной рассылки. Сначала отправьте /broadcast."); return; }
    await env.DB.prepare("DELETE FROM admin_state WHERE admin_id=?").bind(String(from.id)).run();
    const camp = await env.DB.prepare("INSERT INTO campaigns(admin_id,source_chat_id,source_message_id,status) VALUES(?,?,?,'sending') RETURNING id")
      .bind(String(from.id),draft.source_chat_id,draft.source_message_id).first();
    const recipients = await env.DB.prepare("SELECT chat_id FROM subscribers WHERE status='active'").all();
    let sent=0, failed=0;
    for (const recipient of recipients.results) {
      try {
        await tg(env,"copyMessage",{chat_id:recipient.chat_id,from_chat_id:draft.source_chat_id,message_id:Number(draft.source_message_id)});
        sent++;
      } catch (e) {
        failed++;
        if (/blocked|chat not found|deactivated/i.test(String(e))) {
          await env.DB.prepare("UPDATE subscribers SET status='blocked',updated_at=CURRENT_TIMESTAMP WHERE chat_id=?").bind(recipient.chat_id).run();
        }
      }
      if ((sent+failed)%20===0) await new Promise(resolve=>setTimeout(resolve,1000));
    }
    await env.DB.prepare("UPDATE campaigns SET status='finished',total=?,sent=?,failed=?,finished_at=CURRENT_TIMESTAMP WHERE id=?")
      .bind(sent+failed,sent,failed,camp.id).run();
    await say(env,id,`Рассылка завершена.\nВсего: ${sent+failed}\nДоставлено: ${sent}\nОшибок: ${failed}`);
  }
}
