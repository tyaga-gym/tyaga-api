import { MachineRepository } from "./MachineRepository";
import { validAgentExecution, validMachine } from "./validation";
import { ChallengeRepository } from "./ChallengeRepository";
import { DEFAULT_SETTINGS, type Workout } from "@tyaga-app/core/lib/model";
import {
  validWorkout,
  validSettings,
  validRevision,
  InputError,
  parseRequestJson,
  validRoutine,
  str,
  num,
  object,
} from "./validation";
import { SyncService } from "./SyncService";
import { ExerciseRepository } from "./ExerciseRepository";
import { ProductRepository } from "./ProductRepository";
import { PersonalExerciseFactory } from "./PersonalExerciseFactory";
import { HistoryImportService } from "./HistoryImportService";
import { ImportReceiptService } from "./ImportReceiptService";
import { BackupImportService } from "./BackupImportService";
import { exerciseById } from "@tyaga-app/core/lib/model";
import { AccountService, AuthError } from "./AccountService";
import type { AccountProfile } from "@tyaga-app/core/lib/account";
import { FriendsRepository } from "./FriendsRepository";
import { SharedProgramRepository } from "./SharedProgramRepository";
import { MeetupRepository } from "./MeetupRepository";
import { LiveRoomService } from "./LiveRoomService";
import { BodyweightRepository } from "./BodyweightRepository";
import { NutritionRepository } from "./NutritionRepository";
import { NutritionSyncV2Repository, type UserFoodRecord, type UserRecipeRecord } from "./NutritionSyncV2Repository";
import { NutritionMiniAppService } from "./NutritionMiniAppService";
import { NutritionChatService } from "./NutritionChatService";
import { PhotoSessionService } from "./PhotoSessionService";
import { FoodCatalogService } from "./FoodCatalogService";
import { TelegramLinkService } from "./TelegramLinkService";
import { extractRequestMeta, TelegramAuthService } from "./TelegramAuthService";
import { notifyUserSync } from "./UserSyncNotifier";
import { buildCrossDomainNutritionAnalytics, buildDynamicDayBudget } from "@tyaga-app/core/domain/NutritionAnalyticsEngine";
import { AdaptiveTdeeEstimator, type DailyNutritionLog, type DupDayType, type GoalMode, type NutritionProfile } from "@tyaga-app/core/domain/AdaptiveNutritionEngine";
import { addCalendarDays } from "@tyaga-app/core/lib/calendar";
import type { Workout as CoreWorkout } from "@tyaga-app/core/lib/types";
import {
  handleTelegramWebhook,
  processTelegramUpdate,
  runTelegramNutritionCron,
} from "./TelegramBotService";
import { verifyMiniAppInitData, type TelegramUpdate } from "./TelegramClient";
import type { FoodEntry } from "@tyaga-app/core/domain/NutritionVerifier";
import { PreferencesRepository } from "./PreferencesRepository";
import { BiomechanicsAgentService } from "./BiomechanicsAgentService";
import { handleOpenUiCoach } from "./OpenUiCoachService";
import { handleRestPush } from "./RestPushRoutes";
import { BodyTooLargeError, extractSessionToken, json, readTextLimited, storageUnavailable } from "./http";
import { type Env, resolveVerifierMode } from "./env";
import { errorName, logEvent } from "./logger";
export type { Env };
const MAX_BODY_BYTES = 500_000;
type WorkoutRow = { payload: string; revision: number; updated_at: string };
const fromRow = (row: WorkoutRow): Workout => ({
  ...JSON.parse(row.payload),
  revision: row.revision,
  updatedAt: row.updated_at,
});

export async function handleApi(
  request: Request,
  env: Env,
  preReadBody?: string,
  executionCtx?: Pick<ExecutionContext, "waitUntil">,
) {
  const url = new URL(request.url);
  const reqId = request.headers.get("X-Request-Id") ?? crypto.randomUUID();
  const startedAt = Date.now();
  const withReqId = (res: Response) => {
    const out = new Response(res.body, res);
    out.headers.set("X-Request-Id", reqId);
    return out;
  };
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }
  if (url.pathname === "/api/health" && request.method === "GET") {
    return withReqId(json({ ok: true, env: env.APP_ENV ?? "local" }));
  }
  if (url.pathname === "/api/health/deps" && request.method === "GET") {
    try {
      await env.DB.prepare("SELECT 1 AS ok").first();
      return withReqId(
        json({ ok: true, db: "ok", verifierMode: resolveVerifierMode(env) }),
      );
    } catch (error) {
      logEvent({ level: "error", event: "health_db_failed", reqId, errName: errorName(error) });
      return withReqId(
        json({ ok: false, db: "unavailable", verifierMode: resolveVerifierMode(env) }, 503),
      );
    }
  }
  // Telegram webhook (authenticated via X-Telegram-Bot-Api-Secret-Token, before session auth)
  if (url.pathname === "/webhooks/telegram" && request.method === "POST") {
    return withReqId(await handleTelegramWebhook(request, env, executionCtx));
  }
  // Telegram Mini App initData HMAC-SHA256 verification -> issues a 24h session token (cookie + JSON)
  if (url.pathname === "/api/v2/telegram/miniapp/auth" && request.method === "POST") {
    try {
      const authHeader = request.headers.get("Authorization") ?? "";
      const tmaHeader = authHeader.toLowerCase().startsWith("tma ") ? authHeader.slice(4).trim() : "";
      const bodyRaw = tmaHeader ? {} : object(await readBody(request, preReadBody));
      const initData = tmaHeader || str((bodyRaw as Record<string, unknown>).initData, 4000, 10);
      if (!env.TG_BOT_TOKEN) return withReqId(json({ error: "Telegram-бот не настроен" }, 503));
      const check = await verifyMiniAppInitData(initData, env.TG_BOT_TOKEN, 86_400);
      if (!check.valid) return withReqId(json({ error: "Неверная подпись Telegram Mini App" }, 401));
      const links = new TelegramLinkService(env.DB);
      let link = await links.getActiveLinkByTelegramId(check.telegramUserId);
      if (!link) {
        link = await links.ensureShadowAccount(
          check.telegramUserId,
          check.telegramUserId,
          check.firstName,
          check.username,
        );
      }

      const hex = (bytes: ArrayBuffer | Uint8Array) =>
        [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
      const sha256Hex = async (val: string) =>
        hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(val)));

      const sessionToken = hex(crypto.getRandomValues(new Uint8Array(32)));
      const tokenHash = await sha256Hex(sessionToken);
      const sid = (await sha256Hex(`sid:${tokenHash}`)).slice(0, 16);
      const now = Date.now();
      const ttlMs = 86_400_000;
      const ua = (request.headers.get("User-Agent") ?? "TelegramMiniApp").slice(0, 200);
      await env.DB.prepare(
        "INSERT INTO sessions (token_hash, id, account_id, user_agent, last_seen_at, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
        .bind(tokenHash, sid, link.user_id, ua, now, now + ttlMs, now)
        .run();

      const res = json({ ok: true, accountId: link.user_id, telegramUserId: check.telegramUserId, sessionToken });
      const out = new Response(res.body, res);
      const maxAge = Math.floor(ttlMs / 1000);
      if (url.protocol === "https:") {
        out.headers.append("Set-Cookie", `__Host-tyaga_session=${sessionToken}; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=${maxAge}`);
        out.headers.append("Set-Cookie", `__Host-tyaga_embedded=${sessionToken}; Path=/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=${maxAge}`);
      } else {
        out.headers.append("Set-Cookie", `tyaga_session=${sessionToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`);
      }
      return withReqId(out);
    } catch (error) {
      if (error instanceof InputError) return withReqId(json({ error: error.message }, 400));
      return withReqId(json({ error: "Ошибка авторизации Mini App" }, 401));
    }
  }
  // Bidirectional Telegram <-> Web public auth routes (before session check)
  if (url.pathname === "/api/auth/telegram/config" && request.method === "GET") {
    return withReqId(
      json({
        botUsername: env.TG_BOT_USERNAME ?? "TyagaFitBot",
        oidcEnabled: Boolean(env.TG_OIDC_CLIENT_ID && env.TG_OIDC_CLIENT_SECRET),
        codeLoginEnabled: Boolean(env.TG_BOT_TOKEN),
      }),
    );
  }
  if (url.pathname === "/api/auth/telegram/handoff" && request.method === "POST") {
    try {
      const body = object(await readBody(request, preReadBody));
      const rawToken = str(body.token, 128, 16);
      const tgAuth = new TelegramAuthService(env);
      const handoffAccountId = await tgAuth.exchangeHandoffToken(rawToken);
      if (!handoffAccountId) return withReqId(json({ error: "Ссылка для входа устарела или уже использована." }, 401));

      const handoffAcc = await env.DB.prepare(
        "SELECT id, email, display_name, time_zone, body_mass_kg, revision, created_at FROM accounts WHERE id = ?",
      )
        .bind(handoffAccountId)
        .first<{ id: string; email: string; display_name: string; time_zone: string; body_mass_kg: number | null; revision: number; created_at: string }>();

      // Guard: if browser is ALREADY logged into a REAL Tyaga account and the handoff belongs to a
      // Telegram shadow account, NEVER overwrite the real session! Return a link_offer so the user
      // can bind & merge Telegram into their existing account in 1 click.
      const existingMatch = extractSessionToken(request, { url, allowBearer: false });
      if (existingMatch?.token && handoffAcc && handoffAcc.email.endsWith("@local.invalid")) {
        const hashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(existingMatch.token));
        const tokenHash = [...new Uint8Array(hashBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
        const currentAcc = await env.DB.prepare(
          "SELECT accounts.id, accounts.email, accounts.display_name, accounts.time_zone, accounts.body_mass_kg, accounts.revision, accounts.created_at FROM sessions JOIN accounts ON accounts.id = sessions.account_id WHERE sessions.token_hash = ? AND sessions.expires_at > ?",
        )
          .bind(tokenHash, Date.now())
          .first<{ id: string; email: string; display_name: string; time_zone: string; body_mass_kg: number | null; revision: number; created_at: string }>();
        if (currentAcc && currentAcc.id !== handoffAcc.id && !currentAcc.email.endsWith("@local.invalid")) {
          const mergePreview = await tgAuth.previewAccountMerge(handoffAcc.id, currentAcc.id);
          return withReqId(
            json({
              ok: true,
              mode: "link_offer",
              shadowAccountId: handoffAcc.id,
              mergePreview,
              profile: {
                id: currentAcc.id,
                email: currentAcc.email,
                displayName: currentAcc.display_name,
                timeZone: currentAcc.time_zone,
                bodyMassKg: currentAcc.body_mass_kg,
                revision: currentAcc.revision,
                createdAt: currentAcc.created_at,
              },
            }),
          );
        }
      }

      const issued = await issueWebSession(env.DB, handoffAccountId, request, url);
      const out = new Response(
        JSON.stringify({
          ok: true,
          mode: "signed_in",
          sessionToken: issued.sessionToken,
          profile: handoffAcc
            ? {
                id: handoffAcc.id,
                email: handoffAcc.email,
                displayName: handoffAcc.display_name,
                timeZone: handoffAcc.time_zone,
                bodyMassKg: handoffAcc.body_mass_kg,
                revision: handoffAcc.revision,
                createdAt: handoffAcc.created_at,
              }
            : null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
      for (const c of issued.cookies) out.headers.append("Set-Cookie", c);
      out.headers.set("Referrer-Policy", "no-referrer");
      return withReqId(out);
    } catch (error) {
      if (error instanceof InputError) return withReqId(json({ error: error.message }, 400));
      return withReqId(json({ error: "Ошибка входа по ссылке." }, 401));
    }
  }
  if (url.pathname === "/api/auth/telegram/code/start" && request.method === "POST") {
    const tgAuth = new TelegramAuthService(env);
    const created = await tgAuth.startWebCodeLogin(
      env.TG_BOT_USERNAME ?? "TyagaFitBot",
      extractRequestMeta(request),
    );
    const secure = url.protocol === "https:" ? "; Secure" : "";
    const out = new Response(
      JSON.stringify({
        shortCode: created.shortCode,
        deepLink: created.deepLink,
        expiresAtMs: created.expiresAtMs,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
    out.headers.append(
      "Set-Cookie",
      `tyaga_tg_pending=${created.pendingSessionKey}; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=300`,
    );
    return withReqId(out);
  }
  if (url.pathname === "/api/auth/telegram/code/status" && request.method === "GET") {
    const cookieHeader = request.headers.get("Cookie") ?? "";
    const match = cookieHeader.match(/(?:^|;\s*)tyaga_tg_pending=([A-Za-z0-9_-]+)/);
    const pendingKey = match?.[1] ?? "";
    if (!pendingKey) return withReqId(json({ status: "expired" }));
    const tgAuth = new TelegramAuthService(env);
    const poll = await tgAuth.pollWebCodeLogin(pendingKey);
    if (poll.status === "confirmed" && poll.userId) {
      const issued = await issueWebSession(env.DB, poll.userId, request, url);
      const acc = await env.DB.prepare("SELECT id, email, display_name, time_zone, body_mass_kg, revision, created_at FROM accounts WHERE id = ?")
        .bind(poll.userId)
        .first<{ id: string; email: string; display_name: string; time_zone: string; body_mass_kg: number | null; revision: number; created_at: string }>();
      const out = new Response(
        JSON.stringify({
          status: "confirmed",
          sessionToken: issued.sessionToken,
          profile: acc
            ? {
                id: acc.id,
                email: acc.email,
                displayName: acc.display_name,
                timeZone: acc.time_zone,
                bodyMassKg: acc.body_mass_kg,
                revision: acc.revision,
                createdAt: acc.created_at,
              }
            : null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
      for (const c of issued.cookies) out.headers.append("Set-Cookie", c);
      out.headers.append("Set-Cookie", "tyaga_tg_pending=; Path=/; HttpOnly; Max-Age=0");
      return withReqId(out);
    }
    return withReqId(json({ status: poll.status }));
  }
  if (url.pathname === "/api/auth/telegram/oidc/start" && request.method === "GET") {
    if (!env.TG_OIDC_CLIENT_ID) {
      return withReqId(json({ error: "Telegram OIDC ещё не настроен — используйте вход по 6-значному коду." }, 501));
    }
    return withReqId(json({ error: "OIDC redirect ready — configure TG_OIDC_CLIENT_SECRET." }, 501));
  }
  const userId = request.headers.get("oai-authenticated-user-id");
  if (!userId)
    return withReqId(json(
      { error: "Войдите в аккаунт, чтобы сохранить тренировки." },
      401,
    ));
  if (!["GET", "HEAD"].includes(request.method)) {
    const origin = request.headers.get("Origin");
    if (!origin || origin !== url.origin)
      return withReqId(json({ error: "Недопустимый источник запроса" }, 403));
    const mediaType = request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
    if (mediaType !== "application/json")
      return withReqId(json({ error: "Требуется JSON" }, 415));
  }
  const readJson = () => readBody(request, preReadBody);
  try {
    const card = url.pathname.match(/^\/api\/profiles\/([a-f0-9-]{36})$/i);
    if (card && request.method === "GET") return withReqId(json(await FriendsRepository.publicCard(env.DB, card[1])));
    const accounts = new AccountService(env.DB, userId, env.onSessionToken);
    const authResponse = await accounts.handle(request, preReadBody);
    if (authResponse) return withReqId(authResponse);
    // Skip Set-Cookie sliding refresh on /api/exercises so SW catalog cache never stores session tokens.
    const activeAccount = await accounts.require(request, { refreshCookie: url.pathname !== "/api/exercises" });
    const response = await handleAuthorizedApi(request, env, url, userId, activeAccount, readJson, executionCtx);
    return withReqId(accounts.withRefreshedSession(request, response));
  } catch (error) {
    if (error instanceof BodyTooLargeError) return withReqId(json({ error: error.message }, 413));
    if (error instanceof AuthError) return withReqId(json({ error: error.message }, error.status));
    if (error instanceof InputError) return withReqId(json({ error: error.message }, 400));
    if (error instanceof URIError) return withReqId(json({ error: "Некорректный адрес" }, 400));
    logEvent({
      level: "error",
      event: "api_unhandled_error",
      reqId,
      errName: errorName(error),
      durationMs: Date.now() - startedAt,
      meta: { method: request.method },
    });
    return withReqId(storageUnavailable(error));
  }
}

async function handleAuthorizedApi(
  request: Request,
  env: Env,
  url: URL,
  userId: string,
  activeAccount: AccountProfile,
  readJson: () => Promise<unknown>,
  executionCtx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
    if (url.pathname.startsWith("/api/push/")) return await handleRestPush(request, env, activeAccount.id, readJson);
    if (url.pathname.startsWith("/api/ai-coach/")) {
      return await handleOpenUiCoach(request, env, url, userId, activeAccount, readJson);
    }
    if (url.pathname.startsWith("/api/v4/biomechanics/")) {
      const agentSvc = new BiomechanicsAgentService(env.DB, activeAccount.id, env, executionCtx);
      if (url.pathname === "/api/v4/biomechanics/resolve" && request.method === "POST") {
        const body = object(await readJson());
        const result = await agentSvc.resolve({
          queryText: str(body.queryText, 240, 1),
          locale: body.locale === "en" ? "en" : "ru",
          imageBase64: typeof body.imageBase64 === "string" ? body.imageBase64 : undefined,
          executionProfile: body.executionProfile == null ? undefined : validAgentExecution(body.executionProfile),
          machineBrandHint:
            typeof body.machineBrandHint === "string" ? body.machineBrandHint.slice(0, 120) : undefined,
          userId: activeAccount.id,
          longLevers: body.longLevers === true,
        });
        return json(result);
      }
      if (url.pathname === "/api/v4/biomechanics/clarify" && request.method === "POST") {
        const body = object(await readJson());
        return json(
          await agentSvc.clarify({
            canonicalSlug: str(body.canonicalSlug, 80, 1),
            updatedDescriptor: body.updatedDescriptor as Parameters<BiomechanicsAgentService["clarify"]>[0]["updatedDescriptor"],
            executionPatch:
              body.executionPatch && typeof body.executionPatch === "object"
                ? (body.executionPatch as Record<string, unknown>)
                : undefined,
          }),
        );
      }
      if (url.pathname === "/api/v4/biomechanics/feedback" && request.method === "POST") {
        const body = object(await readJson());
        return json(
          await agentSvc.submitFeedback({
            canonicalSlug: str(body.canonicalSlug, 80, 1),
            proposedDescriptor: body.proposedDescriptor as Parameters<BiomechanicsAgentService["submitFeedback"]>[0]["proposedDescriptor"],
          }),
        );
      }
      if (url.pathname === "/api/v4/biomechanics/catalog/sync" && request.method === "GET") {
        const since = Number(url.searchParams.get("since") ?? "0") || 0;
        return json(await agentSvc.syncCatalog(since));
      }
      return json({ error: "Не найдено" }, 404);
    }
    if(url.pathname==="/api/challenges"||url.pathname.startsWith("/api/challenges/")) {
      const challenges=new ChallengeRepository(env.DB,activeAccount);
      if(url.pathname==="/api/challenges"&&request.method==="GET")return json(await challenges.read());
      if(url.pathname==="/api/challenges"&&request.method==="POST")return json(await challenges.create(await readJson()));
      if(request.method==="PUT"&&url.pathname.startsWith("/api/challenges/")){await challenges.act(str(decodeURIComponent(url.pathname.slice("/api/challenges/".length)),80,1),await readJson());return json({ok:true});}
      return json({error:"Не найдено"},404);
    }
    if (url.pathname === "/api/bodyweight" || url.pathname.startsWith("/api/bodyweight/")) {
      const profile = await env.DB.prepare(
        "SELECT payload FROM settings WHERE owner_id = ?",
      )
        .bind(userId)
        .first<{ payload: string }>();
      const effectiveTimeZone =
        (profile ? (JSON.parse(profile.payload) as { timeZone?: string }).timeZone : undefined) ??
        activeAccount.timeZone;
      const weights = new BodyweightRepository(env.DB, userId, effectiveTimeZone, activeAccount.id);
      if (request.method === "GET" && url.pathname === "/api/bodyweight") return json({...await weights.read(),accountId:activeAccount.id});
      if (request.method === "PUT" && url.pathname.startsWith("/api/bodyweight/")) {
        const key = decodeURIComponent(url.pathname.slice("/api/bodyweight/".length));
        if (!key) return json({ error: "Не найдено" }, 404);
        const result=await weights.save(key,await readJson());
        return result.saved?json({document:result.saved}):json({error:"Замер изменён на другом устройстве. Выбери версию для сохранения.",document:result.current},409);
      }
      return json({error:"Не найдено"},404);
    }
    if (url.pathname === "/api/nutrition" || url.pathname.startsWith("/api/nutrition/")) {
      const nutrition = new NutritionRepository(env.DB, activeAccount.id);
      if (url.pathname === "/api/nutrition" && request.method === "GET") return json(await nutrition.read());
      if (url.pathname === "/api/nutrition" && request.method === "PUT") {
        const res = json(await nutrition.save(await readJson()));
        const out = new Response(res.body, res);
        out.headers.set("X-Tyaga-Sync-Deprecated", "v1");
        return out;
      }
      if (url.pathname === "/api/nutrition/checkins" && request.method === "GET") return json(await nutrition.listCheckins());
      if (url.pathname === "/api/nutrition/checkins" && request.method === "POST") return json(await nutrition.saveCheckin(await readJson()));
      return json({ error: "Не найдено" }, 404);
    }
    if (url.pathname.startsWith("/api/v2/telegram/")) {
      const links = new TelegramLinkService(env.DB);
      const tgAuth = new TelegramAuthService(env);
      if (url.pathname === "/api/v2/telegram/link-token" && request.method === "POST") {
        return json(
          await tgAuth.createWebToTgLink(
            activeAccount.id,
            env.TG_BOT_USERNAME ?? "TyagaFitBot",
            extractRequestMeta(request),
          ),
        );
      }
      if (url.pathname === "/api/v2/telegram/handoff" && request.method === "POST") {
        return json(await tgAuth.createMiniAppHandoff(activeAccount.id, url.origin));
      }
      if (url.pathname === "/api/v2/telegram/status" && request.method === "GET") {
        const link = await links.getActiveLinkByUser(activeAccount.id);
        const acc = await env.DB.prepare("SELECT email FROM accounts WHERE id = ?")
          .bind(activeAccount.id)
          .first<{ email: string }>();
        return json({
          linked: Boolean(link),
          username: link?.telegram_username ?? null,
          isShadowAccount: Boolean(acc?.email?.endsWith("@local.invalid")),
          notificationsOptIn: link ? link.notifications_opt_in === 1 : false,
          reminderLocalHhmm: link?.reminder_local_hhmm ?? "20:30",
          isBotBlocked: link ? link.is_bot_blocked === 1 : false,
          linkedAtMs: link?.linked_at_ms ?? null,
        });
      }
      if (url.pathname === "/api/v2/telegram/link" && request.method === "DELETE") {
        const force = url.searchParams.get("force") === "1";
        const res = await tgAuth.safeUnlinkTelegram(activeAccount.id, { force });
        if (!res.ok) return json({ error: res.error }, res.status);
        return json({ ok: true });
      }
      if (url.pathname === "/api/v2/telegram/link-by-credentials" && request.method === "POST") {
        const v = object(await readJson());
        const res = await tgAuth.linkMiniAppByCredentials(
          activeAccount.id,
          str(v.email, 254, 3),
          str(v.password, 128, 10),
          executionCtx,
        );
        if (!res.ok) return json({ error: res.error }, res.status);
        const issued = await issueWebSession(env.DB, res.accountId, request, url);
        const out = new Response(
          JSON.stringify({
            ok: true,
            accountId: res.accountId,
            displayName: res.displayName,
            email: res.email,
            mergedEntries: res.mergedEntries,
            sessionToken: issued.sessionToken,
          }),
          { status: 200, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } },
        );
        for (const c of issued.cookies) out.headers.append("Set-Cookie", c);
        return out;
      }
      if (url.pathname === "/api/v2/telegram/link-by-code" && request.method === "POST") {
        const v = object(await readJson());
        const res = await tgAuth.linkMiniAppByShortCode(activeAccount.id, str(v.code, 16, 4), executionCtx);
        if (!res.ok) return json({ error: res.error }, res.status);
        const issued = await issueWebSession(env.DB, res.accountId, request, url);
        const out = new Response(
          JSON.stringify({
            ok: true,
            accountId: res.accountId,
            displayName: res.displayName,
            email: res.email,
            mergedEntries: res.mergedEntries,
            sessionToken: issued.sessionToken,
          }),
          { status: 200, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } },
        );
        for (const c of issued.cookies) out.headers.append("Set-Cookie", c);
        return out;
      }
      if (url.pathname === "/api/v2/telegram/notifications" && request.method === "PUT") {
        const v = object(await readJson());
        await links.updateNotifications(
          activeAccount.id,
          Boolean(v.optIn),
          typeof v.reminderLocalHhmm === "string" ? v.reminderLocalHhmm : undefined,
        );
        return json({ ok: true });
      }
      return json({ error: "Не найдено" }, 404);
    }
    if (url.pathname.startsWith("/api/v2/account/")) {
      const tgAuth = new TelegramAuthService(env);
      if (url.pathname === "/api/v2/account/merge/preview" && request.method === "POST") {
        const body = object(await readJson());
        const sourceUserId = str(body.sourceUserId, 80, 1);
        return json(await tgAuth.previewAccountMerge(sourceUserId, activeAccount.id));
      }
      if (url.pathname === "/api/v2/account/merge/commit" && request.method === "POST") {
        const body = object(await readJson());
        const res = await tgAuth.commitAccountMerge(
          {
            mergeId: typeof body.mergeId === "string" ? body.mergeId : crypto.randomUUID(),
            sourceUserId: str(body.sourceUserId, 80, 1),
            targetUserId: activeAccount.id,
            snapshotHash: str(body.snapshotHash, 128, 16),
            keepGoalFrom: body.keepGoalFrom === "telegram" ? "telegram" : "web",
          },
          executionCtx,
        );
        if (!res.ok) return json({ error: res.error }, res.status);
        return json(res);
      }
      if (url.pathname === "/api/v2/account/backup-credentials" && request.method === "POST") {
        const body = object(await readJson());
        return json(
          await tgAuth.attachBackupCredentials(
            activeAccount.id,
            str(body.email, 200, 3),
            str(body.password, 128, 10),
          ),
        );
      }
      return json({ error: "Не найдено" }, 404);
    }
    if (url.pathname === "/api/v2/sync/ws" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      if (!env.USER_SYNC_DO) return json({ error: "Live sync не подключён" }, 503);
      const stub = env.USER_SYNC_DO.get(env.USER_SYNC_DO.idFromName(activeAccount.id));
      return stub.fetch(new Request(`https://user-sync.internal/ws?epoch=1`, request));
    }
    if (url.pathname.startsWith("/api/v2/nutrition/")) {
      const syncV2 = new NutritionSyncV2Repository(env.DB, activeAccount.id);
      const catalog = new FoodCatalogService(env.CATALOG_DB);
      const miniApp = new NutritionMiniAppService(env, activeAccount.id);
      const photoSvc = new PhotoSessionService(env, executionCtx);
      // 3-Stage interactive photo sessions (zero stored images)
      if (url.pathname === "/api/v2/nutrition/photo/analyze" && request.method === "POST") {
        const body = object(await readJson());
        const b64 = str(body.imageBase64, 700_000, 10);
        const cleaned = b64.includes(",") ? b64.slice(b64.indexOf(",") + 1) : b64;
        const bin = atob(cleaned.replace(/\s+/g, ""));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const dateStr = typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
          ? body.date
          : new Date().toISOString().slice(0, 10);
        const mealSlot = typeof body.mealSlot === "string" ? (body.mealSlot as FoodEntry["mealSlot"]) : "other";
        const sourceSurface = body.sourceSurface === "mini_app" ? "mini_app" : "web_pwa";
        return json(
          await photoSvc.analyzePhoto({
            userId: activeAccount.id,
            imageBuffer: bytes.buffer,
            mimeType: typeof body.mimeType === "string" ? body.mimeType : "image/jpeg",
            logDate: dateStr,
            mealSlot,
            sourceSurface,
            forceEstimate: body.forceEstimate === true,
          }),
        );
      }
      const photoClarifyMatch = url.pathname.match(/^\/api\/v2\/nutrition\/photo\/sessions\/([^/]+)\/clarify$/);
      if (photoClarifyMatch && request.method === "POST") {
        const body = object(await readJson());
        const res = await photoSvc.applyChip(
          activeAccount.id,
          decodeURIComponent(photoClarifyMatch[1]),
          str(body.questionId, 40, 1),
          str(body.optionId, 40, 1),
        );
        if (!res.ok) return json({ error: res.error }, 404);
        return json(res);
      }
      const photoIngMatch = url.pathname.match(/^\/api\/v2\/nutrition\/photo\/sessions\/([^/]+)\/ingredient$/);
      if (photoIngMatch && request.method === "PATCH") {
        const body = object(await readJson());
        const res = await photoSvc.editIngredient(
          activeAccount.id,
          decodeURIComponent(photoIngMatch[1]),
          Number(body.index ?? -1),
          {
            grams: typeof body.grams === "number" ? body.grams : undefined,
            remove: body.remove === true,
          },
        );
        if (!res.ok) return json({ error: res.error }, 404);
        return json(res);
      }
      const photoFrame2Match = url.pathname.match(/^\/api\/v2\/nutrition\/photo\/sessions\/([^/]+)\/second-frame$/);
      if (photoFrame2Match && request.method === "POST") {
        const body = object(await readJson());
        const b64 = str(body.imageBase64, 700_000, 10);
        const cleaned = b64.includes(",") ? b64.slice(b64.indexOf(",") + 1) : b64;
        const bin = atob(cleaned.replace(/\s+/g, ""));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const res = await photoSvc.applySecondFrame(
          activeAccount.id,
          decodeURIComponent(photoFrame2Match[1]),
          bytes.buffer,
          typeof body.mimeType === "string" ? body.mimeType : "image/jpeg",
        );
        if (!res.ok) return json({ error: res.error }, 400);
        return json(res);
      }
      const photoCommitMatch = url.pathname.match(/^\/api\/v2\/nutrition\/photo\/sessions\/([^/]+)\/commit$/);
      if (photoCommitMatch && request.method === "POST") {
        const body = object(await readJson().catch(() => ({})));
        const res = await photoSvc.commitSession(activeAccount.id, decodeURIComponent(photoCommitMatch[1]), {
          mealSlot: typeof body.mealSlot === "string" ? (body.mealSlot as FoodEntry["mealSlot"]) : undefined,
        });
        if (!res.ok) return json({ error: res.error }, 400);
        return json(res);
      }
      if (url.pathname === "/api/v2/nutrition/analytics" && request.method === "GET") {
        const winRaw = Number(url.searchParams.get("window") ?? "30");
        const windowDays = ([14, 30, 90, 180].includes(winRaw) ? winRaw : 30) as 14 | 30 | 90 | 180;
        const todayIso = new Date().toISOString().slice(0, 10);
        const startIso = addCalendarDays(todayIso, -(windowDays - 1));
        const [npRow, logsRows, entriesRows, weightsRows, workoutsRows] = await env.DB.batch([
          env.DB.prepare("SELECT * FROM nutrition_profiles WHERE user_id = ?").bind(activeAccount.id),
          env.DB.prepare("SELECT * FROM daily_nutrition_logs WHERE user_id = ? AND log_date >= ? ORDER BY log_date ASC").bind(activeAccount.id, startIso),
          env.DB.prepare("SELECT * FROM nutrition_food_entries WHERE user_id = ? AND log_date >= ? AND deleted_at_ms IS NULL").bind(activeAccount.id, addCalendarDays(todayIso, -14)),
          env.DB.prepare("SELECT payload FROM bodyweight_documents WHERE owner_id IN (?, ?) AND doc_key LIKE 'weight:%' AND deleted = 0").bind(userId, activeAccount.id),
          env.DB.prepare("SELECT payload FROM workouts WHERE owner_id IN (?, ?) AND date >= ?").bind(userId, activeAccount.id, startIso),
        ]);
        const np = (npRow.results[0] ?? {}) as Record<string, unknown>;
        const uiPrefs = np.ui_prefs_json ? (JSON.parse(String(np.ui_prefs_json)) as Record<string, unknown>) : {};
        const profile: NutritionProfile = {
          sex: (np.sex as NutritionProfile["sex"]) ?? "male",
          ageYears: Number(np.age_years ?? 28),
          heightCm: Number(np.height_cm ?? 178),
          weightKg: Number(np.baseline_weight_kg ?? activeAccount.bodyMassKg ?? 80),
          bodyFatPct: np.body_fat_pct == null ? null : Number(np.body_fat_pct),
          ffmFormula: (np.ffm_formula as NutritionProfile["ffmFormula"]) ?? "janmahasatian",
          neatLevel: (np.neat_level as NutritionProfile["neatLevel"]) ?? "moderate",
          weeklyTrainingSessions: Number(np.weekly_training_sessions ?? 4),
          trainingLevel: (np.training_level as NutritionProfile["trainingLevel"]) ?? "intermediate",
          longLevers: Number(np.long_levers ?? 0) === 1,
        };
        const goalMode = ((np.goal_mode_v2 ?? np.goal_mode) as GoalMode) ?? "maintenance";
        const prior = new AdaptiveTdeeEstimator().estimatePriorTdee(profile);
        const targetKcal = Math.round(Number(np.current_target_kcal ?? prior.priorTdeeKcal));
        const nutritionLogs: DailyNutritionLog[] = (logsRows.results as Array<Record<string, unknown>>).map((r) => ({
          date: String(r.log_date),
          caloriesKcal: Number(r.calories_kcal ?? 0),
          proteinG: r.protein_g == null ? undefined : Number(r.protein_g),
          fatG: r.fat_g == null ? undefined : Number(r.fat_g),
          carbsG: r.carbs_g == null ? undefined : Number(r.carbs_g),
          dayType: (r.day_type as DupDayType) ?? "push",
          partialLog: Number(r.partial_log ?? 0) === 1,
          dayStatus: r.day_status as DailyNutritionLog["dayStatus"],
          sigmaKcalDay: r.sigma_kcal_day == null ? undefined : Number(r.sigma_kcal_day),
        }));
        const foodEntries: FoodEntry[] = (entriesRows.results as Array<Record<string, unknown>>).map((r) => ({
          id: String(r.id),
          userId: activeAccount.id,
          logDate: String(r.log_date),
          mealSlot: (r.meal_slot as FoodEntry["mealSlot"]) ?? "other",
          localTimeHhmm: r.local_time_hhmm ? String(r.local_time_hhmm) : null,
          tzOffsetMin: Number(r.tz_offset_min ?? 180),
          foodRefType: (r.food_ref_type as FoodEntry["foodRefType"]) ?? "ad_hoc",
          foodRefId: r.food_ref_id ? String(r.food_ref_id) : null,
          displayName: String(r.display_name),
          grams: Number(r.grams),
          weightState: (r.weight_state as FoodEntry["weightState"]) ?? "as_packaged",
          yieldFactorApplied: Number(r.yield_factor_applied ?? 1),
          macros: {
            kcal: Number(r.kcal ?? 0),
            proteinG: Number(r.protein_g ?? 0),
            fatG: Number(r.fat_g ?? 0),
            carbsG: Number(r.carbs_g ?? 0),
            fiberG: Number(r.fiber_g ?? 0),
            polyolsG: Number(r.polyols_g ?? 0),
            alcoholG: Number(r.alcohol_g ?? 0),
          },
          sourceType: r.source_type as FoodEntry["sourceType"],
          confidence: Number(r.confidence ?? 0.7),
          sigmaKcal: Number(r.sigma_kcal ?? 0),
          rhoIntra: Number(r.rho_intra ?? 0.35),
          inputChannel: r.input_channel as FoodEntry["inputChannel"],
          entryKind: (r.entry_kind as FoodEntry["entryKind"]) ?? "item",
          telegramChatId: null,
          telegramMessageId: null,
          botCardMessageId: null,
          clarificationApplied: Number(r.clarification_applied ?? 0) === 1,
          revision: Number(r.revision ?? 1),
          updatedAtMs: Number(r.updated_at_ms ?? 0),
          deletedAtMs: null,
        }));
        const weighIns = (weightsRows.results as Array<{ payload: string }>)
          .map((r) => {
            try {
              const p = JSON.parse(r.payload) as { date?: string; kg?: number; weightKg?: number };
              return p.date && (p.kg || p.weightKg) ? { date: p.date, weightKg: Number(p.kg ?? p.weightKg) } : null;
            } catch {
              return null;
            }
          })
          .filter((x): x is { date: string; weightKg: number } => Boolean(x));
        const workouts = (workoutsRows.results as Array<{ payload: string }>)
          .map((r) => {
            try {
              return JSON.parse(r.payload) as CoreWorkout;
            } catch {
              return null;
            }
          })
          .filter((x): x is CoreWorkout => Boolean(x));
        const analytics = buildCrossDomainNutritionAnalytics({
          windowDays,
          todayIso,
          nutritionLogs,
          foodEntries,
          weighIns,
          workouts,
          profile,
          goalMode,
          targetKcal,
          creatineStartDate: np.creatine_start_date ? String(np.creatine_start_date) : null,
          creatineStopDate: np.creatine_stop_date ? String(np.creatine_stop_date) : null,
          timingHintDismissed: uiPrefs.timingHintDismissed === true,
        });
        const budget = buildDynamicDayBudget({
          baseTargetKcal: targetKcal,
          tdeeKcal: analytics.energySummary.latestTdeeKcal ?? prior.priorTdeeKcal,
          weightKg: profile.weightKg,
          ffmKg: prior.ffmKg,
          bmrKcal: prior.bmrKcal,
          sex: profile.sex,
          goalMode,
          dayType: "push",
        });
        return json({ analytics, baseBudget: budget, uiPrefs });
      }
      if (url.pathname === "/api/v2/nutrition/day-type-override" && request.method === "POST") {
        const body = object(await readJson());
        const logDate = str(body.date, 10, 10);
        const now = Date.now();
        if (body.action === "restore") {
          await env.DB.prepare("DELETE FROM daily_daytype_overrides WHERE user_id = ? AND log_date = ?")
            .bind(activeAccount.id, logDate)
            .run();
          notifyUserSync(env, executionCtx, activeAccount.id, now, "nutrition");
          return json({ ok: true, logDate, restored: true });
        }
        const dayType = str(body.dayType, 16, 1);
        const reason = typeof body.reason === "string" ? body.reason.slice(0, 120) : "user_confirmed";
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO daily_daytype_overrides (user_id, log_date, day_type, reason, confirmed_at_ms)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(user_id, log_date) DO UPDATE SET day_type = excluded.day_type, reason = excluded.reason, confirmed_at_ms = excluded.confirmed_at_ms`,
          ).bind(activeAccount.id, logDate, dayType, reason, now),
          env.DB.prepare(
            "UPDATE daily_nutrition_logs SET day_type = ?, updated_at_ms = ? WHERE user_id = ? AND log_date = ?",
          ).bind(dayType, now, activeAccount.id, logDate),
        ]);
        notifyUserSync(env, executionCtx, activeAccount.id, now, "nutrition");
        return json({ ok: true, logDate, dayType });
      }
      if (url.pathname === "/api/v2/nutrition/supplements") {
        if (request.method === "GET") return json(await miniApp.getSupplements());
        if (request.method === "PUT") {
          const body = object(await readJson());
          const out = await miniApp.saveSupplements(body.supplements ?? body);
          notifyUserSync(env, executionCtx, activeAccount.id, Date.now(), "nutrition");
          return json(out);
        }
        return json({ error: "Не найдено" }, 404);
      }
      if (url.pathname === "/api/v2/nutrition/ai-chat" && request.method === "POST") {
        const body = object(await readJson());
        const chatSvc = new NutritionChatService(env, activeAccount.id);
        const history = Array.isArray(body.history)
          ? (body.history as Array<{ role?: string; text?: string }>)
              .filter((h) => (h.role === "user" || h.role === "assistant") && typeof h.text === "string")
              .map((h) => ({ role: h.role as "user" | "assistant", text: String(h.text) }))
          : undefined;
        const out = await chatSvc.chat({
          message: str(body.message, 900, 1),
          history,
          date: typeof body.date === "string" ? body.date : undefined,
        });
        if (out.executedActions.length > 0) {
          notifyUserSync(env, executionCtx, activeAccount.id, Date.now(), "nutrition");
        }
        return json(out);
      }
      if (url.pathname === "/api/v2/nutrition/ui-prefs" && request.method === "PATCH") {
        const body = object(await readJson());
        const existing = await env.DB.prepare("SELECT ui_prefs_json FROM nutrition_profiles WHERE user_id = ?")
          .bind(activeAccount.id)
          .first<{ ui_prefs_json: string | null }>();
        const prev = existing?.ui_prefs_json ? (JSON.parse(existing.ui_prefs_json) as Record<string, unknown>) : {};
        const merged = { ...prev, ...body };
        await env.DB.prepare("UPDATE nutrition_profiles SET ui_prefs_json = ?, updated_at = ? WHERE user_id = ?")
          .bind(JSON.stringify(merged), Date.now(), activeAccount.id)
          .run();
        return json({ ok: true, uiPrefs: merged });
      }
      if (url.pathname === "/api/v2/nutrition/dashboard" && request.method === "GET") {
        const dateParam = url.searchParams.get("date") ?? undefined;
        return json(await miniApp.getDashboard(dateParam));
      }
      if (url.pathname === "/api/v2/nutrition/quick-log" && request.method === "POST") {
        const body = object(await readJson());
        const out = await miniApp.quickLogText({
          text: str(body.text, 600, 1),
          date: typeof body.date === "string" ? body.date : undefined,
          mealSlot: typeof body.mealSlot === "string" ? (body.mealSlot as FoodEntry["mealSlot"]) : undefined,
        });
        notifyUserSync(env, executionCtx, activeAccount.id, Date.now(), "nutrition");
        return json(out);
      }
      if (url.pathname === "/api/v2/nutrition/photo-log" && request.method === "POST") {
        const body = object(await readJson());
        return json(
          await miniApp.photoLog({
            imageBase64: str(body.imageBase64, 480_000, 10),
            mimeType: typeof body.mimeType === "string" ? body.mimeType : undefined,
            caption: typeof body.caption === "string" ? body.caption.slice(0, 300) : undefined,
            date: typeof body.date === "string" ? body.date : undefined,
            mealSlot: typeof body.mealSlot === "string" ? (body.mealSlot as FoodEntry["mealSlot"]) : undefined,
          }),
        );
      }
      if (url.pathname === "/api/v2/nutrition/day-status" && request.method === "POST") {
        const body = object(await readJson());
        return json(
          await miniApp.setDayStatus(
            str(body.date, 10, 10),
            str(body.status, 30, 1) as Parameters<NutritionMiniAppService["setDayStatus"]>[1],
          ),
        );
      }
      if (url.pathname === "/api/v2/nutrition/repeat-yesterday" && request.method === "POST") {
        const body = object(await readJson());
        return json(
          await miniApp.repeatYesterday(
            str(body.date, 10, 10),
            typeof body.mealSlot === "string" ? (body.mealSlot as FoodEntry["mealSlot"]) : undefined,
          ),
        );
      }
      if (url.pathname === "/api/v2/nutrition/weight" && request.method === "POST") {
        const body = object(await readJson());
        return json(
          await miniApp.logWeight({
            weightKg: num(body.weightKg, 30, 300),
            date: typeof body.date === "string" ? body.date : undefined,
            note: typeof body.note === "string" ? body.note : undefined,
          }),
        );
      }
      if (url.pathname === "/api/v2/nutrition/profile" && request.method === "PUT") {
        const body = object(await readJson());
        const out = await miniApp.updateProfile(body);
        notifyUserSync(env, executionCtx, activeAccount.id, Date.now(), "nutrition");
        return json(out);
      }
      if (url.pathname === "/api/v2/nutrition/sync/pull" && request.method === "GET") {
        const afterSeq = Math.max(0, Number(url.searchParams.get("after_seq") ?? "0") || 0);
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? "200") || 200));
        return json(await syncV2.pull(afterSeq, limit));
      }
      if (url.pathname === "/api/v2/nutrition/sync/push" && request.method === "POST") {
        const body = object(await readJson());
        const out = await syncV2.push({
          entries: Array.isArray(body.entries) ? (body.entries as FoodEntry[]) : undefined,
          userFoods: Array.isArray(body.userFoods) ? (body.userFoods as UserFoodRecord[]) : undefined,
          userRecipes: Array.isArray(body.userRecipes) ? (body.userRecipes as UserRecipeRecord[]) : undefined,
        });
        notifyUserSync(env, executionCtx, activeAccount.id, Date.now(), "nutrition");
        return json(out);
      }
      if (url.pathname === "/api/v2/nutrition/entries" && request.method === "GET") {
        const date = str(url.searchParams.get("date") ?? "", 10, 10);
        return json({ entries: await syncV2.listDayEntries(date), dailyLog: await syncV2.getDailyAggregate(date) });
      }
      if (url.pathname === "/api/v2/nutrition/entries" && request.method === "POST") {
        const body = object(await readJson());
        const entries = Array.isArray(body.entries) ? (body.entries as FoodEntry[]) : [];
        return json(await syncV2.insertEntries(entries));
      }
      if (url.pathname.startsWith("/api/v2/nutrition/entries/") && request.method === "PATCH") {
        const entryId = str(decodeURIComponent(url.pathname.slice("/api/v2/nutrition/entries/".length)), 100, 1);
        const body = object(await readJson());
        if (body.action === "toggle_state" || body.toggleState === true) {
          return json(await syncV2.toggleEntryRawCooked(entryId));
        }
        const grams = num(body.grams, 1, 3000);
        return json(await syncV2.scaleEntryGrams(entryId, grams));
      }
      if (url.pathname.startsWith("/api/v2/nutrition/entries/") && request.method === "DELETE") {
        const entryId = str(decodeURIComponent(url.pathname.slice("/api/v2/nutrition/entries/".length)), 100, 1);
        return json({ dailyLogs: await syncV2.softDeleteEntries([entryId]) });
      }
      if (url.pathname === "/api/v2/nutrition/merge-resolve" && request.method === "POST") {
        const body = object(await readJson());
        const logDate = str(body.logDate, 10, 10);
        const resolution = body.resolution === "add_items" ? "add_items" : "keep_manual";
        return json({ dailyLog: await syncV2.resolveMergeAmbiguity(logDate, resolution) });
      }
      if (url.pathname === "/api/v2/nutrition/foods/search" && request.method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        const ean = url.searchParams.get("ean") ?? "";
        if (ean) return json(await catalog.lookupBarcode(ean, syncV2));
        return json({ matches: await catalog.searchLocal(q, syncV2, 10) });
      }
      if (url.pathname === "/api/v2/nutrition/foods" && request.method === "PUT") {
        const body = object(await readJson());
        return json({ food: await syncV2.upsertUserFood(body as unknown as UserFoodRecord) });
      }
      if (url.pathname === "/api/v2/nutrition/recipes" && request.method === "PUT") {
        const body = object(await readJson());
        return json({ recipe: await syncV2.upsertUserRecipe(body as unknown as UserRecipeRecord) });
      }
      return json({ error: "Не найдено" }, 404);
    }
    if (url.pathname === "/api/preferences") {
      const prefs = new PreferencesRepository(env.DB, activeAccount.id);
      if (request.method === "GET") return json(await prefs.read());
      if (request.method === "PUT") return json(await prefs.save(await readJson()));
      return json({ error: "Не найдено" }, 404);
    }
    if (url.pathname === "/api/friends/live" || url.pathname.startsWith("/api/friends/live/")) {
      const live = new LiveRoomService(env.DB, activeAccount.id);
      switch (`${request.method} ${url.pathname}`) {
        case "GET /api/friends/live":
          return json({ room: await live.current() });
        case "POST /api/friends/live":
          return json({ room: await live.create() });
        case "POST /api/friends/live/join":
          return json({ room: await live.join(await readJson()) });
        case "PUT /api/friends/live/state":
          return json({ room: await live.push(await readJson()) });
        case "DELETE /api/friends/live":
          await live.leave();
          return json({ room: null });
      }
      return json({ error: "Не найдено" }, 404);
    }
    if (url.pathname === "/api/friends" || url.pathname.startsWith("/api/friends/")) {
      const friends = new FriendsRepository(env.DB, activeAccount);
      const path = url.pathname;
      if (path === "/api/friends/privacy") {
        if (request.method === "GET") return json(await friends.privacy());
        if (request.method === "PUT") return json(await friends.privacy(object(await readJson())));
      }
      if (path === "/api/friends" && request.method === "GET" && url.searchParams.has("presence")) return json(await friends.live());
      const meetups=new MeetupRepository(env.DB,activeAccount);
      const sharedPrograms = new SharedProgramRepository(env.DB, activeAccount);
      if(path === "/api/friends" && request.method === "GET") return json({...await friends.read(),meetups:await meetups.read(),sharedPrograms:await sharedPrograms.read()});
      if(path === "/api/friends/programs" && request.method === "POST") return json(await sharedPrograms.create(object(await readJson())));
      if(path.startsWith("/api/friends/programs/")) {
        const rest = path.slice("/api/friends/programs/".length);
        if (rest.endsWith("/adopt") && request.method === "POST") {
          const id = str(decodeURIComponent(rest.slice(0, -"/adopt".length)), 80, 1);
          await sharedPrograms.adopt(id);
          return json({ ok: true });
        }
        if (request.method === "DELETE") {
          await sharedPrograms.remove(str(decodeURIComponent(rest), 80, 1));
          return json({ ok: true });
        }
        return json({ error: "Не найдено" }, 404);
      }
      if(path === "/api/friends/meetups" && request.method === "POST") return json(await meetups.create(await readJson()));
      if(path.startsWith("/api/friends/meetups/") && request.method === "PUT") { await meetups.act(str(decodeURIComponent(path.slice("/api/friends/meetups/".length)),80,1),await readJson());return json({ok:true}); }
      if(path === "/api/friends/goal" && request.method === "PUT") {await friends.goal(object(await readJson()).target);return json({ok:true});}
      if (path === "/api/friends/requests" && request.method === "POST") {
        const input = object(await readJson());
        await friends.request(input.code, input.profileId);
        return json({ ok: true });
      }
      if (path === "/api/friends/status" && request.method === "PUT") {
        await friends.status(object(await readJson()));
        return json({ ok: true });
      }
      const athleteWorkoutsMatch = path.match(/^\/api\/friends\/athletes\/([^/]+)\/workouts$/);
      if (athleteWorkoutsMatch && request.method === "GET") {
        const athleteId = str(decodeURIComponent(athleteWorkoutsMatch[1]), 80, 1);
        return json(url.searchParams.has("profile") ? await friends.linkedProfile(athleteId) : await friends.athleteWorkouts(athleteId));
      }
      const workoutDetailMatch = path.match(/^\/api\/friends\/workouts\/([^/]+)$/);
      if (workoutDetailMatch && request.method === "GET") {
        const workoutId = str(decodeURIComponent(workoutDetailMatch[1]), 80, 1);
        return json(await friends.workoutBreakdown(workoutId));
      }
      const match = path.match(/^\/api\/friends\/(connections|kudos)\/([^/]+)$/);
      if (match) {
        const id = str(decodeURIComponent(match[2]), 80, 1);
        if (match[1] === "connections" && request.method === "PUT") await friends.accept(id);
        else if (match[1] === "connections" && request.method === "DELETE") await friends.remove(id);
        else if (match[1] === "kudos" && request.method === "PUT") await friends.kudos(id, object(await readJson()).given);
        else return json({ error: "Не найдено" }, 404);
        return json({ ok: true });
      }
      return json({ error: "Не найдено" }, 404);
    }
    const machines = new MachineRepository(env.DB, userId);
    const product = new ProductRepository(env.DB, userId);
    const definitions = async (ids: string[]) => {
      const wger = await new ExerciseRepository(env.DB).findByIds(ids);
      const custom = await product.definitions(ids);
      return new Map([...wger, ...custom]);
    };
    if (request.method === "PUT" && url.pathname === "/api/machines") {
      const result = await machines.save(validMachine(await readJson()));
      return result.saved ? json({ machine: result.saved }) : json({ error: "Тренажёр изменён на другом устройстве", currentMachine: result.current }, 409);
    }
    if (request.method === "DELETE" && url.pathname.startsWith("/api/machines/")) {
      const v = object(await readJson());
      const archived = await machines.archive(str(decodeURIComponent(url.pathname.slice("/api/machines/".length)),80,1), validRevision(v.revision));
      return archived ? json({ ok: true }) : json({ error: "Тренажёр изменён на другом устройстве" }, 409);
    }
    if (request.method === "GET" && url.pathname === "/api/product")
      return json(await product.read());
    if (
      request.method === "POST" &&
      url.pathname === "/api/exercises/resolve"
    ) {
      const input = object(await readJson());
      if (!Array.isArray(input.names) || input.names.length > 80)
        throw new InputError("Не больше 80 названий за запрос");
      return json({
        matches: new ExerciseRepository(env.DB).resolve(
          input.names.map((v: unknown) => str(v, 120, 1)),
        ),
      });
    }
    if (request.method === "POST" && url.pathname === "/api/import")
      return json(
        await new HistoryImportService(env.DB, userId).import(
          await readJson(),
        ),
      );
    if (request.method === "POST" && url.pathname === "/api/import/undo")
      return json(await new ImportReceiptService(env.DB, userId).undo(await readJson()));
    if (request.method === "GET" && url.pathname === "/api/import/runs")
      return json(await new ImportReceiptService(env.DB, userId).runs());
    if (request.method === "POST" && url.pathname === "/api/import/metadata")
      return json(
        await new BackupImportService(env.DB, userId).import(
          await readJson(),
        ),
      );
    if (request.method === "PUT" && url.pathname === "/api/custom-exercises") {
      const exercise = await new PersonalExerciseFactory().create(
        await readJson(),
      );
      return json({ exercise: await product.saveExercise(exercise) });
    }
    if (
      request.method === "DELETE" &&
      url.pathname.startsWith("/api/custom-exercises/")
    ) {
      const id = str(
        decodeURIComponent(url.pathname.slice("/api/custom-exercises/".length)),
        80,
        1,
      );
      await product.removeExercise(id);
      return json({ deleted: id });
    }
    if (request.method === "PUT" && url.pathname === "/api/favorites") {
      const v = object(await readJson());
      const id = str(v.exerciseId, 80, 1);
      if (typeof v.favorite !== "boolean")
        throw new InputError("Проверь отметку избранного");
      if (v.favorite && !exerciseById(id) && !(await definitions([id])).has(id))
        throw new InputError("Упражнение недоступно");
      await product.favorite(id, v.favorite);
      return json({ exerciseId: id, favorite: v.favorite });
    }
    if (request.method === "PUT" && url.pathname === "/api/routines") {
      const input = object(await readJson());
      const ids = Array.isArray(input.exercises)
        ? input.exercises.flatMap((e: unknown) =>
            e && typeof e === "object" && typeof (e as { exerciseId?: unknown }).exerciseId === "string"
              ? [(e as { exerciseId: string }).exerciseId]
              : [],
          )
        : [];
      const result = await product.saveRoutine(
        validRoutine(input, await definitions(ids), await machines.definitions()),
      );
      return result.saved
        ? json({ routine: result.saved })
        : json(
            {
              error:
                "Программа изменилась на другом устройстве. Форма сохранена; загрузите актуальную версию или сохраните копию.",
              currentRoutine: result.current,
            },
            409,
          );
    }
    if (
      request.method === "DELETE" &&
      url.pathname.startsWith("/api/routines/")
    ) {
      const id = str(
          decodeURIComponent(url.pathname.slice("/api/routines/".length)),
          80,
          1,
        ),
        body = object(await readJson());
      if (body.revision === undefined)
        throw new InputError("Для удаления нужна версия программы");
      const current = await product.removeRoutine(
        id,
        validRevision(body.revision),
      );
      return current
        ? json(
            {
              error:
                "Программа изменилась. Проверьте актуальную версию перед удалением.",
              currentRoutine: current,
            },
            409,
          )
        : json({ deleted: id });
    }
    if (request.method === "GET" && url.pathname === "/api/sync/recovery")
      return json(await new SyncService(env.DB, userId).recovery());
    if (request.method === "GET" && url.pathname === "/api/sync/changes")
      return json(
        await new SyncService(env.DB, userId).changes(
          num(Number(url.searchParams.get("since") ?? 0), 0, Number.MAX_SAFE_INTEGER, true),
          200, url.searchParams.get("capabilities") === "machines-v1",
        ),
      );
    if (request.method === "POST" && url.pathname === "/api/sync/apply")
      return json(await new SyncService(env.DB, userId).apply(await readJson()));
    if (request.method === "GET" && url.pathname === "/api/exercises")
      return json(
        await new ExerciseRepository(env.DB).search(
          url.searchParams,
          url.searchParams.get("q")
            ? new Set(
                (
                  await env.DB.prepare(
                    "SELECT DISTINCT json_extract(e.value,'$.exerciseId') AS id FROM (SELECT payload FROM workouts WHERE owner_id=? ORDER BY date DESC LIMIT 300) w, json_each(w.payload,'$.exercises') e",
                  )
                    .bind(userId)
                    .all<{ id: string | null }>()
                ).results.flatMap((r) => (r.id ? [r.id] : [])),
              )
            : undefined,
        ),
      );
    if (request.method === "GET" && url.pathname === "/api/data") {
      // One D1 call returns a consistent journal/settings snapshot and avoids
      // issuing concurrent reads against the same database connection.
      const results = await env.DB.batch([
        env.DB.prepare(
          "SELECT payload, revision, updated_at FROM workouts WHERE owner_id = ? ORDER BY date DESC, updated_at DESC, id DESC",
        ).bind(userId),
        env.DB.prepare(
          "SELECT payload, revision FROM settings WHERE owner_id = ?",
        ).bind(userId),
      ]);
      const rows = results[0].results as WorkoutRow[];
      const setting = results[1].results[0] as
        { payload: string; revision: number } | undefined;
      return json({
        workouts: rows.map(fromRow),
        settings: setting
          ? { ...JSON.parse(setting.payload), revision: setting.revision }
          : { ...DEFAULT_SETTINGS, timeZone: activeAccount.timeZone, revision: 0 },
      });
    }
    if (request.method === "PUT" && url.pathname === "/api/settings") {
      const value = validSettings(await readJson());
      const { revision = 0, ...content } = value;
      const payload = JSON.stringify(content);
      const saved = await env.DB.prepare(
        "INSERT INTO settings (owner_id, payload, revision) VALUES (?, ?, 1) ON CONFLICT(owner_id) DO UPDATE SET payload = excluded.payload, revision = settings.revision + 1 WHERE settings.revision = ? RETURNING payload, revision",
      )
        .bind(userId, payload, revision)
        .first<{ payload: string; revision: number }>();
      if (saved)
        return json({
          settings: { ...JSON.parse(saved.payload), revision: saved.revision },
        });
      const current = await env.DB.prepare(
        "SELECT payload, revision FROM settings WHERE owner_id = ?",
      )
        .bind(userId)
        .first<{ payload: string; revision: number }>();
      if (current?.payload === payload)
        return json({
          settings: {
            ...JSON.parse(current.payload),
            revision: current.revision,
          },
        });
      return json(
        {
          error:
            "Ориентиры изменились на другом устройстве. Загрузите актуальные настройки перед повторным изменением.",
          settings: current
            ? { ...JSON.parse(current.payload), revision: current.revision }
            : null,
        },
        409,
      );
    }
    if (request.method === "PUT" && url.pathname === "/api/workouts") {
      const profile = await env.DB.prepare(
        "SELECT payload FROM settings WHERE owner_id = ?",
      )
        .bind(userId)
        .first<{ payload: string }>();
      const input = await readJson();
      const rawExercises =
        input && typeof input === "object"
          ? (input as { exercises?: unknown }).exercises
          : undefined;
      const externalIds = Array.isArray(rawExercises)
        ? rawExercises.map((e) =>
            e &&
            typeof e === "object" &&
            typeof (e as { exerciseId?: unknown }).exerciseId === "string"
              ? (e as { exerciseId: string }).exerciseId
              : "",
          )
        : [];
      const importedExercises = await definitions(externalIds);
      const w = validWorkout(input, {
        timeZone: profile ? JSON.parse(profile.payload).timeZone : activeAccount.timeZone,
        importedExercises,
        machines: await machines.definitions(),
      });
      const { revision = 0, updatedAt: _updatedAt, ...content } = w;
      const payload = JSON.stringify(content);
      const stamp = new Date().toISOString();
      // Revision comparison and write occur atomically in SQLite. An edit cannot recreate a deleted row.
      const saved =
        revision === 0
          ? await env.DB.prepare(
              "INSERT INTO workouts (id, owner_id, date, payload, updated_at, revision) VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT(id) DO UPDATE SET date = excluded.date, payload = excluded.payload, updated_at = excluded.updated_at, revision = workouts.revision + 1 WHERE workouts.owner_id = excluded.owner_id AND workouts.revision = 0 RETURNING payload, revision, updated_at",
            )
              .bind(w.id, userId, w.date, payload, stamp)
              .first<WorkoutRow>()
          : await env.DB.prepare(
              "UPDATE workouts SET date = ?, payload = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND owner_id = ? AND revision = ? RETURNING payload, revision, updated_at",
            )
              .bind(w.date, payload, stamp, w.id, userId, revision)
              .first<WorkoutRow>();
      if (saved) return json({ workout: fromRow(saved) });
      const current = await env.DB.prepare(
        "SELECT owner_id, payload, revision, updated_at FROM workouts WHERE id = ?",
      )
        .bind(w.id)
        .first<WorkoutRow & { owner_id: string }>();
      if (current && current.owner_id !== userId)
        return json({ error: "Тренировка недоступна" }, 403);
      // Retry after a committed write with a lost response is idempotent.
      if (current?.payload === payload)
        return json({ workout: fromRow(current) });
      return json(
        {
          error: current
            ? "Тренировка изменена на другом устройстве. Твой черновик сохранён в форме; выбери, как продолжить."
            : "Эта тренировка была удалена. Можно сохранить черновик отдельной копией.",
          current: current ? fromRow(current) : null,
        },
        409,
      );
    }
    if (
      request.method === "DELETE" &&
      url.pathname.startsWith("/api/workouts/")
    ) {
      const id = decodeURIComponent(
        url.pathname.slice("/api/workouts/".length),
      );
      if (!id || id.length > 80) throw new InputError("Некорректный ID");
      const body = (await readJson()) as { revision?: unknown };
      if (!body || typeof body !== "object" || body.revision === undefined)
        throw new InputError("Для удаления нужна версия записи");
      const revision = validRevision(body.revision);
      await env.DB.prepare(
        "DELETE FROM workouts WHERE id = ? AND owner_id = ? AND revision = ?",
      )
        .bind(id, userId, revision)
        .run();
      const current = await env.DB.prepare(
        "SELECT payload, revision, updated_at FROM workouts WHERE id = ? AND owner_id = ?",
      )
        .bind(id, userId)
        .first<WorkoutRow>();
      if (current)
        return json(
          {
            error:
              "Тренировка изменена на другом устройстве. Проверь актуальную версию перед удалением.",
            current: fromRow(current),
          },
          409,
        );
      return json({ deleted: id });
    }
    return json({ error: "Не найдено" }, 404);
}
async function readBody(request: Request, preReadBody?: string) {
  const body = preReadBody ?? (await readTextLimited(request, MAX_BODY_BYTES));
  if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES)
    throw new BodyTooLargeError("Слишком большой запрос");
  return parseRequestJson(body);
}

async function issueWebSession(
  db: D1Database,
  accountId: string,
  request: Request,
  url: URL,
): Promise<{ sessionToken: string; cookies: string[] }> {
  const hex = (bytes: ArrayBuffer | Uint8Array) =>
    [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const sha256Hex = async (val: string) =>
    hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(val)));

  const sessionToken = hex(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(sessionToken);
  const sid = (await sha256Hex(`sid:${tokenHash}`)).slice(0, 16);
  const now = Date.now();
  const ttlMs = 30 * 86_400_000;
  const maxAge = Math.floor(ttlMs / 1000);
  const ua = (request.headers.get("User-Agent") ?? "TelegramAuth").slice(0, 200);
  await db
    .prepare(
      "INSERT INTO sessions (token_hash, id, account_id, user_agent, last_seen_at, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(tokenHash, sid, accountId, ua, now, now + ttlMs, now)
    .run();

  const cookies =
    url.protocol === "https:"
      ? [
          `__Host-tyaga_session=${sessionToken}; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=${maxAge}`,
          `__Host-tyaga_embedded=${sessionToken}; Path=/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=${maxAge}`,
        ]
      : [`tyaga_session=${sessionToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`];
  return { sessionToken, cookies };
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/") || url.pathname === "/webhooks/telegram") {
      return handleApi(request, env, undefined, ctx);
    }
    const response = await env.ASSETS.fetch(request);
    if (
      url.pathname === "/tyaga.apk" &&
      (response.headers.get("Content-Type") ?? "").includes("text/html")
    ) {
      return new Response("Android APK не опубликован", {
        status: 404,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    const isTgMiniApp = url.pathname === "/tg-miniapp" || url.searchParams.get("tg_miniapp") === "1";
    const headers = new Headers(response.headers);
    headers.set("X-Content-Type-Options", "nosniff");
    if (!isTgMiniApp) {
      headers.set("X-Frame-Options", "DENY");
    }
    headers.set("Referrer-Policy", "same-origin");
    headers.set("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    headers.set("Cross-Origin-Resource-Policy", "same-origin");
    const scriptSrc = isTgMiniApp
      ? "script-src 'self' https://telegram.org"
      : "script-src 'self'";
    const frameAncestors = isTgMiniApp
      ? "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org"
      : "frame-ancestors 'none'";
    headers.set(
      "Content-Security-Policy",
      // React style attributes use CSSOM and do not require 'unsafe-inline'. img-src keeps blob: for ShareStoryCardModal canvas export.
      `default-src 'self'; ${scriptSrc}; style-src 'self'; img-src 'self' data: blob:; media-src 'self'; connect-src 'self' wss:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; ${frameAncestors}`,
    );
    headers.set(
      "Permissions-Policy",
      "camera=(self), geolocation=(), microphone=()",
    );
    return new Response(response.body, { status: response.status, headers });
  },
  async queue(batch: MessageBatch<TelegramUpdate>, env: Env): Promise<void> {
    for (const msg of batch.messages) {
      try {
        await processTelegramUpdate(msg.body, env);
        msg.ack();
      } catch {
        msg.retry();
      }
    }
  },
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await runTelegramNutritionCron(env);
  },
};
