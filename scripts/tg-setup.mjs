// Production Telegram bot setup script.
// Configures webhook (with secret_token & strict allowed_updates), bot commands,
// and optional Mini App chat menu button when TG_MINI_APP_URL is provided.
//
// Usage:
//   TG_BOT_TOKEN=... TG_WEBHOOK_SECRET=... TG_WEBHOOK_URL=https://.../webhooks/telegram npm run tg:setup
// Optional:
//   TG_MINI_APP_URL=https://.../tg-miniapp

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

function loadDevVars() {
  const varsPath = resolve(process.cwd(), ".dev.vars");
  if (!existsSync(varsPath)) return;
  const raw = readFileSync(varsPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

loadDevVars();

const botToken = process.env.TG_BOT_TOKEN?.trim();
const webhookSecret = process.env.TG_WEBHOOK_SECRET?.trim();
const webhookUrl = process.env.TG_WEBHOOK_URL?.trim();
const miniAppUrl = process.env.TG_MINI_APP_URL?.trim();

if (!botToken) {
  console.error("Missing TG_BOT_TOKEN.");
  process.exit(1);
}
if (!webhookUrl || !webhookUrl.startsWith("https://")) {
  console.error("Missing or non-HTTPS TG_WEBHOOK_URL (e.g. https://tyaga.<sub>.workers.dev/webhooks/telegram).");
  process.exit(1);
}
if (!webhookSecret || !/^[A-Za-z0-9_-]{16,256}$/.test(webhookSecret)) {
  console.error("Missing or invalid TG_WEBHOOK_SECRET (use 16-256 chars [A-Za-z0-9_-]).");
  process.exit(1);
}

const tgBase = `https://api.telegram.org/bot${botToken}`;

async function tgCall(method, body) {
  const res = await fetch(`${tgBase}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram ${method} failed: ${data.description ?? res.status}`);
  }
  return data.result;
}

async function main() {
  const me = await tgCall("getMe", {});
  console.log(`Configuring bot @${me.username}`);

  await tgCall("setWebhook", {
    url: webhookUrl,
    secret_token: webhookSecret,
    allowed_updates: ["message", "edited_message", "callback_query"],
  });
  console.log(`Webhook set -> ${webhookUrl}`);

  await tgCall("setMyCommands", {
    commands: [
      { command: "start", description: "Запуск и вход в Mini App" },
      { command: "app", description: "Открыть трекер «Тяга»" },
      { command: "today", description: "Сводка питания за сегодня" },
      { command: "checkin", description: "Недельный чек-ин TDEE и цели" },
      { command: "export", description: "Экспорт записей питания" },
      { command: "help", description: "Примеры ввода и команды" },
    ],
  });
  console.log("Commands registered: /start, /app, /today, /checkin, /export, /help");

  if (miniAppUrl && miniAppUrl.startsWith("https://")) {
    await tgCall("setChatMenuButton", {
      menu_button: {
        type: "web_app",
        text: "Тяга",
        web_app: { url: miniAppUrl },
      },
    });
    console.log(`Menu button set -> ${miniAppUrl}`);
  } else {
    console.log("TG_MINI_APP_URL not set; skipping setChatMenuButton.");
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
