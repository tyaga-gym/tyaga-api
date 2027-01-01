// Secure Telegram <-> Tyaga Account linking service:
//   - One-time 32-byte CSPRNG Base64URL token (lnk_<token>), SHA-256 hash stored in D1 (15 min TTL)
//   - Atomic single-use consume with replay/race safety
//   - Standalone shadow onboarding (accounts row with telegram_shadow email placeholder)
//   - Transactional merge of shadow history into main account upon deep-link activation
//   - Notification preferences, unlink, bot-blocked tracking, and /export data bundle.

const TOKEN_TTL_MS = 15 * 60_000;
const enc = new TextEncoder();

function base64UrlNoPad(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function sha256Hex(value: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(value));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface TelegramLinkRow {
  id: string;
  user_id: string;
  telegram_user_id: number;
  telegram_chat_id: number;
  telegram_username: string | null;
  is_shadow_origin: number;
  notifications_opt_in: number;
  reminder_local_hhmm: string | null;
  is_bot_blocked: number;
  default_grain_mode: "raw_dry" | "cooked_boiled" | null;
  default_meat_mode: "raw_dry" | "cooked_dry_heat" | null;
  linked_at_ms: number;
  revoked_at_ms: number | null;
}

export class TelegramLinkService {
  constructor(private readonly db: D1Database) {}

  /** Generates a one-time deep-link token (returns raw token once; stores only SHA-256). */
  async createLinkToken(userId: string, botUsername = "tyaga_nutrition_bot"): Promise<{
    token: string;
    deepLink: string;
    expiresAtMs: number;
  }> {
    const rawBytes = crypto.getRandomValues(new Uint8Array(32));
    const rawToken = base64UrlNoPad(rawBytes); // 43 chars
    const tokenHash = await sha256Hex(rawToken);
    const now = Date.now();
    const expiresAtMs = now + TOKEN_TTL_MS;

    await this.db.batch([
      // Invalidate previous unconsumed tokens for this user
      this.db
        .prepare("DELETE FROM telegram_link_tokens WHERE user_id = ? AND consumed_at_ms IS NULL")
        .bind(userId),
      this.db
        .prepare(
          "INSERT INTO telegram_link_tokens (token_hash, user_id, created_at_ms, expires_at_ms, consumed_at_ms) VALUES (?, ?, ?, ?, NULL)",
        )
        .bind(tokenHash, userId, now, expiresAtMs),
    ]);

    return {
      token: rawToken,
      deepLink: `https://t.me/${botUsername}?start=lnk_${rawToken}`,
      expiresAtMs,
    };
  }

  async getActiveLinkByUser(userId: string): Promise<TelegramLinkRow | null> {
    return (
      (await this.db
        .prepare("SELECT * FROM telegram_links WHERE user_id = ? AND revoked_at_ms IS NULL")
        .bind(userId)
        .first<TelegramLinkRow>()) ?? null
    );
  }

  async getActiveLinkByTelegramId(telegramUserId: number): Promise<TelegramLinkRow | null> {
    return (
      (await this.db
        .prepare("SELECT * FROM telegram_links WHERE telegram_user_id = ? AND revoked_at_ms IS NULL")
        .bind(telegramUserId)
        .first<TelegramLinkRow>()) ?? null
    );
  }

  /** Atomically consumes a link token and links/merges the Telegram account. */
  async consumeLinkToken(
    rawToken: string,
    telegramUserId: number,
    chatId: number,
    username?: string,
  ): Promise<{ ok: true; userId: string; mergedFromShadow: boolean } | { ok: false; reason: string }> {
    const tokenHash = await sha256Hex(rawToken);
    const now = Date.now();
    const consumed = await this.db
      .prepare(
        `UPDATE telegram_link_tokens
         SET consumed_at_ms = ?
         WHERE token_hash = ? AND consumed_at_ms IS NULL AND expires_at_ms > ?
         RETURNING user_id`,
      )
      .bind(now, tokenHash, now)
      .first<{ user_id: string }>();

    if (!consumed) return { ok: false, reason: "invalid_or_expired_token" };
    const mainUserId = consumed.user_id;

    // Check if this Telegram user already has an active link
    const existingTgLink = await this.getActiveLinkByTelegramId(telegramUserId);
    let mergedFromShadow = false;

    if (existingTgLink && existingTgLink.user_id !== mainUserId) {
      if (existingTgLink.is_shadow_origin === 1) {
        // Transactional merge shadow history into main account
        await this.mergeShadowAccount(existingTgLink.user_id, mainUserId, now);
        mergedFromShadow = true;
      } else {
        return { ok: false, reason: "telegram_already_linked_to_other_account" };
      }
    }

    // Revoke any previous link on main account or this tg user before inserting active link
    await this.db.batch([
      this.db
        .prepare("UPDATE telegram_links SET revoked_at_ms = ? WHERE (user_id = ? OR telegram_user_id = ?) AND revoked_at_ms IS NULL")
        .bind(now, mainUserId, telegramUserId),
      this.db
        .prepare(
          `INSERT INTO telegram_links (
            id, user_id, telegram_user_id, telegram_chat_id, telegram_username,
            is_shadow_origin, notifications_opt_in, reminder_local_hhmm, is_bot_blocked,
            linked_at_ms, revoked_at_ms
          ) VALUES (?, ?, ?, ?, ?, 0, 0, '20:30', 0, ?, NULL)`,
        )
        .bind(crypto.randomUUID(), mainUserId, telegramUserId, chatId, username ?? null, now),
    ]);

    return { ok: true, userId: mainUserId, mergedFromShadow };
  }

  /** Creates a standalone shadow account when user starts the bot before PWA signup. */
  async ensureShadowAccount(
    telegramUserId: number,
    chatId: number,
    firstName?: string,
    username?: string,
  ): Promise<TelegramLinkRow> {
    const existing = await this.getActiveLinkByTelegramId(telegramUserId);
    if (existing) return existing;

    const now = Date.now();
    const shadowId = crypto.randomUUID();
    const placeholderEmail = `tg-shadow-${telegramUserId}@local.invalid`;
    const createdAt = new Date(now).toISOString();

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO accounts (
            id, platform_id, email, display_name, password_hash, salt, recovery_hash,
            time_zone, body_mass_kg, revision, created_at
          ) VALUES (?, ?, ?, ?, 'shadow-locked', 'shadow', 'shadow', 'Europe/Moscow', 80, 1, ?)`,
        )
        .bind(
          shadowId,
          `tg:${telegramUserId}`,
          placeholderEmail,
          (firstName || username || "Атлет").slice(0, 40),
          createdAt,
        ),
      this.db
        .prepare(
          `INSERT INTO nutrition_profiles (
            user_id, sex, age_years, height_cm, baseline_weight_kg, ffm_formula,
            neat_level, weekly_training_sessions, training_level, long_levers,
            goal_mode, phase_started_date, carb_cycling_enabled, last_energy_status,
            created_at, updated_at
          ) VALUES (?, 'male', 28, 178, 80, 'janmahasatian', 'moderate', 4, 'intermediate', 0,
                    'maintenance', ?, 1, 'unknown', ?, ?)`,
        )
        .bind(shadowId, createdAt.slice(0, 10), now, now),
      this.db
        .prepare(
          `INSERT INTO telegram_links (
            id, user_id, telegram_user_id, telegram_chat_id, telegram_username,
            is_shadow_origin, notifications_opt_in, reminder_local_hhmm, is_bot_blocked,
            linked_at_ms, revoked_at_ms
          ) VALUES (?, ?, ?, ?, ?, 1, 0, '20:30', 0, ?, NULL)`,
        )
        .bind(crypto.randomUUID(), shadowId, telegramUserId, chatId, username ?? null, now),
    ]);

    return (await this.getActiveLinkByTelegramId(telegramUserId))!;
  }

  /** Merges a Telegram-first shadow account's food diary, recipes & weigh-ins into mainUserId. */
  async mergeShadowAccount(shadowUserId: string, mainUserId: string, nowMs = Date.now()): Promise<void> {
    const entries = await this.db
      .prepare("SELECT id, log_date FROM nutrition_food_entries WHERE user_id = ?")
      .bind(shadowUserId)
      .all<{ id: string; log_date: string }>();

    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare("UPDATE nutrition_food_entries SET user_id = ?, updated_at_ms = ? WHERE user_id = ?")
        .bind(mainUserId, nowMs, shadowUserId),
      this.db
        .prepare("UPDATE user_foods SET user_id = ?, updated_at_ms = ? WHERE user_id = ?")
        .bind(mainUserId, nowMs, shadowUserId),
      this.db
        .prepare("UPDATE user_recipes SET user_id = ?, updated_at_ms = ? WHERE user_id = ?")
        .bind(mainUserId, nowMs, shadowUserId),
      // Bodyweight: copy only dates missing in main account
      this.db
        .prepare(
          `INSERT OR IGNORE INTO bodyweight_documents (owner_id, doc_key, payload, revision, mutation_id, updated_at, deleted)
           SELECT ?, doc_key, payload, revision, mutation_id, updated_at, deleted
           FROM bodyweight_documents WHERE owner_id = ?`,
        )
        .bind(mainUserId, shadowUserId),
    ];

    for (const e of entries.results) {
      stmts.push(
        this.db
          .prepare(
            "INSERT INTO nutrition_sync_changelog (user_id, entity_type, entity_id, updated_at_ms) VALUES (?, 'food_entry', ?, ?)",
          )
          .bind(mainUserId, e.id, nowMs),
      );
    }

    await this.db.batch(stmts);
  }

  async unlink(userId: string): Promise<boolean> {
    const res = await this.db
      .prepare("UPDATE telegram_links SET revoked_at_ms = ? WHERE user_id = ? AND revoked_at_ms IS NULL")
      .bind(Date.now(), userId)
      .run();
    return (res.meta?.changes ?? 0) > 0;
  }

  async updateNotifications(
    userId: string,
    optIn: boolean,
    reminderLocalHhmm?: string,
  ): Promise<void> {
    const safeHhmm =
      reminderLocalHhmm && /^\d{2}:\d{2}$/.test(reminderLocalHhmm) ? reminderLocalHhmm : "20:30";
    await this.db
      .prepare(
        "UPDATE telegram_links SET notifications_opt_in = ?, reminder_local_hhmm = ? WHERE user_id = ? AND revoked_at_ms IS NULL",
      )
      .bind(optIn ? 1 : 0, safeHhmm, userId)
      .run();
  }

  async markBotBlocked(chatId: number): Promise<void> {
    await this.db
      .prepare("UPDATE telegram_links SET is_bot_blocked = 1 WHERE telegram_chat_id = ? AND revoked_at_ms IS NULL")
      .bind(chatId)
      .run()
      .catch(() => {});
  }

  async setCookingPreference(
    userId: string,
    kind: "grain" | "meat",
    mode: "raw_dry" | "cooked_boiled" | "cooked_dry_heat",
  ): Promise<void> {
    const col = kind === "grain" ? "default_grain_mode" : "default_meat_mode";
    await this.db
      .prepare(`UPDATE telegram_links SET ${col} = ? WHERE user_id = ? AND revoked_at_ms IS NULL`)
      .bind(mode, userId)
      .run()
      .catch(() => {});
  }

  /** GDPR / 152-FZ portable JSON export of user's nutrition, recipes, and bodyweight records. */
  async exportUserNutritionData(userId: string): Promise<Record<string, unknown>> {
    const [profile, dailyLogs, entries, foods, recipes, weights] = await this.db.batch([
      this.db.prepare("SELECT * FROM nutrition_profiles WHERE user_id = ?").bind(userId),
      this.db.prepare("SELECT * FROM daily_nutrition_logs WHERE user_id = ? ORDER BY log_date ASC").bind(userId),
      this.db.prepare("SELECT * FROM nutrition_food_entries WHERE user_id = ? ORDER BY log_date ASC, created_at_ms ASC").bind(userId),
      this.db.prepare("SELECT * FROM user_foods WHERE user_id = ? AND deleted_at_ms IS NULL").bind(userId),
      this.db.prepare("SELECT * FROM user_recipes WHERE user_id = ? AND deleted_at_ms IS NULL").bind(userId),
      this.db.prepare("SELECT doc_key, payload, updated_at FROM bodyweight_documents WHERE owner_id = ? AND deleted = 0").bind(userId),
    ]);
    return {
      exportedAt: new Date().toISOString(),
      profile: profile.results[0] ?? null,
      dailyLogs: dailyLogs.results,
      foodEntries: entries.results,
      userFoods: foods.results,
      userRecipes: recipes.results,
      bodyweight: weights.results,
    };
  }
}
