# WORLD TG MAILER

Отдельный Telegram-бот рассылок на Cloudflare Workers + D1.

## Возможности
- Подписка через /start и отказ через /stop.
- Рассылка копированием сообщения: текст, фото, видео, документы и подписи.
- Подтверждение перед запуском (/confirm), отмена (/cancel).
- Статистика /stats, справка /help.
- Получатели — только пользователи, которые сами начали диалог с ботом.
- Токен хранится только в Cloudflare Worker Secret.

## Секреты Worker
- TELEGRAM_BOT_TOKEN — новый токен после отзыва раскрытого.
- ADMIN_IDS — числовые Telegram ID администраторов через запятую.
- WEBHOOK_SECRET — случайная строка для проверки webhook.

## Деплой
1. Создать D1 database с именем world-tg-mailer.
2. Выполнить schema.sql в этой базе.
3. Подставить database_id в wrangler.toml.
4. Загрузить Worker и задать Secrets.
5. Установить webhook через Telegram setWebhook, передав secret_token.

Токен нельзя помещать в репозиторий, vars или логи.
