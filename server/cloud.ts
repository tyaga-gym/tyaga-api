// Cloudflare deployment entry (wrangler.production.jsonc). Instead of the hosting
// platform's identity header, people sign in with email and password: web pages
// carry the session cookie, the Android app sends the same token as Bearer.
import worker, { handleApi, type Env } from "./index";
export { RestTimerCoordinator } from "./RestTimerCoordinator";
export { UserSyncCoordinator } from "./UserSyncCoordinator";
import { BodyTooLargeError, extractSessionToken, json, readTextLimited, storageUnavailable, withD1Retry } from "./http";

const MAX_BODY_BYTES = 500_000;
const MAX_PHOTO_BODY_BYTES = 750_000;
const MAX_AUTH_BODY_BYTES = 12_000;
const AUTH_POSTS = ["/api/auth/register", "/api/auth/login", "/api/auth/recover"];
// No credentials ever cross origins: the app authenticates with a Bearer token,
// so a wildcard origin cannot be used to ride on someone's cookie.
const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Expose-Headers": "X-Tyaga-Session",
  "Access-Control-Max-Age": "86400",
  Vary: "Origin",
};
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (value: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));

function withCors(response: Response, exposeToken = false): Response {
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(CORS)) out.headers.set(name, value);
  if (exposeToken) {
    // The app keeps the token itself; "" after logout.
    const token = response.headers.get("Set-Cookie")?.match(/tyaga_session=([a-f0-9]*)/)?.[1];
    out.headers.delete("Set-Cookie");
    if (token !== undefined) out.headers.set("X-Tyaga-Session", token);
  }
  return out;
}

function sessionToken(request: Request, url: URL) {
  const match = extractSessionToken(request, { url, allowBearer: true });
  return match ? { token: match.token, bearer: match.bearer } : null;
}

/**
 * Sign-in failures per IP: AccountService only limits per account. Успешный
 * запрос счётчик не двигает — иначе 30 удачных входов с одного адреса запирали
 * всех за общим NAT.
 */
const ipKey = (request: Request) => "ip:" + (request.headers.get("CF-Connecting-IP") ?? "unknown");
async function ipFailures(env: Env, request: Request) {
  const row = await withD1Retry(() =>
    env.DB.prepare("SELECT attempts, window_start FROM auth_limits WHERE platform_id = ?")
      .bind(ipKey(request))
      .first<{ attempts: number; window_start: number }>(),
  );
  if (!row) return 0;
  return row.window_start < Date.now() - 900000 ? 0 : row.attempts;
}
async function noteIpFailure(env: Env, request: Request) {
  const now = Date.now();
  await withD1Retry(() =>
    env.DB.batch([
      env.DB.prepare("DELETE FROM auth_limits WHERE window_start < ?").bind(now - 86_400_000),
      env.DB.prepare(
        "INSERT INTO auth_limits (platform_id,attempts,window_start) VALUES (?,1,?) ON CONFLICT(platform_id) DO UPDATE SET attempts = CASE WHEN auth_limits.window_start < ? THEN 1 ELSE auth_limits.attempts + 1 END, window_start = CASE WHEN auth_limits.window_start < ? THEN excluded.window_start ELSE auth_limits.window_start END",
      ).bind(ipKey(request), now, now - 900000, now - 900000),
    ]),
  ).catch(() => {});
}

async function api(request: Request, env: Env, url: URL, ctx?: ExecutionContext) {
  const auth = sessionToken(request, url);
  let platformId: string | undefined;
  if (auth) {
    const hash = await sha256(auth.token);
    const session = await withD1Retry(() =>
      env.DB.prepare(
        "SELECT accounts.platform_id AS platform, sessions.expires_at AS expires FROM sessions JOIN accounts ON accounts.id = sessions.account_id WHERE sessions.token_hash = ?",
      )
        .bind(hash)
        .first<{ platform: string; expires: number }>(),
    );
    if (session && session.expires > Date.now()) {
      platformId = session.platform;
    }
  }
  const authPost = request.method === "POST" && AUTH_POSTS.includes(url.pathname);
  const isPhotoRoute = url.pathname.startsWith("/api/v2/nutrition/photo/") || url.pathname === "/api/v2/telegram/miniapp/photo";
  let body: string | undefined;
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
    try {
      body = await readTextLimited(request, authPost ? MAX_AUTH_BODY_BYTES : isPhotoRoute ? MAX_PHOTO_BODY_BYTES : MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLargeError) return json({ error: error.message }, 413);
      throw error;
    }
  }
  if (authPost) {
    if ((await ipFailures(env, request)) > 30)
      return json({ error: "Слишком много попыток. Попробуй через 15 минут." }, 429);
    let email = "";
    try {
      email = String(JSON.parse(body || "{}").email ?? "").trim().toLowerCase();
    } catch {
      /* AccountService answers malformed JSON itself */
    }
    const owner = email
      ? await withD1Retry(() =>
          env.DB.prepare("SELECT platform_id FROM accounts WHERE email = ?").bind(email).first<{ platform_id: string }>(),
        )
      : null;
    if (url.pathname === "/api/auth/register" && owner)
      return json({ error: "Эта почта уже зарегистрирована. Войди с ней." }, 409);
    // Each account is its own identity; an unknown email still gets a fresh one
    // so the password check runs and fails the same way.
    platformId = owner?.platform_id ?? crypto.randomUUID();
  }
  const headers = new Headers(request.headers);
  // Never trust a client-supplied identity header.
  headers.set("oai-authenticated-user-id", platformId ?? "visitor:" + crypto.randomUUID());
  if (auth?.bearer || (authPost && request.headers.get("Origin") !== url.origin)) {
    // Bearer and cross-origin sign-in carry no ambient credentials: no CSRF risk.
    headers.set("Origin", url.origin);
    headers.delete("Authorization");
    if (auth) headers.set("Cookie", `__Host-tyaga_session=${auth.token}; tyaga_session=${auth.token}`);
    else headers.delete("Cookie");
  }
  const response = await handleApi(new Request(request.url, { method: request.method, headers }), env, body, ctx);
  // 401 — неверные учётные данные; 409 «почта занята» попыткой не считается.
  if (authPost && response.status === 401) await noteIpFailure(env, request);
  return response;
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/webhooks/telegram") return worker.fetch(request, env, ctx);
    // Live Sync WebSocket upgrade (authenticated directly by cookie/token)
    if (url.pathname === "/api/v2/sync/ws" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      return api(request, env, url, ctx).catch(storageUnavailable);
    }
    if (!url.pathname.startsWith("/api/")) return worker.fetch(request, env, ctx);
    if (request.method === "OPTIONS") return withCors(new Response(null, { status: 204 }));
    const origin = request.headers.get("Origin");
    // Gateway lookups happen before handleApi: keep the same JSON and CORS contract on failure.
    const response = await api(request, env, url, ctx).catch(storageUnavailable);
    if (!origin || origin === url.origin) return response;
    return withCors(response, true);
  },
  queue: worker.queue,
  scheduled: worker.scheduled,
};
