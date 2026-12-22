# Telegram account connector (separate service)

A separate Node.js service for user-authorized Telegram user-account sessions. It does not replace the Telegram Bot API Worker and does not touch WORLD TG SHOP.

## MVP included
- QR login using GramJS; scan from Telegram Settings > Devices > Link Desktop Device.
- Optional Telegram 2-step verification password is submitted only to this authenticated HTTPS service, never to the bot or ChatGPT.
- Encrypted-at-rest MTProto session storage using AES-256-GCM.
- List the connected account's groups and channels.
- Explicitly selected group/channel text broadcast; max 20 destinations per request, 3-second spacing, 24-hour per-chat cooldown.
- Stops on Telegram FloodWait and write restrictions; no account rotation, retries around limits, scraping, or unsolicited private messages.
- Delete the local session; also revoke the device in Telegram Settings > Devices.

## Deploy as a separate Render Web Service
Set Root Directory to account-service, Build Command to npm install, Start Command to npm start. Attach a persistent disk mounted at /var/data and set DB_PATH=/var/data/accounts.sqlite.

Required environment variables:
- TELEGRAM_API_ID and TELEGRAM_API_HASH from https://my.telegram.org/apps (keep API hash secret).
- ACCOUNT_SERVICE_SECRET: long random bearer secret used by the private management client.
- SESSION_ENCRYPTION_KEY: base64 encoding of exactly 32 random bytes. Generate with openssl rand -base64 32.
- DB_PATH: persistent disk path; recommended /var/data/accounts.sqlite.
- PORT: supplied by Render.

Do not put secrets in GitHub, Telegram messages, browser JavaScript, or logs. Restrict service access to an authenticated private admin interface; never expose the bearer secret in a public Mini App.

## API
All /v1 endpoints require Authorization: Bearer ACCOUNT_SERVICE_SECRET.
- POST /v1/connect returns connectId; poll GET /v1/connect/:id for QR data/status.
- If status is waiting_for_2fa, submit the password over authenticated HTTPS to POST /v1/connect/:id/password.
- DELETE /v1/connect/:id cancels a pending connection.
- GET /v1/accounts lists connected accounts.
- GET /v1/accounts/:id/chats lists the account's groups/channels.
- POST /v1/accounts/:id/broadcast requires chatIds, message, and recipientsConsented=true.
- DELETE /v1/accounts/:id deletes the encrypted local session. Revoke the connected device in Telegram Settings > Devices as well.

The recipientsConsented flag is an operator attestation, not proof of consent. Only send to chats whose rules permit the message and whose audience has agreed to receive it. Telegram can still reject a send; a rejection is not to be bypassed.

## MVP limits
This release sends text only. It has no scheduled campaigns, media upload, multi-operator UI, or public self-service onboarding yet. Pending QR logins are held in memory and must be restarted if the service restarts. Add monitoring and a protected management UI before opening it to other users.