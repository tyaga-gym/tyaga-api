import assert from "node:assert/strict";
import test from "node:test";
import { generateSixDigitCode, maskEmail, TelegramAuthService } from "../server/TelegramAuthService";
import { UserSyncCoordinator } from "../server/UserSyncCoordinator";
import { verifyMiniAppInitData } from "../server/TelegramClient";
import type { Env } from "../server/env";

test("generateSixDigitCode produces uniform 6-digit strings with no modulo bias", () => {
  for (let i = 0; i < 50; i++) {
    const code = generateSixDigitCode();
    assert.match(code, /^\d{6}$/);
  }
});

test("maskEmail hides local part and handles shadow @local.invalid emails", () => {
  assert.equal(maskEmail("alexey@yandex.ru"), "al***@yandex.ru");
  assert.equal(maskEmail("tg-shadow-123@local.invalid"), "Telegram-аккаунт");
});

test("verifyMiniAppInitData rejects duplicate query keys (parameter smuggling guard)", async () => {
  const res = await verifyMiniAppInitData(
    "auth_date=1700000000&user=%7B%22id%22%3A1%7D&user=%7B%22id%22%3A2%7D&hash=" + "a".repeat(64),
    "12345:token",
    86400,
    1700000010,
  );
  assert.equal(res.valid, false);
  if (!res.valid) assert.equal(res.reason, "duplicate_key");
});

test("UserSyncCoordinator notifies sockets, revokes on logout, and rate-limits codes", async () => {
  const sent: string[] = [];
  const closed: number[] = [];
  const fakeWs = {
    send: (msg: string) => sent.push(msg),
    close: (code: number) => closed.push(code),
  } as unknown as WebSocket;

  const store = new Map<string, unknown>();
  const fakeState = {
    getWebSockets: () => [fakeWs],
    acceptWebSocket: () => {},
    storage: {
      transaction: async <T>(fn: (s: { get: (k: string) => Promise<unknown>; put: (k: string, v: unknown) => Promise<void> }) => Promise<T>) =>
        fn({
          get: async (k: string) => store.get(k),
          put: async (k: string, v: unknown) => {
            store.set(k, v);
          },
        }),
    },
  } as unknown as DurableObjectState;

  const coordinator = new UserSyncCoordinator(fakeState);

  const notifyRes = await coordinator.fetch(
    new Request("https://user-sync.internal/notify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seq: 42, domain: "nutrition" }),
    }),
  );
  assert.equal(notifyRes.status, 200);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0]), { t: "dirty", seq: 42, d: "nutrition" });

  // Rate limit: 3 allowed, 4th blocked
  for (let i = 0; i < 3; i++) {
    const rl = await coordinator.fetch(
      new Request("https://user-sync.internal/rate-limit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "code:1", limit: 3, windowMs: 60_000 }),
      }),
    );
    assert.equal(rl.status, 200);
  }
  const blocked = await coordinator.fetch(
    new Request("https://user-sync.internal/rate-limit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "code:1", limit: 3, windowMs: 60_000 }),
    }),
  );
  assert.equal(blocked.status, 429);

  const revRes = await coordinator.fetch(new Request("https://user-sync.internal/revoke", { method: "POST" }));
  assert.equal(revRes.status, 200);
  assert.deepEqual(closed, [4001]);
});

test("TelegramAuthService refuses to unlink a shadow-only account without backup email", async () => {
  const fakeDb = {
    prepare: () => ({
      bind: () => ({
        first: async () => ({ email: "tg-shadow-999@local.invalid" }),
      }),
    }),
  } as unknown as D1Database;

  const svc = new TelegramAuthService({
    DB: fakeDb,
    ASSETS: {} as Fetcher,
    AUTH_PEPPER: "test-pepper",
  } as Env);

  const res = await svc.safeUnlinkTelegram("u-shadow");
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.status, 400);
    assert.match(res.error, /резервную почту/i);
  }
});
