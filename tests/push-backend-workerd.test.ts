import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { build } from "esbuild";
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare";
import { base64UrlEncode } from "../server/WebPushCrypto";

const origin = "https://tyaga.test";
const endpoint = (id: string) => `https://fcm.googleapis.com/fcm/send/${id}`;

test("production cloud entry arms a real SQLite Durable Object and sends only to the scheduled browser", { timeout: 25_000 }, async () => {
  const config = JSON.parse((await readFile("wrangler.production.jsonc", "utf8")).replace(/^\s*\/\/[^\n]*\n/, "")) as {
    main: string;
    compatibility_date: string;
    assets: { run_worker_first: string[] };
    durable_objects: { bindings: Array<{ name: string; class_name: string }> };
    migrations: Array<{ new_sqlite_classes: string[] }>;
  };
  const coordinator = config.durable_objects.bindings.find((binding) => binding.name === "REST_TIMER_DO");
  assert.ok(coordinator, "production must bind the rest timer Durable Object");
  assert.ok(config.assets.run_worker_first.includes("/api/*"), "production must dispatch API routes before assets");
  assert.ok(config.migrations.some((m) => m.new_sqlite_classes.includes(coordinator.class_name)));
  const bundle = await build({ entryPoints: [config.main], write: false, bundle: true, format: "esm", platform: "browser", target: "es2022" });
  const received: Array<{ url: string; when: number; topic: string | null; authorization: string | null }> = [];
  let notify: (() => void) | undefined;
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: config.compatibility_date,
    d1Databases: ["DB"],
    durableObjects: { REST_TIMER_DO: { className: coordinator.class_name, useSQLite: true } },
    cf: false,
    outboundService: async (request) => {
      received.push({ url: request.url, when: Date.now(), topic: request.headers.get("Topic"), authorization: request.headers.get("Authorization") });
      await request.arrayBuffer();
      notify?.();
      return new Response(null, { status: request.url === endpoint("gone") ? 410 : 201 });
    },
  }));
  try {
    const db = await mf.getD1Database("DB");
    for (const file of (await readdir("node_modules/@tyaga-app/core/drizzle")).filter((name) => name.endsWith(".sql")).sort()) {
      const sql = await readFile(`node_modules/@tyaga-app/core/drizzle/${file}`, "utf8");
      for (const statement of sql.split("--> statement-breakpoint").filter((part) => part.trim())) {
        await db.prepare(statement).run();
      }
    }
    const req = async (path: string, method: string, body?: unknown, cookie?: string, source = origin) =>
      mf.dispatchFetch(origin + path, {
        method,
        headers: { Origin: source, ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const register = async (name: string) => {
      const response = await req("/api/auth/register", "POST", {
        email: `${name}@example.test`, password: "test notify credentials", displayName: name, timeZone: "UTC",
      });
      assert.equal(response.status, 201);
      return response.headers.get("Set-Cookie")!.split(";")[0];
    };
    const user = await register("athlete");
    const other = await register("other");
    assert.equal((await req("/api/push/vapid-key", "GET")).status, 401);
    const key = await (await req("/api/push/vapid-key", "GET", undefined, user)).json() as { publicKey: string; serverPushSupported: boolean };
    assert.equal(key.serverPushSupported, true);
    assert.match(key.publicKey, /^[A-Za-z0-9_-]{87}$/);
    const keys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const p256dh = base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)));
    const auth = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
    const subscribe = (sub: string) => req("/api/push/subscribe", "PUT", { subscription: { endpoint: sub, keys: { p256dh, auth } } }, user);
    assert.equal((await subscribe("https://example.test/not-a-provider")).status, 400);
    for (const sub of ["primary", "secondary", "gone"]) {
      const response = await subscribe(endpoint(sub));
      assert.equal(response.status, 200, await response.text());
    }
    const testPush = (sub: string, cookie: string, source = origin) => req("/api/push/test", "POST", { endpoint: endpoint(sub) }, cookie, source);
    assert.equal((await testPush("primary", other)).status, 409);
    assert.equal((await testPush("primary", user, "https://other.invalid")).status, 403);
    assert.deepEqual(await (await testPush("gone", user)).json(), { sent: 0, removed: 1, failed: 0 });
    assert.equal((await testPush("gone", user)).status, 409, "expired subscription was pruned");
    assert.deepEqual(received.map((push) => push.url), [endpoint("gone")]);
    const testAuth = received[0].authorization;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.deepEqual(await (await testPush("primary", user)).json(), { sent: 1, removed: 0, failed: 0 });
    assert.equal(received[1].authorization, testAuth);
    received.length = 0;

    const rest = "/api/push/rest-timer";
    const until = Date.now() + 3300;
    const primary = { endpoint: endpoint("primary"), workoutId: "workout-1", until, setId: "next-set" };
    const secondary = { ...primary, endpoint: endpoint("secondary"), until: until + 300 };
    const scheduled = new Promise<void>((done) => { notify = done; });
    assert.equal((await req(rest, "PUT", primary, other)).status, 409);
    assert.deepEqual(await (await req(rest, "PUT", primary, user)).json(), { scheduled: true, serverScheduled: true });
    assert.deepEqual(await (await req(rest, "PUT", secondary, user)).json(), { scheduled: true, serverScheduled: true });
    assert.equal((await req(rest, "DELETE", { endpoint: primary.endpoint, until: until - 1 }, user)).status, 409);
    assert.deepEqual(await (await req(rest, "DELETE", secondary, user)).json(), { cancelled: true });

    const signal = AbortSignal.timeout(6000);
    await Promise.race([scheduled, new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("No alarm fired in workerd")), { once: true });
    })]);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(received.length, 1);
    assert.equal(received[0].url, primary.endpoint);
    assert.ok(received[0].when >= until - 100, "notification is not sent early");
    assert.equal(received[0].topic, "tyaga-rest");
    const extension = { ...primary, previousUntil: until, until: Date.now() + 30_000 };
    assert.equal((await req(rest, "PUT", extension, user)).status, 200);
    assert.equal((await req(rest, "PUT", extension, user)).status, 409);
    assert.equal((await req(rest, "DELETE", primary, user)).status, 409);
    assert.equal((await req(rest, "DELETE", extension, user)).status, 200);
    assert.equal((await req("/api/account", "DELETE", { currentPassword: "test notify credentials" }, user)).status, 200);
    const count = await db.prepare("SELECT COUNT(*) AS count FROM push_subscriptions").first<{ count: number }>();
    assert.equal(count?.count, 0, "account deletion also deletes browser push subscriptions");
  } finally { await mf.dispose(); }
});
