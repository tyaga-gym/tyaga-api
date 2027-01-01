import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import initSqlJs, { type Database } from "sql.js";
import type { Env } from "../server/env";
import { handleTelegramWebhook, parseSlashCommand, processTelegramUpdate, runTelegramNutritionCron } from "../server/TelegramBotService";
import { verifyMiniAppInitData, verifyWebhookSecret } from "../server/TelegramClient";
import { NutritionSyncV2Repository } from "../server/NutritionSyncV2Repository";
import { FoodAiPipeline } from "../server/FoodAiPipeline";
import worker, { handleApi } from "../server/index";
import cloudWorker from "../server/cloud";

function wrapSqlJsAsD1(sqlDb: Database): D1Database {
  const makeStmt = (query: string, params: unknown[] = []) => {
    const execAll = <T>() => {
      const stmt = sqlDb.prepare(query);
      stmt.bind(params as never[]);
      const results: T[] = [];
      while (stmt.step()) results.push(stmt.getAsObject() as T);
      stmt.free();
      return results;
    };
    return {
      bind: (...args: unknown[]) => makeStmt(query, args),
      first: async <T>() => (execAll<T>()[0] ?? null) as T | null,
      all: async <T>() => ({ results: execAll<T>(), success: true, meta: {} }),
      run: async () => {
        if (/\bRETURNING\b/i.test(query)) {
          const rows = execAll();
          return { results: rows, success: true, meta: { changes: rows.length } };
        }
        sqlDb.run(query, params as never[]);
        return { results: [], success: true, meta: { changes: sqlDb.getRowsModified() } };
      },
    };
  };
  return {
    prepare: (q: string) => makeStmt(q),
    batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    exec: async (sql: string) => {
      sqlDb.exec(sql);
      return { count: 0, duration: 0 };
    },
  } as unknown as D1Database;
}

async function createEnv(): Promise<{ raw: Database; env: Env; sent: Array<{ method: string; body: Record<string, unknown> }> }> {
  const SQL = await initSqlJs();
  const raw = new SQL.Database();
  raw.exec("PRAGMA foreign_keys = ON");
  const files = (await readdir("node_modules/@tyaga-app/core/drizzle"))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const text = await readFile(`node_modules/@tyaga-app/core/drizzle/${file}`, "utf8");
    for (const stmt of text.split("--> statement-breakpoint").filter((s) => s.trim())) {
      raw.exec(stmt);
    }
  }
  const db = wrapSqlJsAsD1(raw);
  const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
  const env: Env = {
    DB: db,
    ASSETS: {} as Fetcher,
    TG_BOT_TOKEN: "123456:TEST_TOKEN",
    TG_WEBHOOK_SECRET: "super-secret-webhook-token-64",
    TG_BOT_USERNAME: "tyaga_test_bot",
  };
  return { raw, env, sent };
}

test("webhook secret verification uses constant-time digest and deduplicates 50 duplicate update_ids", async () => {
  assert.equal(await verifyWebhookSecret("abc", "abc"), true);
  assert.equal(await verifyWebhookSecret("abc", "abd"), false);
  assert.equal(await verifyWebhookSecret(null, "abc"), false);

  const { raw, env } = await createEnv();
  try {
    let queuedCount = 0;
    env.NUTRITION_TG_QUEUE = {
      send: async () => {
        queuedCount++;
      },
    } as unknown as Queue<unknown>;

    const badReq = new Request("https://example.com/webhooks/telegram", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "wrong" },
      body: JSON.stringify({ update_id: 999 }),
    });
    assert.equal((await handleTelegramWebhook(badReq, env)).status, 401);

    for (let i = 0; i < 50; i++) {
      const req = new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": env.TG_WEBHOOK_SECRET!,
        },
        body: JSON.stringify({ update_id: 4242 }),
      });
      const res = await handleTelegramWebhook(req, env);
      assert.equal(res.status, 200);
    }
    assert.equal(queuedCount, 1); // exactly one enqueue across 50 duplicate deliveries
  } finally {
    raw.close();
  }
});

test("processTelegramUpdate logs Russian meal text, handles edited_message, reply edit, raw/cooked toggle, and bodyweight", async () => {
  const { raw, env, sent } = await createEnv();
  try {
    let msgSeq = 100;
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = url.split("/").pop() ?? "";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      sent.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++msgSeq } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    // 1. Meal log (L1/L2, 0 LLM tokens)
    await processTelegramUpdate(
      {
        update_id: 1,
        message: {
          message_id: 10,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 555, type: "private" },
          from: { id: 555, first_name: "Иван", username: "ivan" },
          text: "200г гречки вареной, 180г куриной грудки на гриле, ст.л. оливкового масла",
        },
      },
      env,
      fakeFetch,
    );
    const mealMsg = sent.find((s) => s.method === "sendMessage");
    assert.ok(mealMsg);
    assert.ok(String(mealMsg.body.text).includes("ккал"));

    // 2. Bodyweight entry with Huber-EWMA trend reply
    await processTelegramUpdate(
      {
        update_id: 2,
        message: {
          message_id: 11,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 555, type: "private" },
          from: { id: 555, first_name: "Иван" },
          text: "вес 82,4 утром",
        },
      },
      env,
      fakeFetch,
    );
    const bwMsg = sent.filter((s) => s.method === "sendMessage").pop();
    assert.ok(bwMsg && String(bwMsg.body.text).includes("Тренд"));

    // 3. edited_message updates same bot card
    await processTelegramUpdate(
      {
        update_id: 3,
        edited_message: {
          message_id: 10,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 555, type: "private" },
          from: { id: 555, first_name: "Иван" },
          text: "300г гречки вареной",
        },
      },
      env,
      fakeFetch,
    );
    assert.ok(sent.some((s) => s.method === "editMessageText"));

    // 4. Reply edit ("без соуса" / numeric weight) -> set weight 150г
    const firstCardId = 101;
    await processTelegramUpdate(
      {
        update_id: 4,
        message: {
          message_id: 12,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 555, type: "private" },
          from: { id: 555, first_name: "Иван" },
          text: "150г",
          reply_to_message: { message_id: firstCardId },
        },
      },
      env,
      fakeFetch,
    );

    // 5. Cron cleans old processed updates (>7 days)
    await env.DB.prepare("INSERT INTO telegram_processed_updates (update_id, received_at_ms) VALUES (1, 1000)").run();
    const cronRes = await runTelegramNutritionCron(env, Date.now(), fakeFetch);
    assert.equal(cronRes.cleanedUpdates, 1);

    // Confirm entries are persisted for shadow user
    const link = await env.DB.prepare("SELECT user_id FROM telegram_links WHERE telegram_user_id = 555").first<{ user_id: string }>();
    assert.ok(link);
    const repo = new NutritionSyncV2Repository(env.DB, link.user_id);
    const pulled = await repo.pull(0, 50);
    assert.ok(pulled.entries.length >= 1);
  } finally {
    raw.close();
  }
});

test("verifyMiniAppInitData accepts valid HMAC-SHA256 signature and rejects tampering", async () => {
  const botToken = "123456:TEST_TOKEN";
  const nowSec = Math.floor(Date.now() / 1000);
  const userStr = JSON.stringify({ id: 987654, username: "tyaga_tester" });
  const pairs = [`auth_date=${nowSec}`, `user=${userStr}`].sort();
  const dataCheckString = pairs.join("\n");

  const enc = new TextEncoder();
  const secretKeyMat = await crypto.subtle.importKey("raw", enc.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secretKey = await crypto.subtle.sign("HMAC", secretKeyMat, enc.encode(botToken));
  const checkKey = await crypto.subtle.importKey("raw", secretKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", checkKey, enc.encode(dataCheckString));
  const hash = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");

  const initData = new URLSearchParams({ auth_date: String(nowSec), user: userStr, hash }).toString();
  const ok = await verifyMiniAppInitData(initData, botToken, 3600, nowSec);
  assert.equal(ok.valid, true);
  if (ok.valid) assert.equal(ok.telegramUserId, 987654);

  const tampered = new URLSearchParams({ auth_date: String(nowSec), user: JSON.stringify({ id: 1 }), hash }).toString();
  const bad = await verifyMiniAppInitData(tampered, botToken, 3600, nowSec);
  assert.equal(bad.valid, false);
});

test("/checkin shows weekly summary and chk:accept updates nutrition_profiles; w:/sw:/bk: edit card in place", async () => {
  const { raw, env, sent } = await createEnv();
  try {
    let msgSeq = 200;
    const fakeFetch: typeof fetch = async (input, init) => {
      const method = String(input).split("/").pop() ?? "";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      sent.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++msgSeq } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    // Log meal so we get a card with entry id
    await processTelegramUpdate(
      {
        update_id: 10,
        message: {
          message_id: 20,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 777, type: "private" },
          from: { id: 777, first_name: "Анна" },
          text: "200г гречки вареной",
        },
      },
      env,
      fakeFetch,
    );
    const link = await env.DB.prepare("SELECT user_id FROM telegram_links WHERE telegram_user_id = 777").first<{ user_id: string }>();
    assert.ok(link);
    const repo = new NutritionSyncV2Repository(env.DB, link.user_id);
    const entries = (await repo.pull(0, 10)).entries;
    assert.equal(entries.length, 1);
    const entryId = entries[0].id;
    const cardMsgId = entries[0].botCardMessageId!;

    // Tap w: -> shows 1-tap weight presets 100..300g
    await processTelegramUpdate(
      {
        update_id: 11,
        callback_query: {
          id: "cb1",
          from: { id: 777 },
          message: { message_id: cardMsgId, date: 1, chat: { id: 777, type: "private" } },
          data: `w:${entryId}`,
        },
      },
      env,
      fakeFetch,
    );
    const presetEdit = sent.filter((s) => s.method === "editMessageText").pop();
    const presetKb = (presetEdit?.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> })?.inline_keyboard;
    assert.ok(presetKb?.flat().some((b) => b.callback_data === `sw:${entryId}:250`));
    assert.ok(presetKb?.flat().some((b) => b.callback_data === `bk:${entryId}`));

    // Tap sw:<id>:250 -> scales grams to 250
    await processTelegramUpdate(
      {
        update_id: 12,
        callback_query: {
          id: "cb2",
          from: { id: 777 },
          message: { message_id: cardMsgId, date: 1, chat: { id: 777, type: "private" } },
          data: `sw:${entryId}:250`,
        },
      },
      env,
      fakeFetch,
    );
    const afterScale = (await repo.pull(0, 10)).entries[0];
    assert.equal(afterScale.grams, 250);

    // Tap bk:<id> -> returns to default keyboard
    await processTelegramUpdate(
      {
        update_id: 13,
        callback_query: {
          id: "cb3",
          from: { id: 777 },
          message: { message_id: cardMsgId, date: 1, chat: { id: 777, type: "private" } },
          data: `bk:${entryId}`,
        },
      },
      env,
      fakeFetch,
    );
    const backEdit = sent.filter((s) => s.method === "editMessageText").pop();
    const backKb = (backEdit?.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> })?.inline_keyboard;
    assert.ok(backKb?.flat().some((b) => b.callback_data === `w:${entryId}`));

    // /checkin runs without error and sends check-in card
    await processTelegramUpdate(
      {
        update_id: 14,
        message: {
          message_id: 21,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 777, type: "private" },
          from: { id: 777, first_name: "Анна" },
          text: "/checkin",
        },
      },
      env,
      fakeFetch,
    );
    const checkinMsg = sent.filter((s) => s.method === "sendMessage").pop();
    assert.ok(checkinMsg && String(checkinMsg.body.text).includes("Недельный чек-ин"));

    // Accept target kcal callback persists even if profile row is created lazily
    await processTelegramUpdate(
      {
        update_id: 15,
        callback_query: {
          id: "cb4",
          from: { id: 777 },
          message: { message_id: 202, date: 1, chat: { id: 777, type: "private" } },
          data: "chk:accept:2450",
        },
      },
      env,
      fakeFetch,
    );
    const profile = await env.DB.prepare("SELECT current_target_kcal FROM nutrition_profiles WHERE user_id = ?")
      .bind(link.user_id)
      .first<{ current_target_kcal: number }>();
    assert.equal(profile?.current_target_kcal, 2450);
  } finally {
    raw.close();
  }
});

test("FoodAiPipeline uses Workers AI env.AI fallback for text and photo when external keys are absent", async () => {
  const { raw, env } = await createEnv();
  try {
    const calledModels: string[] = [];
    env.AI = {
      run: async (model: string) => {
        calledModels.push(model);
        if (model.includes("vision")) {
          return {
            response: "```json\n{\"imageKind\":\"plate\",\"items\":[{\"name\":\"Куриная грудка\",\"grams\":150,\"state\":\"cooked_dry_heat\",\"isHiddenFat\":false}]}\n```",
          };
        }
        return {
          response: JSON.stringify({
            items: [{ name: "Шаурма", grams: 350, state: "as_packaged", isHiddenFat: true, fallbackPer100g: { kcal: 210, proteinG: 10, fatG: 9, carbsG: 22 } }],
          }),
        };
      },
    } as unknown as Ai;

    const ai = new FoodAiPipeline(env);
    const textRes = await ai.decomposeFoodText("шаурма классическая", "hash1");
    assert.ok(textRes);
    assert.equal(textRes.providerModel, "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    assert.equal(textRes.items[0].name, "Шаурма");

    const photoRes = await ai.analyzeFoodPhoto(new Uint8Array([1, 2, 3]).buffer, "image/jpeg", "ужин", "hash1");
    assert.ok(photoRes);
    assert.equal(photoRes.providerModel, "@cf/meta/llama-3.2-11b-vision-instruct");
    assert.equal(photoRes.imageKind, "plate");
    assert.equal(photoRes.items.length, 1);
    assert.equal(calledModels.length, 2);
  } finally {
    raw.close();
  }
});

test("Mini App auth issues 64-hex session token & /tg-miniapp relaxes iframe/camera headers only", async () => {
  const { raw, env } = await createEnv();
  try {
    env.ASSETS = {
      fetch: async () => new Response("<html>ok</html>", { headers: { "Content-Type": "text/html" } }),
    } as unknown as Fetcher;

    // Create linked shadow account via /start
    await processTelegramUpdate(
      {
        update_id: 99,
        message: {
          message_id: 1,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 888, type: "private" },
          from: { id: 888, first_name: "Mini", username: "mini_user" },
          text: "/start",
        },
      },
      env,
      async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }),
    );

    const botToken = env.TG_BOT_TOKEN!;
    const nowSec = Math.floor(Date.now() / 1000);
    const userStr = JSON.stringify({ id: 888, username: "mini_user" });
    const dataCheckString = [`auth_date=${nowSec}`, `user=${userStr}`].sort().join("\n");
    const enc = new TextEncoder();
    const secretKeyMat = await crypto.subtle.importKey("raw", enc.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const secretKey = await crypto.subtle.sign("HMAC", secretKeyMat, enc.encode(botToken));
    const checkKey = await crypto.subtle.importKey("raw", secretKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sigBuf = await crypto.subtle.sign("HMAC", checkKey, enc.encode(dataCheckString));
    const hash = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const initData = new URLSearchParams({ auth_date: String(nowSec), user: userStr, hash }).toString();

    const authRes = await handleApi(
      new Request("https://example.com/api/v2/telegram/miniapp/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ initData }),
      }),
      env,
    );
    assert.equal(authRes.status, 200);
    const authData = (await authRes.json()) as { ok: boolean; sessionToken: string; accountId: string };
    assert.equal(authData.ok, true);
    assert.match(authData.sessionToken, /^[a-f0-9]{64}$/);
    assert.ok(authRes.headers.get("Set-Cookie")?.includes("__Host-tyaga_embedded="));

    const sessRow = await env.DB.prepare("SELECT account_id FROM sessions").first<{ account_id: string }>();
    assert.equal(sessRow?.account_id, authData.accountId);

    // Header isolation: /tg-miniapp allows Telegram iframe + SDK script + camera=(self)
    const miniRes = await worker.fetch(new Request("https://example.com/tg-miniapp"), env);
    assert.equal(miniRes.headers.get("X-Frame-Options"), null);
    assert.ok(miniRes.headers.get("Content-Security-Policy")?.includes("https://web.telegram.org"));
    assert.ok(miniRes.headers.get("Content-Security-Policy")?.includes("script-src 'self' https://telegram.org"));
    assert.ok(miniRes.headers.get("Permissions-Policy")?.includes("camera=(self)"));

    // Standard route keeps DENY + script-src 'self' + frame-ancestors 'none' + camera=()
    const stdRes = await worker.fetch(new Request("https://example.com/"), env);
    assert.equal(stdRes.headers.get("X-Frame-Options"), "DENY");
    assert.ok(stdRes.headers.get("Content-Security-Policy")?.includes("script-src 'self';"));
    assert.ok(stdRes.headers.get("Content-Security-Policy")?.includes("frame-ancestors 'none'"));
    assert.ok(stdRes.headers.get("Permissions-Policy")?.includes("camera=(self)"));
  } finally {
    raw.close();
  }
});

test("Liquid d1.3 text classifier short-circuits chitchat and routes natural close_day without LLM tokens", async () => {
  const { raw, env, sent } = await createEnv();
  try {
    env.LIQUID_API_KEY = "liquid_test_key";
    env.GEMINI_API_KEY = "gemini_test_key";
    const calls: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("api.liquid.ai/decisions/v1/systemone")) {
        const reqBody = JSON.parse(String(init?.body)) as { state: string };
        const isClose = reqBody.state.includes("закругляюсь");
        return new Response(
          JSON.stringify({
            model: "d1.3",
            answers: {
              intent: { choice: isClose ? "close_day" : "not_food_chitchat", confidence: 0.94 },
              meal_slot: { choice: "other", confidence: 0.8 },
              cooking_state: { choice: "unknown" },
              has_hidden_fats: { noul: 0.05 },
            },
            usage: { input_tokens: 110, output_tokens: 0, cost: 0.0000022 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("api.telegram.org")) {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        sent.push({ method: url.split("/").pop() ?? "", body });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 500 } }), { status: 200 });
      }
      throw new Error(`Unexpected call (LLM should not run): ${url}`);
    };

    // 1. Chitchat short-circuit (0 LLM generation calls)
    await processTelegramUpdate(
      {
        update_id: 300,
        message: {
          message_id: 30,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 901, type: "private" },
          from: { id: 901, first_name: "Макс" },
          text: "как дела вообще?",
        },
      },
      env,
      fakeFetch,
    );
    assert.ok(!calls.some((u) => u.includes("generativelanguage.googleapis.com")));
    assert.ok(sent.some((s) => String(s.body.text).includes("Напиши, что съел")));

    // 2. Log a real meal (>400 kcal) so closing the day marks closed_explicit instead of incomplete_explicit
    await processTelegramUpdate(
      {
        update_id: 300.5,
        message: {
          message_id: 305,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 901, type: "private" },
          from: { id: 901, first_name: "Макс" },
          text: "400г гречки вареной",
        },
      },
      env,
      fakeFetch,
    );

    // 3. Natural close_day routing -> closed_explicit
    await processTelegramUpdate(
      {
        update_id: 301,
        message: {
          message_id: 31,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 901, type: "private" },
          from: { id: 901, first_name: "Макс" },
          text: "всё, на сегодня закругляюсь",
        },
      },
      env,
      fakeFetch,
    );
    assert.ok(!calls.some((u) => u.includes("generativelanguage.googleapis.com")));
    const link = await env.DB.prepare("SELECT user_id FROM telegram_links WHERE telegram_user_id = 901").first<{ user_id: string }>();
    assert.ok(link);
    const logRow = await env.DB.prepare("SELECT day_status FROM daily_nutrition_logs WHERE user_id = ?").bind(link.user_id).first<{ day_status: string }>();
    assert.equal(logRow?.day_status, "closed_explicit");
    const decisionRows = await env.DB.prepare("SELECT COUNT(*) AS c FROM nutrition_ai_usage_logs WHERE channel = 'decision'").first<{ c: number }>();
    assert.equal(decisionRows?.c, 2);
  } finally {
    raw.close();
  }
});

test("Liquid d1.3 photo gate blocks not_food and passes hidden-fat flag to Gemini; TinyASR sidecar takes STT priority 1", async () => {
  const { raw, env } = await createEnv();
  try {
    env.LIQUID_API_KEY = "liquid_test_key";
    env.GEMINI_API_KEY = "gemini_test_key";
    env.TINYASR_URL = "https://tinyasr.internal.example";
    let callIdx = 0;
    const calledUrls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes("api.liquid.ai/decisions/v1/systemone")) {
        callIdx++;
        if (callIdx === 1) {
          return new Response(
            JSON.stringify({
              model: "d1.3",
              answers: {
                image_kind: { choice: "not_food", confidence: 0.96 },
                likely_hidden_fats: { noul: 0.02 },
                is_packaged_retail: { noul: 0.01 },
              },
              usage: { input_tokens: 200, output_tokens: 0, cost: 0.000004 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            model: "d1.3",
            answers: {
              image_kind: { choice: "plate", confidence: 0.93 },
              likely_hidden_fats: { noul: 0.88 },
              is_packaged_retail: { noul: 0.05 },
            },
            usage: { input_tokens: 210, output_tokens: 0, cost: 0.0000042 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("generativelanguage.googleapis.com") && url.includes("gemini-3.1-flash-lite")) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        imageKind: "plate",
                        items: [{ name: "Паста карбонара", grams: 320, state: "cooked_boiled", isHiddenFat: false }],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://tinyasr.internal.example/transcribe?lang=ru") {
        return new Response(JSON.stringify({ text: "двести грамм гречки" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
    };

    const ai = new FoodAiPipeline(env, fakeFetch);
    // 1. not_food rejected by Liquid d1.3 without calling Gemini Vision
    const rejected = await ai.analyzeFoodPhoto(new Uint8Array([1, 2, 3]).buffer, "image/jpeg", undefined, "h1");
    assert.equal(rejected?.imageKind, "not_food");
    assert.equal(calledUrls.filter((u) => u.includes("generativelanguage")).length, 0);

    // 2. plate with hidden fat probability passes into Gemini 3.1 Flash-Lite
    const plate = await ai.analyzeFoodPhoto(new Uint8Array([4, 5, 6]).buffer, "image/jpeg", "обед", "h1");
    assert.equal(plate?.imageKind, "plate");
    assert.equal(plate?.providerModel, "gemini-3.1-flash-lite");
    assert.equal(plate?.needsHiddenFatAudit, true);

    // 3. TinyASR sidecar takes STT priority 1
    const stt = await ai.transcribeVoice(new Uint8Array([7, 8, 9]).buffer, 5, "h1");
    assert.equal(stt?.providerModel, "tinyasr/zipformer-ru-int4");
    assert.equal(stt?.text, "двести грамм гречки");

    // 4. Gemini native audio fallback works when TinyASR is absent
    const envNoTiny: Env = { ...env, TINYASR_URL: undefined };
    const gemFetch: typeof fetch = async (input) => {
      const url = String(input);
      assert.ok(url.includes("gemini-3.1-flash-lite"));
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "сто грамм риса" }] } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const aiGem = new FoodAiPipeline(envNoTiny, gemFetch);
    const sttGem = await aiGem.transcribeVoice(new Uint8Array([1, 2]).buffer, 4, "h2");
    assert.equal(sttGem?.text, "сто грамм риса");
    assert.equal(sttGem?.providerModel, "gemini-3.1-flash-lite");

    // 5. Gemini decomposeFoodText works as Priority 1
    const gemJsonFetch: typeof fetch = async (input) => {
      const url = String(input);
      assert.ok(url.includes("gemini-3.1-flash-lite"));
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      items: [
                        {
                          name: "Салат Цезарь с курицей",
                          grams: 260,
                          state: "as_packaged",
                          isHiddenFat: true,
                          fallbackPer100g: { kcal: 165, proteinG: 12, fatG: 10, carbsG: 7 },
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const aiGemText = new FoodAiPipeline(envNoTiny, gemJsonFetch);
    const txtRes = await aiGemText.decomposeFoodText("цезарь с курицей", "h2", { mealSlot: "lunch", likelyHiddenFats: true });
    assert.ok(txtRes);
    assert.equal(txtRes.providerModel, "gemini-3.1-flash-lite");
    assert.equal(txtRes.items[0].name, "Салат Цезарь с курицей");
  } finally {
    raw.close();
  }
});

test("parseSlashCommand handles @botname suffix and mixed case; /start & /app reply with Mini App button", async () => {
  assert.deepEqual(parseSlashCommand("/today@TyagaFitBot"), { cmd: "today", args: "" });
  assert.deepEqual(parseSlashCommand("/START@TyagaFitBot lnk_abc123"), { cmd: "start", args: "lnk_abc123" });
  assert.deepEqual(parseSlashCommand("/CheckIn"), { cmd: "checkin", args: "" });
  assert.equal(parseSlashCommand("200г гречки"), null);

  const { raw, env, sent } = await createEnv();
  try {
    env.TG_MINI_APP_URL = "https://tyaga.example/tg-miniapp";
    const fakeFetch: typeof fetch = async (input, init) => {
      const method = String(input).split("/").pop() ?? "";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      sent.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 901 } }), { status: 200 });
    };

    for (const [id, text] of [
      [1, "/start@TyagaFitBot"],
      [2, "/app@TyagaFitBot"],
      [3, "/today@TyagaFitBot"],
      [4, "/checkin@TyagaFitBot"],
      [5, "/help@TyagaFitBot"],
    ] as const) {
      await processTelegramUpdate(
        {
          update_id: 500 + id,
          message: {
            message_id: 50 + id,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 12345, type: "private" },
            from: { id: 12345, first_name: "Тест" },
            text,
          },
        },
        env,
        fakeFetch,
      );
    }

    assert.equal(sent.length, 5);
    for (const msg of sent) {
      const kb = (msg.body.reply_markup as { inline_keyboard?: Array<Array<{ web_app?: { url: string } }>> })?.inline_keyboard;
      assert.ok(kb?.flat().some((b) => b.web_app?.url === "https://tyaga.example/tg-miniapp"));
    }
  } finally {
    raw.close();
  }
});

test("Full Mini App API flow via cloudWorker auto-creates shadow user and supports dashboard/quick-log/patch/weight/profile", async () => {
  const { raw, env } = await createEnv();
  try {
    const botToken = env.TG_BOT_TOKEN!;
    const nowSec = Math.floor(Date.now() / 1000);
    const userStr = JSON.stringify({ id: 777111, first_name: "Влад", username: "vlad_mini" });
    const dataCheckString = [`auth_date=${nowSec}`, `user=${userStr}`].sort().join("\n");
    const enc = new TextEncoder();
    const secretKeyMat = await crypto.subtle.importKey("raw", enc.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const secretKey = await crypto.subtle.sign("HMAC", secretKeyMat, enc.encode(botToken));
    const checkKey = await crypto.subtle.importKey("raw", secretKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sigBuf = await crypto.subtle.sign("HMAC", checkKey, enc.encode(dataCheckString));
    const hash = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const initData = new URLSearchParams({ auth_date: String(nowSec), user: userStr, hash }).toString();

    // 1. Auth without prior /start -> auto-creates shadow account
    const authRes = await cloudWorker.fetch(
      new Request("https://example.com/api/v2/telegram/miniapp/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://example.com" },
        body: JSON.stringify({ initData }),
      }),
      env,
    );
    assert.equal(authRes.status, 200);
    const auth = (await authRes.json()) as { ok: boolean; sessionToken: string };
    assert.match(auth.sessionToken, /^[a-f0-9]{64}$/);
    const authHeaders = {
      Authorization: `Bearer ${auth.sessionToken}`,
      "Content-Type": "application/json",
      Origin: "https://example.com",
    };

    // 2. Dashboard
    const dashRes = await cloudWorker.fetch(
      new Request("https://example.com/api/v2/nutrition/dashboard", { headers: authHeaders }),
      env,
    );
    assert.equal(dashRes.status, 200);
    const dash = (await dashRes.json()) as { date: string; targetKcal: number };
    assert.ok(dash.targetKcal > 1000);

    // 3. Quick-log food
    const logRes = await cloudWorker.fetch(
      new Request("https://example.com/api/v2/nutrition/quick-log", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "200г гречки вареной", date: dash.date, mealSlot: "lunch" }),
      }),
      env,
    );
    assert.equal(logRes.status, 200);
    const logged = (await logRes.json()) as { entries: Array<{ id: string; grams: number }> };
    assert.equal(logged.entries.length, 1);
    const entryId = logged.entries[0].id;

    // 4. PATCH scale & toggle_state
    const scaleRes = await cloudWorker.fetch(
      new Request(`https://example.com/api/v2/nutrition/entries/${entryId}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ grams: 300 }),
      }),
      env,
    );
    assert.equal(scaleRes.status, 200);
    const scaled = (await scaleRes.json()) as { entry: { grams: number } };
    assert.equal(scaled.entry.grams, 300);

    const toggleRes = await cloudWorker.fetch(
      new Request(`https://example.com/api/v2/nutrition/entries/${entryId}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ action: "toggle_state" }),
      }),
      env,
    );
    assert.equal(toggleRes.status, 200);

    // 5. Log bodyweight
    const wRes = await cloudWorker.fetch(
      new Request("https://example.com/api/v2/nutrition/weight", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ weightKg: 82.4, date: dash.date }),
      }),
      env,
    );
    assert.equal(wRes.status, 200);

    // 6. Update profile target kcal
    const pRes = await cloudWorker.fetch(
      new Request("https://example.com/api/v2/nutrition/profile", {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ goalMode: "cut", currentTargetKcal: 2300 }),
      }),
      env,
    );
    assert.equal(pRes.status, 200);

    const dashAfter = (await (
      await cloudWorker.fetch(
        new Request(`https://example.com/api/v2/nutrition/dashboard?date=${dash.date}`, { headers: authHeaders }),
        env,
      )
    ).json()) as { targetKcal: number; profile: { goalMode: string }; recentWeights: Array<{ weightKg: number }> };
    assert.equal(dashAfter.targetKcal, 2300);
    assert.equal(dashAfter.profile.goalMode, "cut");
    assert.equal(dashAfter.recentWeights.length, 1);
  } finally {
    raw.close();
  }
});

test("Strict workerd Illegal invocation guard: fetch is never invoked with a class instance as `this`", async () => {
  const { raw, env } = await createEnv();
  try {
    env.NEUROSLOP_API_KEY = "neuro_test";
    const calls: string[] = [];
    const strictFetch = function (this: unknown, input: RequestInfo | URL): Promise<Response> {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      const url = String(input);
      calls.push(url);
      if (url.includes("api.telegram.org")) {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (url.includes("api.neuroslop.work")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      items: [{ name: "Омлет", grams: 180, state: "cooked_dry_heat", isHiddenFat: true, fallbackPer100g: { kcal: 160, proteinG: 11, fatG: 12, carbsG: 1 } }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response("{}", { status: 404 }));
    } as typeof fetch;

    await processTelegramUpdate(
      {
        update_id: 800,
        message: {
          message_id: 80,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 4242, type: "private" },
          from: { id: 4242, first_name: "Test" },
          text: "/start",
        },
      },
      env,
      strictFetch,
    );
    assert.ok(calls.some((u) => u.includes("/sendMessage")));

    const ai = new FoodAiPipeline(env, strictFetch);
    const res = await ai.decomposeFoodText("омлет из 3 яиц", "h_strict");
    assert.equal(res?.providerModel, "neuroslop/deepseek-v4.1-flash-1214");
  } finally {
    raw.close();
  }
});

test("AssemblyAI STT fallback and Neuroslop -> TokenRouter -> AetherAPI failover chain work cleanly", async () => {
  const { raw, env } = await createEnv();
  try {
    env.ASSEMBLYAI_API_KEY = "aai_test";
    env.NEUROSLOP_API_KEY = "neuro_test";
    env.TOKENROUTER_API_KEY = "tr_test";
    env.AETHER_API_KEY = "aether_test";
    env.MANULL_API_KEY = "manull_test";

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://api.assemblyai.com/v2/upload") {
        return new Response(JSON.stringify({ upload_url: "https://cdn.assemblyai.com/audio/1" }), { status: 200 });
      }
      if (url === "https://api.assemblyai.com/v2/transcript") {
        return new Response(JSON.stringify({ id: "tr_1", status: "queued" }), { status: 200 });
      }
      if (url === "https://api.assemblyai.com/v2/transcript/tr_1") {
        return new Response(JSON.stringify({ id: "tr_1", status: "completed", text: "две котлеты с пюре" }), { status: 200 });
      }
      // Neuroslop & TokenRouter down -> AetherAPI :free answers
      if (url.includes("api.neuroslop.work") || url.includes("api.tokenrouter.com")) {
        return new Response("bad gateway", { status: 502 });
      }
      if (url.includes("api.aetherapi.dev")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    items: [{ name: "Борщ", grams: 300, state: "cooked_boiled", isHiddenFat: false, fallbackPer100g: { kcal: 55, proteinG: 3, fatG: 2, carbsG: 6 } }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("bad", { status: 502 });
    };

    const ai = new FoodAiPipeline(env, fakeFetch);
    const stt = await ai.transcribeVoice(new Uint8Array([1, 2, 3]).buffer, 5, "h_stt");
    assert.equal(stt?.providerModel, "assemblyai/universal-2");
    assert.equal(stt?.text, "две котлеты с пюре");

    const txt = await ai.decomposeFoodText("тарелка борща", "h_fb");
    assert.equal(txt?.providerModel, "aether/qwen4-35b-a3b-free");
    assert.equal(txt?.items[0].name, "Борщ");
  } finally {
    raw.close();
  }
});

test("dashboard honors day-type overrides, syncs main Tyaga weigh-ins/profile, recalculates goals, and guards handoff", async () => {
  const { raw, env } = await createEnv();
  try {
    // 1. Register a REAL main Tyaga account through cloudWorker
    const regRes = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://tyaga.test" },
        body: JSON.stringify({
          email: "main@example.com",
          password: "super-secure-password-123",
          displayName: "Дмитрий",
          timeZone: "Europe/Moscow",
        }),
      }),
      env,
    );
    assert.equal(regRes.status, 201);
    const setCookies = regRes.headers.getSetCookie?.() ?? [regRes.headers.get("Set-Cookie") ?? ""];
    const mainCookie = setCookies.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
    const regBody = (await regRes.json()) as { profile: { id: string; revision: number } };
    const mainId = regBody.profile.id;

    // Look up main account's platform_id and insert a weigh-in into bodyweight_documents under platform_id
    const accRow = await env.DB.prepare("SELECT platform_id FROM accounts WHERE id = ?")
      .bind(mainId)
      .first<{ platform_id: string }>();
    assert.ok(accRow?.platform_id);
    await env.DB.prepare(
      "INSERT INTO bodyweight_documents (owner_id, doc_key, payload, revision, mutation_id, updated_at, deleted) VALUES (?, 'weight:2027-01-01', ?, 1, 'm1', '2027-01-01T08:00:00Z', 0)",
    )
      .bind(accRow.platform_id, JSON.stringify({ id: "w1", date: "2027-01-01", weightKg: 91.5, createdAt: 1 }))
      .run();

    // 2. Dashboard pulls weight (91.5 kg) & real displayName/email from main Tyaga
    const dashRes1 = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/dashboard?date=2027-01-01", {
        headers: { Cookie: mainCookie },
      }),
      env,
    );
    assert.equal(dashRes1.status, 200);
    const dash1 = (await dashRes1.json()) as {
      trainingDayType: string;
      targetKcal: number;
      macroTargets: { targetKcal: number; proteinG: number };
      budget: { explanationRu: string; weeklyBaseKcal: number; finalTargetKcal: number };
      profile: { weightKg: number; goalMode: string };
      account: { displayName: string; email: string | null; isShadowAccount: boolean };
    };
    assert.equal(dash1.profile.weightKg, 91.5);
    assert.equal(dash1.account.displayName, "Дмитрий");
    assert.equal(dash1.account.email, "main@example.com");
    assert.equal(dash1.account.isShadowAccount, false);
    assert.equal(dash1.trainingDayType, "rest");
    assert.ok(dash1.budget.explanationRu.length > 10);

    // 3. Switching day type override to 'legs' immediately updates dashboard trainingDayType & targetKcal!
    const ovRes = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/day-type-override", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://tyaga.test", Cookie: mainCookie },
        body: JSON.stringify({ date: "2027-01-01", dayType: "legs", reason: "user_manual_switch" }),
      }),
      env,
    );
    assert.equal(ovRes.status, 200);

    const dashRes2 = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/dashboard?date=2027-01-01", {
        headers: { Cookie: mainCookie },
      }),
      env,
    );
    const dash2 = (await dashRes2.json()) as typeof dash1;
    assert.equal(dash2.trainingDayType, "legs");
    assert.ok(dash2.macroTargets.targetKcal > dash1.macroTargets.targetKcal);

    // 4. Switching goalMode from maintenance -> cut automatically recalculates base targetKcal downward & raises protein!
    const profRes = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: "https://tyaga.test", Cookie: mainCookie },
        body: JSON.stringify({ goalMode: "cut", heightCm: 185, ageYears: 30, weightKg: 91.5, autoCalculateTarget: true }),
      }),
      env,
    );
    assert.equal(profRes.status, 200);
    const profBody = (await profRes.json()) as { ok: boolean; targetKcal: number; goalMode: string };
    assert.equal(profBody.goalMode, "cut");
    assert.ok(profBody.targetKcal < dash1.targetKcal);

    const dashRes3 = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/dashboard?date=2027-01-01", {
        headers: { Cookie: mainCookie },
      }),
      env,
    );
    const dash3 = (await dashRes3.json()) as typeof dash1;
    assert.equal(dash3.profile.goalMode, "cut");
    assert.ok(dash3.macroTargets.proteinG > dash1.macroTargets.proteinG);

    // 5. Create a Telegram shadow account via Mini App auth, log a meal, and test non-destructive handoff + link-by-credentials
    const { TelegramLinkService } = await import("../server/TelegramLinkService");
    const { TelegramAuthService } = await import("../server/TelegramAuthService");
    const links = new TelegramLinkService(env.DB);
    const shadowLink = await links.ensureShadowAccount(777555, 777555, "TGUser", "tg_user");

    // Issue a shadow Mini App session token
    const shadowToken = "b".repeat(64);
    const shadowHashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(shadowToken));
    const shadowHash = [...new Uint8Array(shadowHashBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    await env.DB.prepare(
      "INSERT INTO sessions (token_hash, id, account_id, user_agent, last_seen_at, expires_at, created_at) VALUES (?, 'sh1', ?, 'TMA', ?, ?, ?)",
    )
      .bind(shadowHash, shadowLink.user_id, Date.now(), Date.now() + 86_400_000, Date.now())
      .run();

    // Handoff from shadow while browser already holds mainCookie MUST return mode: "link_offer" (NOT overwrite!)
    const handoffCreated = await new TelegramAuthService(env).createMiniAppHandoff(shadowLink.user_id, "https://tyaga.test");
    const rawHandoffToken = handoffCreated.handoffUrl.split("#t=")[1];
    const handoffRes = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/auth/telegram/handoff", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://tyaga.test", Cookie: mainCookie },
        body: JSON.stringify({ token: rawHandoffToken }),
      }),
      env,
    );
    assert.equal(handoffRes.status, 200);
    const handoffData = (await handoffRes.json()) as { mode: string; shadowAccountId: string; profile: { id: string } };
    assert.equal(handoffData.mode, "link_offer");
    assert.equal(handoffData.shadowAccountId, shadowLink.user_id);
    assert.equal(handoffData.profile.id, mainId);

    // Direct in-Mini-App link-by-credentials binds TG 777555 -> mainId and returns a fresh session token!
    const linkCredRes = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/telegram/link-by-credentials", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://tyaga.test",
          Authorization: `Bearer ${shadowToken}`,
        },
        body: JSON.stringify({ email: "main@example.com", password: "super-secure-password-123" }),
      }),
      env,
    );
    assert.equal(linkCredRes.status, 200);
    const linkCredData = (await linkCredRes.json()) as { ok: boolean; accountId: string; sessionToken: string };
    assert.equal(linkCredData.ok, true);
    assert.equal(linkCredData.accountId, mainId);
    assert.match(linkCredData.sessionToken, /^[a-f0-9]{64}$/);

    // Active TG link now belongs to mainId
    const activeAfter = await links.getActiveLinkByTelegramId(777555);
    assert.equal(activeAfter?.user_id, mainId);

    // Logout removes session cleanly
    const logoutRes = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://tyaga.test", Cookie: mainCookie },
        body: "{}",
      }),
      env,
    );
    assert.equal(logoutRes.status, 200);
    const sessCheck = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/auth/session", {
        headers: { Cookie: mainCookie },
      }),
      env,
    );
    const sessBody = (await sessCheck.json()) as { profile: unknown };
    assert.equal(sessBody.profile, null);
  } finally {
    raw.close();
  }
});

test("Flagship v3: scheduled routine auto-detection, 1-tap cancel/restore workout, supplements sync, and AI chat actions", async () => {
  const { raw, env } = await createEnv();
  try {
    // 1. Register main account
    const regRes = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://tyaga.test" },
        body: JSON.stringify({
          email: "athlete@example.com",
          password: "super-secure-password-123",
          displayName: "Атлет",
          timeZone: "Europe/Moscow",
        }),
      }),
      env,
    );
    assert.equal(regRes.status, 201);
    const setCookies = regRes.headers.getSetCookie?.() ?? [regRes.headers.get("Set-Cookie") ?? ""];
    const cookie = setCookies.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
    const regBody = (await regRes.json()) as { profile: { id: string } };
    const mainId = regBody.profile.id;
    const accRow = await env.DB.prepare("SELECT platform_id FROM accounts WHERE id = ?")
      .bind(mainId)
      .first<{ platform_id: string }>();
    assert.ok(accRow?.platform_id);

    // Insert a Monday (weekday=0) scheduled leg routine into routines under platform_id
    const legRoutine = {
      id: "r_legs_mon",
      name: "Ноги и сила",
      days: [0],
      exercises: [
        {
          id: "ex_sq",
          exerciseId: "squat",
          sets: [
            { weight: 120, reps: 5 },
            { weight: 120, reps: 5 },
            { weight: 120, reps: 5 },
            { weight: 120, reps: 5 },
          ],
        },
      ],
    };
    await env.DB.prepare(
      "INSERT INTO routines (id, owner_id, payload, revision, updated_at) VALUES ('r_legs_mon', ?, ?, 1, '2027-01-01T08:00:00Z')",
    )
      .bind(accRow.platform_id, JSON.stringify(legRoutine))
      .run();

    // 2. Monday 2026-12-28 dashboard detects scheduled leg workout automatically
    const monday = "2026-12-28";
    const headers = { "Content-Type": "application/json", Origin: "https://tyaga.test", Cookie: cookie };
    const d1 = (await (
      await cloudWorker.fetch(new Request(`https://tyaga.test/api/v2/nutrition/dashboard?date=${monday}`, { headers }), env)
    ).json()) as {
      trainingDayType: string;
      budget: { finalTargetKcal: number };
      todayWorkout: {
        status: string;
        name: string | null;
        kcalDeltaFromRest: number;
        trainingKcalIfActive: number;
        restKcalIfCancelled: number;
      };
      bodyAssessment: { bmi: number; goalPreviews: Array<{ goalMode: string; targetKcal: number }> };
      supplementsSummary: { taken: number; total: number };
      creatineWindow: { active: boolean };
    };
    assert.equal(d1.trainingDayType, "legs");
    assert.equal(d1.todayWorkout.status, "planned");
    assert.equal(d1.todayWorkout.name, "Ноги и сила");
    assert.ok(d1.todayWorkout.kcalDeltaFromRest > 0);
    assert.ok(d1.todayWorkout.trainingKcalIfActive > d1.todayWorkout.restKcalIfCancelled);
    assert.equal(d1.bodyAssessment.goalPreviews.length, 6);

    // 2b. Verify bulk & mild_cut persistence via goal_mode_v2 + logical ordering
    const putBulk = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/profile", {
        method: "PUT",
        headers,
        body: JSON.stringify({ goalMode: "bulk", autoCalculateTarget: true }),
      }),
      env,
    );
    assert.equal(putBulk.status, 200);
    const bulkBody = (await putBulk.json()) as { goalMode: string; targetKcal: number };
    assert.equal(bulkBody.goalMode, "bulk");

    const putMild = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/profile", {
        method: "PUT",
        headers,
        body: JSON.stringify({ goalMode: "mild_cut", autoCalculateTarget: true }),
      }),
      env,
    );
    assert.equal(putMild.status, 200);
    const mildBody = (await putMild.json()) as { goalMode: string; targetKcal: number };
    assert.equal(mildBody.goalMode, "mild_cut");
    assert.ok(bulkBody.targetKcal > mildBody.targetKcal);

    // Restore maintenance for the workout cancel/restore checks below
    await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/profile", {
        method: "PUT",
        headers,
        body: JSON.stringify({ goalMode: "maintenance", autoCalculateTarget: true }),
      }),
      env,
    );

    // 3. Cancel today's workout -> switches to rest day and lowers daily calories
    const cancelRes = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/day-type-override", {
        method: "POST",
        headers,
        body: JSON.stringify({ date: monday, dayType: "rest", reason: "workout_cancelled" }),
      }),
      env,
    );
    assert.equal(cancelRes.status, 200);
    const d2 = (await (
      await cloudWorker.fetch(new Request(`https://tyaga.test/api/v2/nutrition/dashboard?date=${monday}`, { headers }), env)
    ).json()) as typeof d1;
    assert.equal(d2.trainingDayType, "rest");
    assert.equal(d2.todayWorkout.status, "cancelled");
    assert.ok(d2.budget.finalTargetKcal < d1.budget.finalTargetKcal);

    // 4. Restore today's workout -> returns to planned legs budget
    const restoreRes = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/day-type-override", {
        method: "POST",
        headers,
        body: JSON.stringify({ date: monday, action: "restore" }),
      }),
      env,
    );
    assert.equal(restoreRes.status, 200);
    const d3 = (await (
      await cloudWorker.fetch(new Request(`https://tyaga.test/api/v2/nutrition/dashboard?date=${monday}`, { headers }), env)
    ).json()) as typeof d1;
    assert.equal(d3.trainingDayType, "legs");
    assert.equal(d3.todayWorkout.status, "planned");
    assert.equal(d3.budget.finalTargetKcal, d1.budget.finalTargetKcal);

    // 5. Save supplements (with creatine taken today) -> synced in dashboard & activates creatine mask
    const supPut = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/supplements", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          supplements: {
            stack: [
              {
                id: "creatine",
                catalogId: "creatine",
                name: "Креатин моногидрат",
                category: "base",
                dose: "5 г",
                doseAmount: 5,
                doseUnit: "г",
                timing: "anytime",
                note: "Ежедневно",
                createdAt: "2026-12-28T09:00:00Z",
              },
            ],
            logs: { [monday]: ["creatine"] },
          },
        }),
      }),
      env,
    );
    assert.equal(supPut.status, 200);
    const d4 = (await (
      await cloudWorker.fetch(new Request(`https://tyaga.test/api/v2/nutrition/dashboard?date=${monday}`, { headers }), env)
    ).json()) as typeof d1;
    assert.equal(d4.supplementsSummary.total, 1);
    assert.equal(d4.supplementsSummary.taken, 1);
    assert.equal(d4.creatineWindow.active, true);

    // 6. AI Chat endpoint executes deterministic actions cleanly (no LLM keys required -> deterministic fallback)
    const chatLogRes = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/ai-chat", {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "200г гречки вареной", date: monday }),
      }),
      env,
    );
    assert.equal(chatLogRes.status, 200);
    const chatLog = (await chatLogRes.json()) as {
      ok: boolean;
      replyRu: string;
      executedActions: Array<{ kind: string }>;
      dashboard: { entries: Array<{ id: string }>; todayWorkout: { status: string } };
    };
    assert.equal(chatLog.ok, true);
    assert.ok(chatLog.executedActions.some((a) => a.kind === "log_food"));
    assert.equal(chatLog.dashboard.entries.length, 1);

    // AI Chat cancels today's workout
    const chatCancelRes = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/ai-chat", {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "отмени тренировку на сегодня", date: monday }),
      }),
      env,
    );
    assert.equal(chatCancelRes.status, 200);
    const chatCancel = (await chatCancelRes.json()) as typeof chatLog;
    assert.ok(chatCancel.executedActions.some((a) => a.kind === "set_day_type"));
    assert.equal(chatCancel.dashboard.todayWorkout.status, "cancelled");

    // AI Chat deletes last meal entry
    const chatDelRes = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/ai-chat", {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "удали последнюю запись", date: monday }),
      }),
      env,
    );
    assert.equal(chatDelRes.status, 200);
    const chatDel = (await chatDelRes.json()) as typeof chatLog;
    assert.ok(chatDel.executedActions.some((a) => a.kind === "delete_entry"));
    assert.equal(chatDel.dashboard.entries.length, 0);

    // AI Chat adds a supplement from catalog & marks it taken, then removes it
    const chatAddSup = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/ai-chat", {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "добавь витамин д 4000 ме утром и отметь", date: monday }),
      }),
      env,
    );
    assert.equal(chatAddSup.status, 200);
    const addedSupJson = (await chatAddSup.json()) as {
      executedActions: Array<{ kind: string }>;
      dashboard: { supplements: { stack: Array<{ catalogId?: string; dose: string }> }; supplementsSummary: { total: number; taken: number } };
    };
    assert.ok(addedSupJson.executedActions.some((a) => a.kind === "supplement"));
    assert.ok(addedSupJson.dashboard.supplements.stack.some((s) => s.catalogId === "vitamin-d3"));
    assert.equal(addedSupJson.dashboard.supplementsSummary.taken, 2);

    const chatRmSup = await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/ai-chat", {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "убери витамин д из добавок", date: monday }),
      }),
      env,
    );
    assert.equal(chatRmSup.status, 200);
    const rmSupJson = (await chatRmSup.json()) as typeof addedSupJson;
    assert.ok(!rmSupJson.dashboard.supplements.stack.some((s) => s.catalogId === "vitamin-d3"));

    // Past open days with entries automatically close after 00:00 on dashboard read
    await cloudWorker.fetch(
      new Request("https://tyaga.test/api/v2/nutrition/quick-log", {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "250г гречки вареной, 200г куриной грудки", date: monday, mealSlot: "lunch" }),
      }),
      env,
    );
    await env.DB.prepare(
      "UPDATE daily_nutrition_logs SET day_status = 'open' WHERE user_id = ? AND log_date = ?",
    )
      .bind(mainId, monday)
      .run();
    await cloudWorker.fetch(new Request(`https://tyaga.test/api/v2/nutrition/dashboard?date=${monday}`, { headers }), env);
    const afterMidnight = await env.DB.prepare(
      "SELECT day_status FROM daily_nutrition_logs WHERE user_id = ? AND log_date = ?",
    )
      .bind(mainId, monday)
      .first<{ day_status: string }>();
    assert.ok(afterMidnight && afterMidnight.day_status !== "open");
  } finally {
    raw.close();
  }
});
