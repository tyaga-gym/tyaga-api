// Local development long-polling bridge for the Tyaga Telegram Nutrition Bot.
// Reads TG_BOT_TOKEN & TG_WEBHOOK_SECRET from process.env or .dev.vars, clears any
// active webhook, polls Telegram getUpdates, and forwards each Update to the local
// wrangler dev webhook endpoint with X-Telegram-Bot-Api-Secret-Token.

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
const webhookSecret = process.env.TG_WEBHOOK_SECRET?.trim() || "local-dev-webhook-secret";
const localTarget = process.env.TG_LOCAL_WEBHOOK_URL?.trim() || "http://127.0.0.1:8787/webhooks/telegram";

if (!botToken) {
  console.error("Missing TG_BOT_TOKEN. Set it in environment or tyaga-api/.dev.vars");
  process.exit(1);
}

const tgBase = `https://api.telegram.org/bot${botToken}`;

async function tgCall(method, body = {}) {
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
  const me = await tgCall("getMe");
  await tgCall("deleteWebhook", { drop_pending_updates: false });
  console.log(`Polling @${me.username} -> ${localTarget}`);

  let offset = 0;
  let running = true;
  const stop = () => {
    running = false;
    console.log("\nStopping Telegram poller...");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (running) {
    try {
      const updates = await tgCall("getUpdates", {
        offset,
        timeout: 25,
        allowed_updates: ["message", "edited_message", "callback_query"],
      });
      for (const update of updates) {
        offset = update.update_id + 1;
        try {
          const res = await fetch(localTarget, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Telegram-Bot-Api-Secret-Token": webhookSecret,
            },
            body: JSON.stringify(update),
          });
          if (!res.ok) {
            console.error(`Local webhook returned ${res.status} for update ${update.update_id}`);
          } else {
            console.log(`Forwarded update_id=${update.update_id}`);
          }
        } catch (err) {
          console.error(`Failed to forward update ${update.update_id}:`, err.message);
        }
      }
    } catch (err) {
      if (!running) break;
      console.error("Polling error:", err.message);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
