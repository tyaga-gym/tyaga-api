import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { makeWorkout } from "@tyaga-app/core/lib/model";
async function setup() {
  const mf = new Miniflare(convertV4MiniflareOptions({ workers:[{ modules:true, scriptPath:"dist/server/index.js", compatibilityDate:"2025-09-27", d1Databases:["DB"] }], cf:false }));
  const db = await mf.getD1Database("DB");
  for (const file of (await readdir("node_modules/@tyaga-app/core/drizzle")).filter(p=>p.endsWith(".sql")).sort())
    for (const statement of (await readFile("node_modules/@tyaga-app/core/drizzle/"+file,"utf8")).split("--> statement-breakpoint").filter(s=>s.trim())) await db.prepare(statement.trim()).run();
  const origin = "https://gym.example";
  const call = (path:string, method="GET", body?:unknown, cookie="", owner:string|null="owner-a", source=origin) => mf.dispatchFetch(origin+path,{ method,
    headers:{ ...(owner ? {"oai-authenticated-user-id":owner} : {}), Cookie:cookie, Origin:source, "Content-Type":"application/json" },
    body:body === undefined ? undefined : JSON.stringify(body) });
  return {mf,db,call};
}
const credentials = { email:"athlete@example.test", password:"strong test passphrase", displayName:"Атлет", timeZone:"Europe/Amsterdam" };
const cookieOf = (r: { headers: { get(name: string): string | null } }) => r.headers.get("Set-Cookie")!.split(";")[0];
test("real account adopts existing history; cookies, profiles, revocation, recovery and owner isolation work",async()=> {
  const {mf,db,call} = await setup();
  try {
    const old = makeWorkout(["bench"],[],"Europe/Amsterdam"); old.exercises[0].sets[0].done=true;
    await db.prepare("INSERT INTO workouts (id,owner_id,date,payload,updated_at,revision) VALUES (?,?,?,?,?,1)").bind(old.id,"owner-a",old.date,JSON.stringify(old),new Date().toISOString()).run();
    assert.equal((await call("/api/data")).status,401);
    assert.equal((await call("/api/auth/register","POST",credentials,"",null)).status,401);
    assert.equal((await call("/api/auth/register","POST",credentials,"","owner-a","https://evil.example")).status,403);
    const created=await call("/api/auth/register","POST",credentials);
    assert.equal(created.status,201);
    const content=await created.json() as any, cookie=cookieOf(created), rawCookie=created.headers.get("Set-Cookie")!;
    assert.match(rawCookie,/^__Host-tyaga_session=/); assert.match(rawCookie,/HttpOnly/); assert.match(rawCookie,/Secure/); assert.match(rawCookie,/SameSite=Strict/); assert.doesNotMatch(rawCookie,/Domain=/);
    const embedded = created.headers.getSetCookie().find(value => value.startsWith("__Host-tyaga_embedded="))!;
    assert.match(embedded, /SameSite=None/); assert.match(embedded, /Partitioned/); assert.match(embedded, /HttpOnly/); assert.match(embedded, /Secure/);
    assert.equal((await call("/api/data", "GET", undefined, embedded.split(";")[0])).status, 200);
    assert.equal(content.profile.displayName,"Атлет"); assert.equal(content.recoveryCode.length,32); assert.equal(content.profile.passwordHash,undefined);
    const row=await db.prepare("SELECT password_hash,salt,recovery_hash FROM accounts").first<any>();
    assert.notEqual(row.password_hash,credentials.password); assert.notEqual(row.recovery_hash,content.recoveryCode);
    assert.equal((await call("/api/auth/register","POST",credentials)).status,409);
    const data=await (await call("/api/data","GET",undefined,cookie)).json() as any;
    assert.equal(data.workouts[0].id,old.id); assert.equal(data.settings.timeZone,"Europe/Amsterdam");
    assert.equal((await call("/api/data","GET",undefined,cookie,"owner-b")).status,401);
    assert.equal((await call("/api/data","GET",undefined,cookie+"; __Host-tyaga_session="+"0".repeat(64))).status,401);
    const updated=await call("/api/auth/profile","PUT",{displayName:"Саша",timeZone:"Asia/Tokyo",bodyMassKg:75.5,revision:1},cookie);
    assert.equal(updated.status,200); assert.equal((await updated.json() as any).profile.bodyMassKg,75.5);
    assert.equal((await call("/api/auth/profile","PUT",{displayName:"Старая версия",timeZone:"UTC",bodyMassKg:null,revision:1},cookie)).status,409);
    assert.equal((await call("/api/auth/logout","POST",{},cookie)).status,200);
    assert.equal((await call("/api/data","GET",undefined,cookie)).status,401);
    assert.equal((await call("/api/auth/login","POST",{...credentials,password:"wrong passphrase"})).status,401);
    const login=await call("/api/auth/login","POST",credentials); assert.equal(login.status,200);
    const second=await call("/api/auth/login","POST",credentials); assert.equal(second.status,200);
    const changed=await call("/api/auth/password","POST",{currentPassword:credentials.password,password:"new very long passphrase"},cookieOf(login));
    assert.equal(changed.status,200); assert.equal((await call("/api/data","GET",undefined,cookieOf(second))).status,401);
    assert.equal((await call("/api/auth/login","POST",credentials)).status,401);
    const recovered=await call("/api/auth/recover","POST",{email:credentials.email,password:"restored long passphrase",recoveryCode:content.recoveryCode});
    assert.equal(recovered.status,200); assert.equal((await call("/api/data","GET",undefined,cookieOf(changed))).status,401);
    assert.equal((await call("/api/auth/recover","POST",{email:credentials.email,password:"another long passphrase",recoveryCode:content.recoveryCode})).status,401);
    const recoveryProfile=(await recovered.json() as any).profile;
    assert.equal(recoveryProfile.displayName,"Саша");
    const fresh=cookieOf(recovered);
    assert.equal((await (await call("/api/data","GET",undefined,fresh)).json() as any).workouts[0].id,old.id);
    await db.prepare("UPDATE sessions SET expires_at = 0").run();
    assert.equal((await call("/api/data","GET",undefined,fresh)).status,401);
  } finally { await mf.dispose(); }
});
test("successful sign-ins never trip the attempt limit; failures still do",async()=> {
  const {mf,db,call}=await setup();
  try {
    assert.equal((await call("/api/auth/register","POST",credentials)).status,201);
    // Регрессия: раньше счётчик рос и на успешных входах, поэтому 16-й вход за 15 минут
    // отвечал 429 и запирал аккаунт, включая смену пароля.
    for (let i=0;i<16;i+=1) assert.equal((await call("/api/auth/login","POST",credentials)).status,200);
    // Отказы по-прежнему считаются: 15 неверных паролей закрывают вход.
    for (let i=0;i<15;i+=1)
      assert.equal((await call("/api/auth/login","POST",{...credentials,password:"wrong passphrase"})).status,401);
    assert.equal((await call("/api/auth/login","POST",credentials)).status,429);
    // Новое окно: удачный вход разрешён и обнуляет счётчик отказов.
    await db.prepare("UPDATE auth_limits SET window_start = window_start - 901000").run();
    assert.equal((await call("/api/auth/login","POST",credentials)).status,200);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM auth_limits WHERE platform_id='owner-a'").first<{n:number}>())!.n,0);
  } finally { await mf.dispose(); }
});
test("authentication attempt limits are persisted and cannot be bypassed by removing cookies",async()=> {
  const {mf,db,call}=await setup();
  try {
    await db.prepare("INSERT INTO auth_limits (platform_id,attempts,window_start) VALUES (?,15,?)").bind("owner-a",Date.now()).run();
    assert.equal((await call("/api/auth/register","POST",credentials)).status,429);
    await db.prepare("UPDATE auth_limits SET window_start = ?").bind(Date.now()-901000).run();
    assert.equal((await call("/api/auth/register","POST",credentials)).status,201);
  } finally { await mf.dispose(); }
});
test("PBKDF2 stays within Cloudflare Workers 100k iteration limit and upgrades legacy raw-hex hashes on login", async () => {
  const { mf, db, call } = await setup();
  try {
    const reg = await call("/api/auth/register", "POST", credentials);
    assert.equal(reg.status, 201);
    const fresh = await db.prepare("SELECT id, password_hash, salt FROM accounts").first<{ id: string; password_hash: string; salt: string }>();
    assert.ok(fresh);
    assert.match(fresh.password_hash, /^pbkdf2\$100000\$[a-f0-9]{64}$/);

    // Unknown email check also runs within the 100k limit instead of crashing in production.
    const unknown = await call("/api/auth/login", "POST", { email: "nobody@example.test", password: credentials.password });
    assert.equal(unknown.status, 401);

    // Simulate a legacy 100k raw-hex hash stored before the pbkdf2$ prefix existed.
    const legacySalt = "0123456789abcdef0123456789abcdef";
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(credentials.password), "PBKDF2", false, ["deriveBits"]);
    const legacyBits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(legacySalt), iterations: 100000 }, key, 256);
    const legacyHex = [...new Uint8Array(legacyBits)].map((b) => b.toString(16).padStart(2, "0")).join("");
    await db.prepare("UPDATE accounts SET password_hash = ?, salt = ? WHERE id = ?").bind(legacyHex, legacySalt, fresh.id).run();

    // Wrong password against legacy hash fails and does not upgrade.
    assert.equal((await call("/api/auth/login", "POST", { ...credentials, password: "wrong passphrase" })).status, 401);
    const stillLegacy = await db.prepare("SELECT password_hash, salt FROM accounts WHERE id = ?").bind(fresh.id).first<{ password_hash: string; salt: string }>();
    assert.equal(stillLegacy?.password_hash, legacyHex);

    // Correct password succeeds and seamlessly migrates the stored hash to self-describing pbkdf2$100000$ with a fresh salt.
    const ok = await call("/api/auth/login", "POST", credentials);
    assert.equal(ok.status, 200);
    const upgraded = await db.prepare("SELECT password_hash, salt FROM accounts WHERE id = ?").bind(fresh.id).first<{ password_hash: string; salt: string }>();
    assert.ok(upgraded);
    assert.match(upgraded.password_hash, /^pbkdf2\$100000\$[a-f0-9]{64}$/);
    assert.notEqual(upgraded.salt, legacySalt);

    // Subsequent login works against the upgraded hash.
    assert.equal((await call("/api/auth/login", "POST", credentials)).status, 200);
  } finally {
    await mf.dispose();
  }
});
test("active session management lists devices, revokes individual/other sessions and logs out everywhere", async () => {
  const { mf, call } = await setup();
  try {
    const reg = await call("/api/auth/register", "POST", credentials);
    assert.equal(reg.status, 201);
    const cookie1 = cookieOf(reg);

    // Create two more sessions from distinct User-Agents.
    const loginPhone = await mf.dispatchFetch("https://gym.example/api/auth/login", {
      method: "POST",
      headers: {
        "oai-authenticated-user-id": "owner-a",
        Origin: "https://gym.example",
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
      },
      body: JSON.stringify(credentials),
    });
    assert.equal(loginPhone.status, 200);
    const cookiePhone = cookieOf(loginPhone);

    const loginLaptop = await mf.dispatchFetch("https://gym.example/api/auth/login", {
      method: "POST",
      headers: {
        "oai-authenticated-user-id": "owner-a",
        Origin: "https://gym.example",
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36",
      },
      body: JSON.stringify(credentials),
    });
    assert.equal(loginLaptop.status, 200);
    const cookieLaptop = cookieOf(loginLaptop);

    // List sessions from laptop: current first, device labels parsed cleanly, no token hashes leaked.
    const listRes = await call("/api/auth/sessions", "GET", undefined, cookieLaptop);
    assert.equal(listRes.status, 200);
    const { sessions } = (await listRes.json()) as {
      sessions: Array<{ id: string; deviceLabel: string; current: boolean; token_hash?: string }>;
    };
    assert.equal(sessions.length, 3);
    assert.equal(sessions[0].current, true);
    assert.equal(sessions[0].deviceLabel, "Chrome · macOS");
    assert.ok(sessions.some((s) => s.deviceLabel === "Safari · iPhone"));
    assert.ok(sessions.every((s) => s.token_hash === undefined && s.id.length === 16));

    // Revoke only the phone session.
    const phoneSession = sessions.find((s) => s.deviceLabel === "Safari · iPhone")!;
    const delPhone = await call(`/api/auth/sessions/${phoneSession.id}`, "DELETE", {}, cookieLaptop);
    assert.equal(delPhone.status, 200);
    assert.equal((await call("/api/data", "GET", undefined, cookiePhone)).status, 401);
    assert.equal((await call("/api/data", "GET", undefined, cookie1)).status, 200);

    // Revoke all other sessions: cookie1 dies, laptop survives.
    const revOthers = await call("/api/auth/sessions/revoke-others", "POST", {}, cookieLaptop);
    assert.equal(revOthers.status, 200);
    assert.equal((await call("/api/data", "GET", undefined, cookie1)).status, 401);
    assert.equal((await call("/api/data", "GET", undefined, cookieLaptop)).status, 200);

    // Revoke all sessions (sign out everywhere) without changing password.
    const revAll = await call("/api/auth/sessions/revoke-all", "POST", {}, cookieLaptop);
    assert.equal(revAll.status, 200);
    assert.equal(revAll.headers.get("Clear-Site-Data"), '"cookies"');
    assert.equal((await call("/api/data", "GET", undefined, cookieLaptop)).status, 401);
  } finally {
    await mf.dispose();
  }
});
test("web sessions slide expires_at and refresh cookies on activity without leaking cookies onto /api/exercises", async () => {
  const { mf, db, call } = await setup();
  try {
    const reg = await call("/api/auth/register", "POST", credentials);
    assert.equal(reg.status, 201);
    const cookie = cookieOf(reg);
    const dayMs = 86_400_000;
    const staleExpiry = Date.now() + 2 * dayMs;
    const twoDaysAgo = Date.now() - 2 * dayMs;
    await db.prepare("UPDATE sessions SET last_seen_at = ?, expires_at = ?").bind(twoDaysAgo, staleExpiry).run();

    // /api/exercises never emits Set-Cookie (SW caches it) and leaves cookie refresh for /api/data or /api/auth/session.
    const catalogRes = await call("/api/exercises", "GET", undefined, cookie);
    assert.equal(catalogRes.status, 200);
    assert.equal(catalogRes.headers.getSetCookie().length, 0);

    // Next normal API call slides expires_at forward by 30 days and renews both session cookies.
    const dataRes = await call("/api/data", "GET", undefined, cookie);
    assert.equal(dataRes.status, 200);
    const setCookies = dataRes.headers.getSetCookie();
    assert.equal(setCookies.length, 2);
    assert.match(setCookies[0], /^__Host-tyaga_session=[a-f0-9]{64};.*Max-Age=2592000/);
    assert.match(setCookies[1], /^__Host-tyaga_embedded=[a-f0-9]{64};.*Max-Age=2592000/);
    const row = await db.prepare("SELECT expires_at FROM sessions").first<{ expires_at: number }>();
    assert.ok(row && row.expires_at > Date.now() + 29 * dayMs);

    // Immediate follow-up request does not spam Set-Cookie again within the same 24h window.
    const secondRes = await call("/api/auth/session", "GET", undefined, cookie);
    assert.equal(secondRes.status, 200);
    assert.equal(secondRes.headers.getSetCookie().length, 0);
  } finally {
    await mf.dispose();
  }
});
test("valid primary session cookie beats a stale embedded cookie and heals it while still rejecting duplicate same-name cookies", async () => {
  const { mf, call } = await setup();
  try {
    const reg = await call("/api/auth/register", "POST", credentials);
    assert.equal(reg.status, 201);
    const primaryCookie = cookieOf(reg);
    const staleEmbedded = "__Host-tyaga_embedded=" + "f".repeat(64);

    // Embedded stale cookie listed BEFORE valid primary cookie still authenticates cleanly and refreshes both cookies.
    const healedRes = await call("/api/data", "GET", undefined, `${staleEmbedded}; ${primaryCookie}`);
    assert.equal(healedRes.status, 200);
    const setCookies = healedRes.headers.getSetCookie();
    assert.equal(setCookies.length, 2);
    assert.match(setCookies[0], new RegExp("^" + primaryCookie.replace("=", "=")));
    assert.match(setCookies[1], /^__Host-tyaga_embedded=[a-f0-9]{64};/);

    // Duplicate same-name cookies with differing values are still rejected as ambiguous (401).
    const dupRes = await call("/api/data", "GET", undefined, `${primaryCookie}; __Host-tyaga_session=${"0".repeat(64)}`);
    assert.equal(dupRes.status, 401);
  } finally {
    await mf.dispose();
  }
});
