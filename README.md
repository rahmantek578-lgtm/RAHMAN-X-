# 🛡️ SENTINEL-X

**SENTINEL-X | WhatsApp Security Bot**  
ربات هوشمند محافظ گروه‌های واتساپ با امکانات ضداسپم، ضدلینک و مدیریت گروه.

**SENTINEL-X — Protect Your Group.**

## وضعیت پروژه | Project status

This repository contains the initial Node.js bot foundation:
- Multi-session pairing endpoint (each phone number gets its own local session folder).
- Group anti-link and basic anti-spam checks.
- Admin commands: `.antilink on`, `.antilink off`, `.status`.
- Health endpoint: `/health`.

این نسخه پایه است؛ هنوز همه قابلیت‌های نهایی مانند پنل وب، واژه‌نامه فحاشی، تنظیمات پایدار هر گروه و تست کامل روی واتساپ اضافه نشده‌اند.

## نیازمندی‌ها | Requirements

- Node.js 20 or newer
- A server with persistent disk storage
- WhatsApp account for each person who pairs

## نصب | Setup

1. Install dependencies: `npm install`
2. Copy `.env.example` to `.env`.
3. Set `API_TOKEN` to a long, private random value and set `PORT` if needed.
4. Start: `npm start`

Never publish `.env` or the `sessions/` directory. Session files contain private WhatsApp credentials. The repository ignores both.

## Pair a WhatsApp number | اتصال شماره

Send a POST request to `/pair` with JSON body:

```json
{ "phone": "937XXXXXXXX" }
```

Include the secret header `x-api-token: YOUR_API_TOKEN`. The response contains a pairing code. In WhatsApp, open **Linked devices / دستگاه‌های پیوندشده** and choose **Link with phone number / پیوند با شماره تلفن**, then enter the code.

## Group permissions | دسترسی گروه

Add the paired WhatsApp account to your group and make it an admin. Deleting messages and removing members require the bot account to have the appropriate group-admin permissions.

## Important limitations

- This project uses the unofficial Baileys WhatsApp Web library. WhatsApp changes can interrupt compatibility.
- Keep the server's session directory on persistent storage; temporary storage can erase sessions during redeploys.
- The starter anti-spam rules are basic and need tuning before use in busy groups.
- This is not a malware scanner. It does not certify that media files or stickers are safe.
- Pairing and live group moderation have not yet been verified on a deployed server.

## License

No license has been added yet. Ask the project owner before reusing or redistributing this code.
