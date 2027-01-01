// Bidirectional Telegram <-> Tyaga Auth, Safe Linking, Atomic Merge & Backup Credentials.
// Implements Spec §2.1 Paths A–D:
//   - Path A (Web -> TG): 128-bit deep_token + QR + rejection-sampled 6-digit code (TTL 5m, HMAC-SHA256)
//   - Path B (TG -> Web): One-Tap Handoff (90s, #t=), 6-digit login code bound to pendingSessionKey, OIDC stubs
//   - Path C (Merge): Preview + snapshot_hash 409 guard + atomic D1.batch() with merge_archive (30d)
//   - Path D (Security): RFC 8628 confirmation context, unlink guard on shadow accounts, security_audit_log

import type { Env } from "./env";
import { TelegramLinkService } from "./TelegramLinkService";
import { checkUserRateLimit, notifyUserSync, revokeUserSyncSockets } from "./UserSyncNotifier";
import { InputError } from "./validation";

const LINK_TTL_MS = 5 * 60_000;
const HANDOFF_TTL_MS = 90_000;
const ARCHIVE_RETENTION_MS = 30 * 86_400_000;
const enc = new TextEncoder();

function hex(bytes: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64UrlNoPad(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function sha256Hex(value: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(value)));
}

async function hmacSha256Hex(pepper: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(value)));
}

/** CSPRNG 6-digit code with rejection sampling (zero modulo bias on 000000..999999). */
export function generateSixDigitCode(): string {
  const limit = Math.floor(0xffffffff / 1_000_000) * 1_000_000;
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) {
      return String(buf[0] % 1_000_000).padStart(6, "0");
    }
  }
}

export function maskEmail(email: string): string {
  if (!email || email.endsWith("@local.invalid")) return "Telegram-аккаунт";
  const [local, domain] = email.split("@");
  if (!domain) return "***";
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}***@${domain}`;
}

export interface RequestMeta {
  deviceLabel: string;
  cityHint: string;
  ipMask: string;
}

export function extractRequestMeta(request: Request): RequestMeta {
  const ua = request.headers.get("User-Agent") ?? "";
  const browser = /Edg\//i.test(ua)
    ? "Edge"
    : /YaBrowser/i.test(ua)
      ? "Яндекс Браузер"
      : /Firefox\//i.test(ua)
        ? "Firefox"
        : /Chrome\/|CriOS\//i.test(ua)
          ? "Chrome"
          : /Safari\//i.test(ua)
            ? "Safari"
            : "Браузер";
  const os = /iPhone/i.test(ua)
    ? "iPhone"
    : /iPad/i.test(ua)
      ? "iPad"
      : /Android/i.test(ua)
        ? "Android"
        : /Mac OS X|Macintosh/i.test(ua)
          ? "macOS"
          : /Windows/i.test(ua)
            ? "Windows"
            : /Linux/i.test(ua)
              ? "Linux"
              : "";
  const cf = (request as Request & { cf?: { city?: string } }).cf;
  const cityHint = cf?.city ? `~${cf.city}` : "не определён";
  const rawIp = request.headers.get("CF-Connecting-IP") ?? "";
  const ipMask = rawIp.includes(".")
    ? rawIp.split(".").slice(0, 3).join(".") + ".x"
    : rawIp.includes(":")
      ? rawIp.split(":").slice(0, 3).join(":") + "::*"
      : "";
  return {
    deviceLabel: os ? `${browser} · ${os}` : browser,
    cityHint,
    ipMask,
  };
}

export interface AuthLinkTokenRow {
  id: string;
  purpose: "link_web_to_tg" | "login_tg_to_web" | "miniapp_handoff";
  token_hash: string;
  short_code_hash: string | null;
  user_id: string | null;
  pending_session_key: string | null;
  confirmed_tg_user_id: number | null;
  confirmed_user_id: string | null;
  device_label: string | null;
  city_hint: string | null;
  ip_mask: string | null;
  attempts: number;
  status: "pending" | "awaiting_confirm" | "confirmed" | "consumed" | "rejected" | "expired";
  created_at_ms: number;
  expires_at_ms: number;
  consumed_at_ms: number | null;
}

export interface MergePreview {
  sourceUserId: string;
  targetUserId: string;
  snapshotHash: string;
  mergePlanToken: string;
  web: {
    workoutsCount: number;
    foodDaysCount: number;
    foodEntriesCount: number;
    weighInsCount: number;
    recipesCount: number;
    emailMasked: string;
  };
  telegram: {
    foodDaysCount: number;
    foodEntriesCount: number;
    weighInsCount: number;
    recipesCount: number;
  };
  overlappingDates: string[];
  hasConflict: boolean;
}

export class TelegramAuthService {
  private readonly pepper: string;
  private readonly links: TelegramLinkService;

  constructor(private readonly env: Env) {
    this.pepper = env.AUTH_PEPPER || env.TG_WEBHOOK_SECRET || "tyaga-auth-pepper-local";
    this.links = new TelegramLinkService(env.DB);
  }

  private async logAudit(
    eventType: string,
    userId: string | null,
    telegramUserId: number | null,
    meta: Record<string, unknown>,
  ): Promise<void> {
    await this.env.DB.prepare(
      "INSERT INTO security_audit_log (id, user_id, telegram_user_id, event_type, meta_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(crypto.randomUUID(), userId, telegramUserId, eventType, JSON.stringify(meta), Date.now())
      .run()
      .catch(() => {});
  }

  /** Path A: creates deep link + QR target + 6-digit code (TTL 5 min). */
  async createWebToTgLink(
    userId: string,
    botUsername: string,
    meta: RequestMeta,
  ): Promise<{ deepLink: string; shortCode: string; token: string; expiresAtMs: number }> {
    const rawToken = base64UrlNoPad(crypto.getRandomValues(new Uint8Array(16))); // 128-bit = 22 chars
    const shortCode = generateSixDigitCode();
    const tokenHash = await sha256Hex(rawToken);
    const shortCodeHash = await hmacSha256Hex(this.pepper, shortCode);
    const now = Date.now();
    const expiresAtMs = now + LINK_TTL_MS;

    await this.env.DB.batch([
      this.env.DB.prepare(
        "UPDATE auth_link_tokens SET status = 'expired' WHERE user_id = ? AND purpose = 'link_web_to_tg' AND status IN ('pending','awaiting_confirm')",
      ).bind(userId),
      this.env.DB.prepare(
        `INSERT INTO auth_link_tokens (
          id, purpose, token_hash, short_code_hash, user_id, device_label, city_hint, ip_mask,
          attempts, status, created_at_ms, expires_at_ms
        ) VALUES (?, 'link_web_to_tg', ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        tokenHash,
        shortCodeHash,
        userId,
        meta.deviceLabel,
        meta.cityHint,
        meta.ipMask,
        now,
        expiresAtMs,
      ),
    ]);

    return {
      token: rawToken,
      shortCode,
      deepLink: `https://t.me/${botUsername}?start=lnk_${rawToken}`,
      expiresAtMs,
    };
  }

  /** Path B1: Mini App One-Tap Handoff (90s single-use, delivered strictly via URL fragment #t=). */
  async createMiniAppHandoff(userId: string, origin: string): Promise<{ handoffUrl: string; expiresAtMs: number }> {
    const rawToken = base64UrlNoPad(crypto.getRandomValues(new Uint8Array(24)));
    const tokenHash = await sha256Hex(rawToken);
    const now = Date.now();
    const expiresAtMs = now + HANDOFF_TTL_MS;

    await this.env.DB.prepare(
      `INSERT INTO auth_link_tokens (
        id, purpose, token_hash, user_id, attempts, status, created_at_ms, expires_at_ms
      ) VALUES (?, 'miniapp_handoff', ?, ?, 0, 'pending', ?, ?)`,
    )
      .bind(crypto.randomUUID(), tokenHash, userId, now, expiresAtMs)
      .run();

    return {
      handoffUrl: `${origin.replace(/\/+$/, "")}/#t=${rawToken}`,
      expiresAtMs,
    };
  }

  /** Path B1 consume: atomically burns the 90s handoff token and returns userId. */
  async exchangeHandoffToken(rawToken: string): Promise<string | null> {
    if (!rawToken || rawToken.length < 16 || rawToken.length > 128) return null;
    const tokenHash = await sha256Hex(rawToken);
    const now = Date.now();
    const row = await this.env.DB.prepare(
      `UPDATE auth_link_tokens
       SET status = 'consumed', consumed_at_ms = ?
       WHERE token_hash = ? AND purpose = 'miniapp_handoff' AND status = 'pending' AND expires_at_ms > ?
       RETURNING user_id`,
    )
      .bind(now, tokenHash, now)
      .first<{ user_id: string | null }>();
    if (!row?.user_id) return null;
    await this.logAudit("miniapp_handoff_login", row.user_id, null, {});
    return row.user_id;
  }

  /** Path B2: Web login via 6-digit code / QR confirmed in Telegram bot (anti session-fixation). */
  async startWebCodeLogin(
    botUsername: string,
    meta: RequestMeta,
  ): Promise<{ shortCode: string; deepLink: string; pendingSessionKey: string; expiresAtMs: number }> {
    const rawToken = base64UrlNoPad(crypto.getRandomValues(new Uint8Array(16)));
    const pendingSessionKey = base64UrlNoPad(crypto.getRandomValues(new Uint8Array(24)));
    const shortCode = generateSixDigitCode();
    const tokenHash = await sha256Hex(rawToken);
    const shortCodeHash = await hmacSha256Hex(this.pepper, shortCode);
    const now = Date.now();
    const expiresAtMs = now + LINK_TTL_MS;

    await this.env.DB.prepare(
      `INSERT INTO auth_link_tokens (
        id, purpose, token_hash, short_code_hash, pending_session_key, device_label, city_hint, ip_mask,
        attempts, status, created_at_ms, expires_at_ms
      ) VALUES (?, 'login_tg_to_web', ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        tokenHash,
        shortCodeHash,
        pendingSessionKey,
        meta.deviceLabel,
        meta.cityHint,
        meta.ipMask,
        now,
        expiresAtMs,
      )
      .run();

    return {
      shortCode,
      deepLink: `https://t.me/${botUsername}?start=log_${rawToken}`,
      pendingSessionKey,
      expiresAtMs,
    };
  }

  /** Browser polls its own HttpOnly pendingSessionKey until user taps Confirm in Telegram. */
  async pollWebCodeLogin(pendingSessionKey: string): Promise<{
    status: "pending" | "awaiting_confirm" | "confirmed" | "rejected" | "expired";
    userId?: string;
  }> {
    if (!pendingSessionKey) return { status: "expired" };
    const now = Date.now();
    const row = await this.env.DB.prepare(
      "SELECT id, status, confirmed_user_id, expires_at_ms FROM auth_link_tokens WHERE pending_session_key = ? AND purpose = 'login_tg_to_web'",
    )
      .bind(pendingSessionKey)
      .first<Pick<AuthLinkTokenRow, "id" | "status" | "confirmed_user_id" | "expires_at_ms">>();

    if (!row || row.expires_at_ms <= now) return { status: "expired" };
    if (row.status === "rejected") return { status: "rejected" };
    if (row.status === "confirmed" && row.confirmed_user_id) {
      const burned = await this.env.DB.prepare(
        "UPDATE auth_link_tokens SET status = 'consumed', consumed_at_ms = ? WHERE id = ? AND status = 'confirmed' RETURNING confirmed_user_id",
      )
        .bind(now, row.id)
        .first<{ confirmed_user_id: string | null }>();
      if (burned?.confirmed_user_id) {
        await this.logAudit("tg_code_login_success", burned.confirmed_user_id, null, {});
        return { status: "confirmed", userId: burned.confirmed_user_id };
      }
      return { status: "expired" };
    }
    return { status: row.status === "awaiting_confirm" ? "awaiting_confirm" : "pending" };
  }

  /** Bot lookup for either deep token (lnk_/log_) or 6-digit code with rate limiting. */
  async lookupForBotConfirmation(
    input: { kind: "deep_link" | "short_code"; value: string },
    telegramUserId: number,
  ): Promise<
    | {
        ok: true;
        tokenId: string;
        purpose: "link_web_to_tg" | "login_tg_to_web";
        maskedEmail: string;
        deviceLabel: string;
        cityHint: string;
      }
    | { ok: false; reason: "rate_limited" | "invalid_or_expired" }
  > {
    if (input.kind === "short_code") {
      const rl = await checkUserRateLimit(this.env, "tg-code", `tg:${telegramUserId}`, 5, 900_000);
      if (!rl.allowed) return { ok: false, reason: "rate_limited" };
    }

    const now = Date.now();
    const digest =
      input.kind === "deep_link"
        ? await sha256Hex(input.value)
        : await hmacSha256Hex(this.pepper, input.value);
    const col = input.kind === "deep_link" ? "token_hash" : "short_code_hash";

    const row = await this.env.DB.prepare(
      `SELECT * FROM auth_link_tokens WHERE ${col} = ? AND status IN ('pending', 'awaiting_confirm') AND expires_at_ms > ?`,
    )
      .bind(digest, now)
      .first<AuthLinkTokenRow>();

    if (!row || (row.purpose !== "link_web_to_tg" && row.purpose !== "login_tg_to_web")) {
      return { ok: false, reason: "invalid_or_expired" };
    }

    await this.env.DB.prepare(
      "UPDATE auth_link_tokens SET status = 'awaiting_confirm', confirmed_tg_user_id = ? WHERE id = ?",
    )
      .bind(telegramUserId, row.id)
      .run();

    let maskedEmail = "Telegram-аккаунт";
    if (row.user_id) {
      const acc = await this.env.DB.prepare("SELECT email FROM accounts WHERE id = ?")
        .bind(row.user_id)
        .first<{ email: string }>();
      if (acc) maskedEmail = maskEmail(acc.email);
    }

    return {
      ok: true,
      tokenId: row.id,
      purpose: row.purpose,
      maskedEmail,
      deviceLabel: row.device_label || "Браузер",
      cityHint: row.city_hint || "не определён",
    };
  }

  /** Bot explicit user tap: Confirm or Reject (RFC 8628 phishing defense). */
  async resolveBotConfirmation(
    tokenId: string,
    telegramUserId: number,
    chatId: number,
    username: string | undefined,
    approved: boolean,
  ): Promise<
    | { ok: true; action: "rejected" }
    | { ok: true; action: "login_confirmed" }
    | { ok: true; action: "linked"; userId: string }
    | { ok: true; action: "needs_merge"; sourceUserId: string; targetUserId: string }
    | { ok: false; reason: string }
  > {
    const now = Date.now();
    const row = await this.env.DB.prepare(
      "SELECT * FROM auth_link_tokens WHERE id = ? AND status = 'awaiting_confirm' AND expires_at_ms > ?",
    )
      .bind(tokenId, now)
      .first<AuthLinkTokenRow>();

    if (!row || (row.confirmed_tg_user_id !== null && row.confirmed_tg_user_id !== telegramUserId)) {
      return { ok: false, reason: "expired_or_invalid" };
    }

    if (!approved) {
      await this.env.DB.prepare("UPDATE auth_link_tokens SET status = 'rejected' WHERE id = ?")
        .bind(row.id)
        .run();
      await this.logAudit("auth_code_rejected_by_user", row.user_id, telegramUserId, { purpose: row.purpose });
      return { ok: true, action: "rejected" };
    }

    if (row.purpose === "login_tg_to_web") {
      let link = await this.links.getActiveLinkByTelegramId(telegramUserId);
      if (!link) {
        link = await this.links.ensureShadowAccount(telegramUserId, chatId, undefined, username);
      }
      await this.env.DB.prepare(
        "UPDATE auth_link_tokens SET status = 'confirmed', confirmed_user_id = ? WHERE id = ?",
      )
        .bind(link.user_id, row.id)
        .run();
      return { ok: true, action: "login_confirmed" };
    }

    // purpose === 'link_web_to_tg'
    if (!row.user_id) return { ok: false, reason: "missing_user" };
    const mainUserId = row.user_id;
    const existingTgLink = await this.links.getActiveLinkByTelegramId(telegramUserId);

    if (existingTgLink && existingTgLink.user_id !== mainUserId) {
      if (existingTgLink.is_shadow_origin === 1) {
        const shadowHasData = await this.userHasNutritionData(existingTgLink.user_id);
        const mainHasData = await this.userHasNutritionData(mainUserId);
        if (shadowHasData && mainHasData) {
          await this.env.DB.prepare("UPDATE auth_link_tokens SET status = 'confirmed', confirmed_user_id = ? WHERE id = ?")
            .bind(existingTgLink.user_id, row.id)
            .run();
          return { ok: true, action: "needs_merge", sourceUserId: existingTgLink.user_id, targetUserId: mainUserId };
        }
        if (shadowHasData && !mainHasData) {
          await this.links.mergeShadowAccount(existingTgLink.user_id, mainUserId, now);
        }
      }
      // Explicitly confirmed re-linking from another account: previous link is revoked in the batch below.
    }

    await this.env.DB.batch([
      this.env.DB.prepare(
        "UPDATE telegram_links SET revoked_at_ms = ? WHERE (user_id = ? OR telegram_user_id = ?) AND revoked_at_ms IS NULL",
      ).bind(now, mainUserId, telegramUserId),
      this.env.DB.prepare(
        `INSERT INTO telegram_links (
          id, user_id, telegram_user_id, telegram_chat_id, telegram_username,
          is_shadow_origin, notifications_opt_in, reminder_local_hhmm, is_bot_blocked,
          linked_at_ms, revoked_at_ms
        ) VALUES (?, ?, ?, ?, ?, 0, 0, '20:30', 0, ?, NULL)`,
      ).bind(crypto.randomUUID(), mainUserId, telegramUserId, chatId, username ?? null, now),
      this.env.DB.prepare("UPDATE auth_link_tokens SET status = 'consumed', consumed_at_ms = ? WHERE id = ?")
        .bind(now, row.id),
    ]);

    await this.logAudit("telegram_linked", mainUserId, telegramUserId, {});
    return { ok: true, action: "linked", userId: mainUserId };
  }

  private async userHasNutritionData(userId: string): Promise<boolean> {
    const row = await this.env.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM nutrition_food_entries WHERE user_id = ? AND deleted_at_ms IS NULL) +
        (SELECT COUNT(*) FROM user_recipes WHERE user_id = ? AND deleted_at_ms IS NULL) +
        (SELECT COUNT(*) FROM bodyweight_documents WHERE owner_id = ? AND deleted = 0) AS total`,
    )
      .bind(userId, userId, userId)
      .first<{ total: number }>();
    return Number(row?.total ?? 0) > 0;
  }

  /** Path C: Preview merge counts, overlapping dates & deterministic snapshot hash. */
  async previewAccountMerge(sourceUserId: string, targetUserId: string): Promise<MergePreview> {
    const [targetAcc, srcAcc] = await Promise.all([
      this.env.DB.prepare("SELECT email, platform_id FROM accounts WHERE id = ?")
        .bind(targetUserId)
        .first<{ email: string; platform_id: string }>(),
      this.env.DB.prepare("SELECT platform_id FROM accounts WHERE id = ?")
        .bind(sourceUserId)
        .first<{ platform_id: string }>(),
    ]);
    const targetPlatform = targetAcc?.platform_id || targetUserId;
    const srcPlatform = srcAcc?.platform_id || sourceUserId;

    const [wCount, targetEntries, targetRecipes, targetWeights, srcEntries, srcRecipes, srcWeights, srcDates, tgtDates] =
      await Promise.all([
        this.env.DB.prepare("SELECT COUNT(*) AS c FROM workouts WHERE owner_id IN (?, ?)").bind(targetPlatform, targetUserId).first<{ c: number }>(),
        this.env.DB.prepare("SELECT COUNT(*) AS c, MAX(updated_at_ms) AS m FROM nutrition_food_entries WHERE user_id = ? AND deleted_at_ms IS NULL").bind(targetUserId).first<{ c: number; m: number | null }>(),
        this.env.DB.prepare("SELECT COUNT(*) AS c FROM user_recipes WHERE user_id = ? AND deleted_at_ms IS NULL").bind(targetUserId).first<{ c: number }>(),
        this.env.DB.prepare("SELECT COUNT(*) AS c FROM bodyweight_documents WHERE owner_id IN (?, ?) AND deleted = 0").bind(targetPlatform, targetUserId).first<{ c: number }>(),
        this.env.DB.prepare("SELECT COUNT(*) AS c, MAX(updated_at_ms) AS m FROM nutrition_food_entries WHERE user_id = ? AND deleted_at_ms IS NULL").bind(sourceUserId).first<{ c: number; m: number | null }>(),
        this.env.DB.prepare("SELECT COUNT(*) AS c FROM user_recipes WHERE user_id = ? AND deleted_at_ms IS NULL").bind(sourceUserId).first<{ c: number }>(),
        this.env.DB.prepare("SELECT COUNT(*) AS c FROM bodyweight_documents WHERE owner_id IN (?, ?) AND deleted = 0").bind(srcPlatform, sourceUserId).first<{ c: number }>(),
        this.env.DB.prepare("SELECT DISTINCT log_date FROM nutrition_food_entries WHERE user_id = ? AND deleted_at_ms IS NULL").bind(sourceUserId).all<{ log_date: string }>(),
        this.env.DB.prepare("SELECT DISTINCT log_date FROM nutrition_food_entries WHERE user_id = ? AND deleted_at_ms IS NULL").bind(targetUserId).all<{ log_date: string }>(),
      ]);

    const srcSet = new Set(srcDates.results.map((r) => r.log_date));
    const tgtSet = new Set(tgtDates.results.map((r) => r.log_date));
    const overlappingDates = [...srcSet].filter((d) => tgtSet.has(d)).sort();

    const te = targetEntries ?? { c: 0, m: null };
    const se = srcEntries ?? { c: 0, m: null };
    const snapshotRaw = `${sourceUserId}:${targetUserId}:${te.c}:${te.m ?? 0}:${se.c}:${se.m ?? 0}:${overlappingDates.length}`;
    const snapshotHash = await sha256Hex(snapshotRaw);

    return {
      sourceUserId,
      targetUserId,
      snapshotHash,
      mergePlanToken: snapshotHash.slice(0, 24),
      web: {
        workoutsCount: Number(wCount?.c ?? 0),
        foodDaysCount: tgtSet.size,
        foodEntriesCount: Number(te.c ?? 0),
        weighInsCount: Number(targetWeights?.c ?? 0),
        recipesCount: Number(targetRecipes?.c ?? 0),
        emailMasked: maskEmail(String(targetAcc?.email ?? "")),
      },
      telegram: {
        foodDaysCount: srcSet.size,
        foodEntriesCount: Number(se.c ?? 0),
        weighInsCount: Number(srcWeights?.c ?? 0),
        recipesCount: Number(srcRecipes?.c ?? 0),
      },
      overlappingDates,
      hasConflict: overlappingDates.length > 0,
    };
  }

  /** Path C: Atomic D1.batch() merge with snapshot_hash drift protection (409) & 30d archive. */
  async commitAccountMerge(
    input: {
      mergeId: string;
      sourceUserId: string;
      targetUserId: string;
      snapshotHash: string;
      keepGoalFrom: "web" | "telegram";
    },
    executionCtx?: Pick<ExecutionContext, "waitUntil">,
  ): Promise<{ ok: true; mergedEntries: number } | { ok: false; status: number; error: string }> {
    const current = await this.previewAccountMerge(input.sourceUserId, input.targetUserId);
    if (current.snapshotHash !== input.snapshotHash) {
      return {
        ok: false,
        status: 409,
        error: "Данные изменились с момента предпросмотра. Обнови сводку и подтверди слияние ещё раз.",
      };
    }

    const now = Date.now();
    const exp = now + ARCHIVE_RETENTION_MS;

    const srcLink = await this.links.getActiveLinkByUser(input.sourceUserId);
    const statements: D1PreparedStatement[] = [
      this.env.DB.prepare(
        "INSERT INTO merge_audit (merge_id, source_user_id, target_user_id, snapshot_hash, kept_goal_source, summary_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).bind(
        input.mergeId,
        input.sourceUserId,
        input.targetUserId,
        input.snapshotHash,
        input.keepGoalFrom,
        JSON.stringify(current),
        now,
      ),
      // Archive colliding manual logs overwritten by granular entries
      this.env.DB.prepare(
        `INSERT INTO merge_archive (id, merge_id, entity_type, original_user_id, original_id, payload_json, archived_at_ms, expires_at_ms)
         SELECT lower(hex(randomblob(16))), ?, 'food_entry_shadow', user_id, id,
                json_object('display_name', display_name, 'kcal', kcal, 'log_date', log_date), ?, ?
         FROM nutrition_food_entries WHERE user_id = ? AND deleted_at_ms IS NULL`,
      ).bind(input.mergeId, now, exp, input.sourceUserId),
      // Move all food entries, foods, recipes (with suffix on name collision)
      this.env.DB.prepare("UPDATE nutrition_food_entries SET user_id = ?, updated_at_ms = ? WHERE user_id = ?")
        .bind(input.targetUserId, now, input.sourceUserId),
      this.env.DB.prepare("UPDATE user_foods SET user_id = ?, updated_at_ms = ? WHERE user_id = ?")
        .bind(input.targetUserId, now, input.sourceUserId),
      this.env.DB.prepare(
        `UPDATE user_recipes
         SET name = CASE WHEN EXISTS (
               SELECT 1 FROM user_recipes r2
               WHERE r2.user_id = ? AND r2.normalized_name = user_recipes.normalized_name AND r2.deleted_at_ms IS NULL
             ) THEN name || ' (Telegram)' ELSE name END,
             user_id = ?, updated_at_ms = ?
         WHERE user_id = ?`,
      ).bind(input.targetUserId, input.targetUserId, now, input.sourceUserId),
      // Bodyweight: copy non-conflicting dates
      this.env.DB.prepare(
        `INSERT OR IGNORE INTO bodyweight_documents (owner_id, doc_key, payload, revision, mutation_id, updated_at, deleted)
         SELECT ?, doc_key, payload, revision, mutation_id, updated_at, deleted
         FROM bodyweight_documents WHERE owner_id = ?`,
      ).bind(input.targetUserId, input.sourceUserId),
      // Mark shadow account as merged
      this.env.DB.prepare("UPDATE accounts SET merged_into_user_id = ? WHERE id = ?")
        .bind(input.targetUserId, input.sourceUserId),
      // Notify offline SQLite to do a clean range resync
      this.env.DB.prepare(
        "INSERT INTO nutrition_sync_changelog (user_id, entity_type, entity_id, updated_at_ms) VALUES (?, 'MERGE_RESYNC_REQUIRED', ?, ?)",
      ).bind(input.targetUserId, input.mergeId, now),
    ];

    if (input.keepGoalFrom === "telegram") {
      statements.push(
        this.env.DB.prepare(
          `UPDATE nutrition_profiles
           SET goal_mode = COALESCE((SELECT goal_mode FROM nutrition_profiles WHERE user_id = ?), goal_mode),
               current_target_kcal = COALESCE((SELECT current_target_kcal FROM nutrition_profiles WHERE user_id = ?), current_target_kcal),
               updated_at = ?
           WHERE user_id = ?`,
        ).bind(input.sourceUserId, input.sourceUserId, now, input.targetUserId),
      );
    }

    if (srcLink) {
      statements.push(
        this.env.DB.prepare("UPDATE telegram_links SET revoked_at_ms = ? WHERE (user_id = ? OR user_id = ?) AND revoked_at_ms IS NULL")
          .bind(now, input.sourceUserId, input.targetUserId),
        this.env.DB.prepare(
          `INSERT INTO telegram_links (
            id, user_id, telegram_user_id, telegram_chat_id, telegram_username,
            is_shadow_origin, notifications_opt_in, reminder_local_hhmm, is_bot_blocked,
            linked_at_ms, revoked_at_ms
          ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 0, ?, NULL)`,
        ).bind(
          crypto.randomUUID(),
          input.targetUserId,
          srcLink.telegram_user_id,
          srcLink.telegram_chat_id,
          srcLink.telegram_username,
          srcLink.notifications_opt_in,
          srcLink.reminder_local_hhmm,
          now,
        ),
      );
    }

    await this.env.DB.batch(statements);
    await this.logAudit("account_merged", input.targetUserId, srcLink?.telegram_user_id ?? null, {
      mergeId: input.mergeId,
      sourceUserId: input.sourceUserId,
      mergedEntries: current.telegram.foodEntriesCount,
      keepGoalFrom: input.keepGoalFrom,
    });
    notifyUserSync(this.env, executionCtx, input.targetUserId, now, "merge");
    return { ok: true, mergedEntries: current.telegram.foodEntriesCount };
  }

  /** Path D: Attach backup email & password to a Telegram-shadow account. */
  async attachBackupCredentials(
    userId: string,
    rawEmail: string,
    rawPassword: string,
  ): Promise<{ ok: true; recoveryCode: string }> {
    const email = rawEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new InputError("Укажи корректную почту.");
    }
    if (typeof rawPassword !== "string" || rawPassword.length < 10 || rawPassword.length > 128) {
      throw new InputError("Пароль: от 10 до 128 символов.");
    }
    const taken = await this.env.DB.prepare("SELECT id FROM accounts WHERE email = ? AND id != ?")
      .bind(email, userId)
      .first<{ id: string }>();
    if (taken) throw new InputError("Эта почта уже привязана к другому аккаунту.");

    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    const recoveryCode = base64UrlNoPad(crypto.getRandomValues(new Uint8Array(12))).toUpperCase();
    const key = await crypto.subtle.importKey("raw", enc.encode(rawPassword), "PBKDF2", false, ["deriveBits"]);
    const derived = hex(
      await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 100_000 }, key, 256),
    );
    const recKey = await crypto.subtle.importKey("raw", enc.encode(recoveryCode), "PBKDF2", false, ["deriveBits"]);
    const recHash = hex(
      await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 100_000 }, recKey, 256),
    );

    await this.env.DB.batch([
      this.env.DB.prepare(
        "UPDATE accounts SET email = ?, password_hash = ?, salt = ?, recovery_hash = ?, revision = revision + 1 WHERE id = ?",
      ).bind(email, `pbkdf2$100000$${derived}`, salt, recHash, userId),
      this.env.DB.prepare("UPDATE telegram_links SET is_shadow_origin = 0 WHERE user_id = ? AND revoked_at_ms IS NULL")
        .bind(userId),
    ]);

    await this.logAudit("backup_credentials_attached", userId, null, { emailMasked: maskEmail(email) });
    return { ok: true, recoveryCode };
  }

  /** Path D: Safe unlink refuses to orphan a shadow-only account without backup email (unless force=true from Mini App). */
  async safeUnlinkTelegram(
    userId: string,
    options: { force?: boolean } = {},
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    const acc = await this.env.DB.prepare("SELECT email FROM accounts WHERE id = ?")
      .bind(userId)
      .first<{ email: string }>();
    if (!options.force && (!acc || acc.email.endsWith("@local.invalid"))) {
      return {
        ok: false,
        status: 400,
        error: "Сначала привяжи резервную почту и пароль, чтобы не потерять доступ к дневнику.",
      };
    }

    const link = await this.links.getActiveLinkByUser(userId);
    if (!link) return { ok: true };

    await this.env.DB.batch([
      this.env.DB.prepare("UPDATE telegram_links SET revoked_at_ms = ? WHERE user_id = ? AND revoked_at_ms IS NULL")
        .bind(Date.now(), userId),
      this.env.DB.prepare("UPDATE accounts SET session_epoch = session_epoch + 1 WHERE id = ?")
        .bind(userId),
    ]);
    await revokeUserSyncSockets(this.env, userId);
    await this.logAudit("telegram_unlinked", userId, link.telegram_user_id, { force: Boolean(options.force) });
    return { ok: true };
  }

  /**
   * Direct in-Mini-App linking to an existing main Tyaga account by email + password.
   * Verifies PBKDF2 password, merges any shadow food/weight/recipe entries seamlessly,
   * and rebinds the active telegram_links row to the real main Tyaga account.
   */
  async linkMiniAppByCredentials(
    currentUserId: string,
    rawEmail: string,
    rawPassword: string,
    executionCtx?: Pick<ExecutionContext, "waitUntil">,
  ): Promise<
    | { ok: true; accountId: string; displayName: string; email: string; mergedEntries: number }
    | { ok: false; status: number; error: string }
  > {
    const email = rawEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { ok: false, status: 400, error: "Проверь адрес почты." };
    }
    if (typeof rawPassword !== "string" || rawPassword.length < 10 || rawPassword.length > 128) {
      return { ok: false, status: 400, error: "Пароль: от 10 до 128 символов." };
    }

    const rl = await checkUserRateLimit(this.env, "tg-cred-link", `u:${currentUserId}`, 10, 900_000);
    if (!rl.allowed) {
      return { ok: false, status: 429, error: "Слишком много попыток. Попробуй через 15 минут." };
    }

    const target = await this.env.DB.prepare(
      "SELECT id, platform_id, email, display_name, password_hash, salt FROM accounts WHERE email = ?",
    )
      .bind(email)
      .first<{
        id: string;
        platform_id: string;
        email: string;
        display_name: string;
        password_hash: string;
        salt: string;
      }>();

    const stored = target?.password_hash ?? "";
    let iterations = 100_000;
    let digest = stored;
    if (stored.startsWith("pbkdf2$")) {
      const parts = stored.split("$");
      const parsedIter = Number(parts[1]);
      if (parts.length === 3 && Number.isInteger(parsedIter) && parsedIter >= 100_000 && parts[2]) {
        iterations = parsedIter;
        digest = parts[2];
      }
    }
    const key = await crypto.subtle.importKey("raw", enc.encode(rawPassword), "PBKDF2", false, ["deriveBits"]);
    const actual = hex(
      await crypto.subtle.deriveBits(
        { name: "PBKDF2", hash: "SHA-256", salt: enc.encode(target?.salt ?? "placeholder-salt"), iterations },
        key,
        256,
      ),
    );
    let diff = actual.length ^ digest.length;
    for (let i = 0; i < Math.max(actual.length, digest.length); i++) {
      diff |= (actual.charCodeAt(i) || 0) ^ (digest.charCodeAt(i) || 0);
    }
    if (!target || diff !== 0) {
      return { ok: false, status: 401, error: "Почта или пароль не подошли." };
    }

    if (target.id === currentUserId) {
      return { ok: true, accountId: target.id, displayName: target.display_name, email: target.email, mergedEntries: 0 };
    }

    const currentLink = await this.links.getActiveLinkByUser(currentUserId);
    if (!currentLink) {
      return { ok: false, status: 400, error: "Не найдена активная сессия Telegram. Открой трекер из бота @TyagaFitBot." };
    }

    const currentAcc = await this.env.DB.prepare("SELECT email FROM accounts WHERE id = ?")
      .bind(currentUserId)
      .first<{ email: string }>();
    const isShadow = Boolean(currentAcc?.email?.endsWith("@local.invalid"));
    const now = Date.now();
    let mergedEntries = 0;

    if (isShadow) {
      const countRow = await this.env.DB.prepare(
        "SELECT COUNT(*) AS c FROM nutrition_food_entries WHERE user_id = ? AND deleted_at_ms IS NULL",
      )
        .bind(currentUserId)
        .first<{ c: number }>();
      mergedEntries = Number(countRow?.c ?? 0);
      await this.links.mergeShadowAccount(currentUserId, target.id, now);
      // Copy shadow weigh-ins into target platform_id as well
      await this.env.DB.prepare(
        `INSERT OR IGNORE INTO bodyweight_documents (owner_id, doc_key, payload, revision, mutation_id, updated_at, deleted)
         SELECT ?, doc_key, payload, revision, mutation_id, updated_at, deleted
         FROM bodyweight_documents WHERE owner_id IN (?, ?)`,
      )
        .bind(target.platform_id, currentUserId, `tg:${currentLink.telegram_user_id}`)
        .run()
        .catch(() => {});
      await this.env.DB.prepare("UPDATE accounts SET merged_into_user_id = ? WHERE id = ?")
        .bind(target.id, currentUserId)
        .run()
        .catch(() => {});
    }

    await this.env.DB.batch([
      this.env.DB.prepare(
        "UPDATE telegram_links SET revoked_at_ms = ? WHERE (user_id = ? OR telegram_user_id = ?) AND revoked_at_ms IS NULL",
      ).bind(now, target.id, currentLink.telegram_user_id),
      this.env.DB.prepare(
        `INSERT INTO telegram_links (
          id, user_id, telegram_user_id, telegram_chat_id, telegram_username,
          is_shadow_origin, notifications_opt_in, reminder_local_hhmm, is_bot_blocked,
          linked_at_ms, revoked_at_ms
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 0, ?, NULL)`,
      ).bind(
        crypto.randomUUID(),
        target.id,
        currentLink.telegram_user_id,
        currentLink.telegram_chat_id,
        currentLink.telegram_username,
        currentLink.notifications_opt_in,
        currentLink.reminder_local_hhmm ?? "20:30",
        now,
      ),
    ]);

    await this.logAudit("telegram_linked_by_credentials", target.id, currentLink.telegram_user_id, {
      fromShadow: isShadow,
      mergedEntries,
    });
    notifyUserSync(this.env, executionCtx, target.id, now, "merge");
    return {
      ok: true,
      accountId: target.id,
      displayName: target.display_name,
      email: target.email,
      mergedEntries,
    };
  }

  /**
   * Direct in-Mini-App linking via the 6-digit code generated on the Tyaga website.
   */
  async linkMiniAppByShortCode(
    currentUserId: string,
    rawCode: string,
    executionCtx?: Pick<ExecutionContext, "waitUntil">,
  ): Promise<
    | { ok: true; accountId: string; displayName: string; email: string; mergedEntries: number }
    | { ok: false; status: number; error: string }
  > {
    const code = rawCode.replace(/\D/g, "");
    if (code.length !== 6) {
      return { ok: false, status: 400, error: "Введи 6-значный код с сайта «Тяги»." };
    }

    const rl = await checkUserRateLimit(this.env, "tg-code-miniapp", `u:${currentUserId}`, 8, 900_000);
    if (!rl.allowed) {
      return { ok: false, status: 429, error: "Слишком много попыток. Попробуй через 15 минут." };
    }

    const digest = await hmacSha256Hex(this.pepper, code);
    const now = Date.now();
    const row = await this.env.DB.prepare(
      "SELECT * FROM auth_link_tokens WHERE short_code_hash = ? AND purpose = 'link_web_to_tg' AND status IN ('pending', 'awaiting_confirm') AND expires_at_ms > ?",
    )
      .bind(digest, now)
      .first<AuthLinkTokenRow>();
    if (!row?.user_id) {
      return { ok: false, status: 400, error: "Код не найден или истёк. Создай новый код на сайте «Тяги»." };
    }

    const target = await this.env.DB.prepare(
      "SELECT id, platform_id, email, display_name FROM accounts WHERE id = ?",
    )
      .bind(row.user_id)
      .first<{ id: string; platform_id: string; email: string; display_name: string }>();
    if (!target) return { ok: false, status: 404, error: "Аккаунт не найден." };

    const currentLink = await this.links.getActiveLinkByUser(currentUserId);
    if (!currentLink) {
      return { ok: false, status: 400, error: "Открой трекер из бота @TyagaFitBot, чтобы привязать Telegram." };
    }

    const currentAcc = await this.env.DB.prepare("SELECT email FROM accounts WHERE id = ?")
      .bind(currentUserId)
      .first<{ email: string }>();
    const isShadow = Boolean(currentAcc?.email?.endsWith("@local.invalid")) && target.id !== currentUserId;
    let mergedEntries = 0;

    if (isShadow) {
      const countRow = await this.env.DB.prepare(
        "SELECT COUNT(*) AS c FROM nutrition_food_entries WHERE user_id = ? AND deleted_at_ms IS NULL",
      )
        .bind(currentUserId)
        .first<{ c: number }>();
      mergedEntries = Number(countRow?.c ?? 0);
      await this.links.mergeShadowAccount(currentUserId, target.id, now);
      await this.env.DB.prepare("UPDATE accounts SET merged_into_user_id = ? WHERE id = ?")
        .bind(target.id, currentUserId)
        .run()
        .catch(() => {});
    }

    await this.env.DB.batch([
      this.env.DB.prepare(
        "UPDATE telegram_links SET revoked_at_ms = ? WHERE (user_id = ? OR telegram_user_id = ?) AND revoked_at_ms IS NULL",
      ).bind(now, target.id, currentLink.telegram_user_id),
      this.env.DB.prepare(
        `INSERT INTO telegram_links (
          id, user_id, telegram_user_id, telegram_chat_id, telegram_username,
          is_shadow_origin, notifications_opt_in, reminder_local_hhmm, is_bot_blocked,
          linked_at_ms, revoked_at_ms
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 0, ?, NULL)`,
      ).bind(
        crypto.randomUUID(),
        target.id,
        currentLink.telegram_user_id,
        currentLink.telegram_chat_id,
        currentLink.telegram_username,
        currentLink.notifications_opt_in,
        currentLink.reminder_local_hhmm ?? "20:30",
        now,
      ),
      this.env.DB.prepare("UPDATE auth_link_tokens SET status = 'consumed', consumed_at_ms = ? WHERE id = ?")
        .bind(now, row.id),
    ]);

    await this.logAudit("telegram_linked_by_code", target.id, currentLink.telegram_user_id, {
      fromShadow: isShadow,
      mergedEntries,
    });
    notifyUserSync(this.env, executionCtx, target.id, now, "merge");
    return {
      ok: true,
      accountId: target.id,
      displayName: target.display_name,
      email: target.email,
      mergedEntries,
    };
  }
}
