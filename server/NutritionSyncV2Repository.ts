// Incremental LWW Sync v2 & granular CRUD repository for nutrition diary.
// Replaces full-overwrite DELETE patterns with UUIDv7 per-entry LWW + soft deletes +
// nutrition_sync_changelog cursor replication + deterministic aggregate recomputation.

import {
  evaluateDayCompletionStatus,
  recomputeDailyNutritionAggregate,
} from "@tyaga-app/core/domain/NutritionAggregation";
import {
  buildEntryMacrosAndUncertainty,
  type DailyNutritionAggregate,
  type DayCompletionStatus,
  type FoodEntry,
  type InputChannel,
  type MacroProfile,
  type MealSlot,
  type NutritionSourceType,
  type WeightState,
} from "@tyaga-app/core/domain/NutritionVerifier";
import { normalizeRuFoodQuery } from "@tyaga-app/core/data/FoodCatalogSeed";
import { toggleRawCookedMacros } from "@tyaga-app/core/domain/FoodTextParser";
import type { DupDayType } from "@tyaga-app/core/domain/AdaptiveNutritionEngine";

export interface UserFoodRecord {
  id: string;
  userId: string;
  name: string;
  normalizedName: string;
  brand: string | null;
  barcodeEan: string | null;
  defaultState: WeightState;
  defaultPackageG: number | null;
  kcal100: number;
  protein100: number;
  fat100: number;
  carbs100: number;
  fiber100: number;
  polyols100: number;
  sourceType: NutritionSourceType;
  useCount: number;
  lastUsedAtMs: number;
  revision: number;
  updatedAtMs: number;
  deletedAtMs: number | null;
}

export interface UserRecipeRecord {
  id: string;
  userId: string;
  name: string;
  normalizedName: string;
  totalRawGrams: number;
  cookedWeightGrams: number | null;
  servingsCount: number | null;
  kcalTotal: number;
  proteinTotal: number;
  fatTotal: number;
  carbsTotal: number;
  fiberTotal: number;
  ingredientsJson: string;
  revision: number;
  updatedAtMs: number;
  deletedAtMs: number | null;
}

type FoodEntryRow = {
  id: string;
  user_id: string;
  log_date: string;
  meal_slot: MealSlot;
  local_time_hhmm: string | null;
  tz_offset_min: number;
  food_ref_type: FoodEntry["foodRefType"];
  food_ref_id: string | null;
  display_name: string;
  grams: number;
  weight_state: WeightState;
  yield_factor_applied: number;
  kcal: number;
  protein_g: number;
  fat_g: number;
  carbs_g: number;
  fiber_g: number;
  polyols_g: number;
  alcohol_g: number;
  source_type: NutritionSourceType;
  confidence: number;
  sigma_kcal: number;
  rho_intra: number;
  input_channel: InputChannel;
  entry_kind: FoodEntry["entryKind"];
  telegram_chat_id: number | null;
  telegram_message_id: number | null;
  bot_card_message_id: number | null;
  client_mutation_id: string | null;
  revision: number;
  created_at_ms: number;
  updated_at_ms: number;
  deleted_at_ms: number | null;
};

type DailyLogAggRow = {
  log_date: string;
  calories_kcal: number;
  protein_g: number | null;
  fat_g: number | null;
  carbs_g: number | null;
  day_type: DupDayType;
  partial_log: number;
  day_closed: number;
  entry_mode: DailyNutritionAggregate["entryMode"];
  entries_count: number;
  fiber_g: number;
  alcohol_g: number;
  var_rand_day: number;
  sd_corr_day: number;
  sigma_kcal_day: number;
  weighted_confidence: number;
  photo_kcal_share: number;
  weighed_kcal_share: number;
  day_status: DayCompletionStatus;
  has_merge_ambiguity: number;
  revision: number;
  updated_at_ms: number;
  deleted_at_ms: number | null;
};

function rowToEntry(r: FoodEntryRow): FoodEntry {
  return {
    id: r.id,
    userId: r.user_id,
    logDate: r.log_date,
    mealSlot: r.meal_slot,
    localTimeHhmm: r.local_time_hhmm,
    tzOffsetMin: r.tz_offset_min,
    foodRefType: r.food_ref_type,
    foodRefId: r.food_ref_id,
    displayName: r.display_name,
    grams: r.grams,
    weightState: r.weight_state,
    yieldFactorApplied: r.yield_factor_applied,
    macros: {
      kcal: r.kcal,
      proteinG: r.protein_g,
      fatG: r.fat_g,
      carbsG: r.carbs_g,
      fiberG: r.fiber_g,
      polyolsG: r.polyols_g,
      alcoholG: r.alcohol_g,
    },
    sourceType: r.source_type,
    confidence: r.confidence,
    sigmaKcal: r.sigma_kcal,
    rhoIntra: r.rho_intra,
    inputChannel: r.input_channel,
    entryKind: r.entry_kind,
    telegramChatId: r.telegram_chat_id,
    telegramMessageId: r.telegram_message_id,
    botCardMessageId: r.bot_card_message_id,
    clientMutationId: r.client_mutation_id,
    revision: r.revision,
    updatedAtMs: r.updated_at_ms,
    deletedAtMs: r.deleted_at_ms,
  };
}

function rowToDailyAgg(userId: string, r: DailyLogAggRow): DailyNutritionAggregate {
  return {
    userId,
    logDate: r.log_date,
    entryMode: r.entry_mode,
    totals: {
      kcal: r.calories_kcal,
      proteinG: r.protein_g ?? 0,
      fatG: r.fat_g ?? 0,
      carbsG: r.carbs_g ?? 0,
      fiberG: r.fiber_g ?? 0,
      polyolsG: 0,
      alcoholG: r.alcohol_g ?? 0,
    },
    entriesCount: r.entries_count,
    dayStatus: r.day_status,
    trainingDayType: r.day_type,
    varRandDay: r.var_rand_day,
    sdCorrDay: r.sd_corr_day,
    sigmaKcalDay: r.sigma_kcal_day,
    weightedConfidence: r.weighted_confidence,
    photoKcalShare: r.photo_kcal_share,
    weighedKcalShare: r.weighed_kcal_share,
    hasMergeAmbiguity: r.has_merge_ambiguity === 1,
    revision: r.revision,
    updatedAtMs: r.updated_at_ms,
    deletedAtMs: r.deleted_at_ms,
  };
}

export class NutritionSyncV2Repository {
  constructor(
    private readonly db: D1Database,
    private readonly userId: string,
  ) {}

  private changelogStmt(entityType: string, entityId: string, updatedAtMs: number): D1PreparedStatement {
    return this.db
      .prepare(
        "INSERT INTO nutrition_sync_changelog (user_id, entity_type, entity_id, updated_at_ms) VALUES (?, ?, ?, ?)",
      )
      .bind(this.userId, entityType, entityId, updatedAtMs);
  }

  private async ensureProfileExists(nowMs: number, fallbackDate = "2027-01-01"): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO nutrition_profiles (
          user_id, sex, age_years, height_cm, baseline_weight_kg, ffm_formula,
          neat_level, weekly_training_sessions, training_level, long_levers,
          goal_mode, phase_started_date, carb_cycling_enabled, last_energy_status,
          created_at, updated_at
        ) VALUES (?, 'male', 28, 178, 80, 'janmahasatian', 'moderate', 4, 'intermediate', 0,
                  'maintenance', ?, 1, 'unknown', ?, ?)
        ON CONFLICT(user_id) DO NOTHING`,
      )
      .bind(this.userId, fallbackDate, nowMs, nowMs)
      .run();
  }

  async listDayEntries(logDate: string): Promise<FoodEntry[]> {
    const res = await this.db
      .prepare(
        `SELECT * FROM nutrition_food_entries
         WHERE user_id = ? AND log_date = ? AND deleted_at_ms IS NULL
         ORDER BY created_at_ms ASC, id ASC`,
      )
      .bind(this.userId, logDate)
      .all<FoodEntryRow>();
    return res.results.map(rowToEntry);
  }

  async getDailyAggregate(logDate: string): Promise<DailyNutritionAggregate | null> {
    const row = await this.db
      .prepare("SELECT * FROM daily_nutrition_logs WHERE user_id = ? AND log_date = ?")
      .bind(this.userId, logDate)
      .first<DailyLogAggRow>();
    return row ? rowToDailyAgg(this.userId, row) : null;
  }

  async listRecentFrequentFoods(limit = 30): Promise<Array<{ name: string; count: number; lastEntry: FoodEntry }>> {
    const res = await this.db
      .prepare(
        `SELECT * FROM nutrition_food_entries
         WHERE user_id = ? AND deleted_at_ms IS NULL AND entry_kind = 'item'
         ORDER BY created_at_ms DESC LIMIT 300`,
      )
      .bind(this.userId)
      .all<FoodEntryRow>();
    const map = new Map<string, { name: string; count: number; lastEntry: FoodEntry }>();
    for (const row of res.results) {
      const key = normalizeRuFoodQuery(row.display_name);
      const cur = map.get(key);
      if (cur) cur.count++;
      else map.set(key, { name: row.display_name, count: 1, lastEntry: rowToEntry(row) });
    }
    return [...map.values()].sort((a, b) => b.count - a.count).slice(0, limit);
  }

  /** Recomputes daily_nutrition_logs from nutrition_food_entries for a single date. */
  async recomputeDay(
    logDate: string,
    opts?: {
      trainingDayType?: DupDayType;
      explicitDayStatus?: DayCompletionStatus;
      mergeResolution?: "keep_manual" | "add_items";
      bmrKcal?: number;
      targetKcal?: number | null;
      isNightCutoff?: boolean;
      nowMs?: number;
    },
  ): Promise<DailyNutritionAggregate> {
    const now = opts?.nowMs ?? Date.now();
    await this.ensureProfileExists(now, logDate);

    const existing = await this.db
      .prepare("SELECT * FROM daily_nutrition_logs WHERE user_id = ? AND log_date = ?")
      .bind(this.userId, logDate)
      .first<DailyLogAggRow>();

    const allEntriesRes = await this.db
      .prepare("SELECT * FROM nutrition_food_entries WHERE user_id = ? AND log_date = ?")
      .bind(this.userId, logDate)
      .all<FoodEntryRow>();
    const entries = allEntriesRes.results.map(rowToEntry);

    const prevStatus: DayCompletionStatus = opts?.explicitDayStatus ?? existing?.day_status ?? "open";
    const trainingDayType: DupDayType = opts?.trainingDayType ?? existing?.day_type ?? "push";

    const rawAgg = recomputeDailyNutritionAggregate(this.userId, logDate, entries, {
      trainingDayType,
      dayStatus: prevStatus,
      revision: (existing?.revision ?? 0) + 1,
      updatedAtMs: now,
      mergeResolution: opts?.mergeResolution,
    });

    const nextStatus = opts?.explicitDayStatus
      ? opts.explicitDayStatus
      : opts?.bmrKcal !== undefined
        ? evaluateDayCompletionStatus({
            currentStatus: prevStatus,
            kcal: rawAgg.totals.kcal,
            entriesCount: rawAgg.entriesCount,
            entryMode: rawAgg.entryMode,
            bmrKcal: opts.bmrKcal,
            targetKcal: opts.targetKcal,
            isNightCutoff: opts.isNightCutoff ?? false,
          })
        : prevStatus;

    const finalAgg: DailyNutritionAggregate = { ...rawAgg, dayStatus: nextStatus };
    const partialFlag =
      nextStatus === "incomplete_explicit" || nextStatus === "incomplete_auto" ? 1 : 0;
    const closedFlag = nextStatus === "closed_explicit" ? 1 : 0;

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO daily_nutrition_logs (
            id, user_id, log_date, calories_kcal, protein_g, fat_g, carbs_g,
            day_type, partial_log, day_closed, notes, entry_mode, entries_count,
            fiber_g, alcohol_g, var_rand_day, sd_corr_day, sigma_kcal_day,
            weighted_confidence, photo_kcal_share, weighed_kcal_share,
            day_status, has_merge_ambiguity, revision, updated_at_ms, deleted_at_ms,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(user_id, log_date) DO UPDATE SET
            calories_kcal = excluded.calories_kcal,
            protein_g = excluded.protein_g,
            fat_g = excluded.fat_g,
            carbs_g = excluded.carbs_g,
            day_type = excluded.day_type,
            partial_log = excluded.partial_log,
            day_closed = excluded.day_closed,
            entry_mode = excluded.entry_mode,
            entries_count = excluded.entries_count,
            fiber_g = excluded.fiber_g,
            alcohol_g = excluded.alcohol_g,
            var_rand_day = excluded.var_rand_day,
            sd_corr_day = excluded.sd_corr_day,
            sigma_kcal_day = excluded.sigma_kcal_day,
            weighted_confidence = excluded.weighted_confidence,
            photo_kcal_share = excluded.photo_kcal_share,
            weighed_kcal_share = excluded.weighed_kcal_share,
            day_status = excluded.day_status,
            has_merge_ambiguity = excluded.has_merge_ambiguity,
            revision = excluded.revision,
            updated_at_ms = excluded.updated_at_ms,
            deleted_at_ms = excluded.deleted_at_ms,
            updated_at = excluded.updated_at`,
        )
        .bind(
          `${this.userId}:${logDate}`,
          this.userId,
          logDate,
          finalAgg.totals.kcal,
          finalAgg.totals.proteinG,
          finalAgg.totals.fatG,
          finalAgg.totals.carbsG,
          finalAgg.trainingDayType,
          partialFlag,
          closedFlag,
          finalAgg.entryMode,
          finalAgg.entriesCount,
          finalAgg.totals.fiberG,
          finalAgg.totals.alcoholG,
          finalAgg.varRandDay,
          finalAgg.sdCorrDay,
          finalAgg.sigmaKcalDay,
          finalAgg.weightedConfidence,
          finalAgg.photoKcalShare,
          finalAgg.weighedKcalShare,
          finalAgg.dayStatus,
          finalAgg.hasMergeAmbiguity ? 1 : 0,
          finalAgg.revision,
          now,
          finalAgg.deletedAtMs,
          now,
          now,
        ),
      this.changelogStmt("daily_log", logDate, now),
    ]);

    return finalAgg;
  }

  /** Inserts food entries idempotently (by client_mutation_id) and recomputes affected days. */
  async insertEntries(
    entries: readonly FoodEntry[],
    trainingDayType?: DupDayType,
  ): Promise<{ inserted: FoodEntry[]; dailyLogs: DailyNutritionAggregate[] }> {
    if (entries.length === 0) return { inserted: [], dailyLogs: [] };
    const now = Date.now();
    const stmts: D1PreparedStatement[] = [];
    const dates = new Set<string>();

    for (const e of entries) {
      dates.add(e.logDate);
      stmts.push(
        this.db
          .prepare(
            `INSERT OR IGNORE INTO nutrition_food_entries (
              id, user_id, log_date, meal_slot, local_time_hhmm, tz_offset_min,
              food_ref_type, food_ref_id, display_name, grams, weight_state,
              yield_factor_applied, kcal, protein_g, fat_g, carbs_g, fiber_g,
              polyols_g, alcohol_g, source_type, confidence, sigma_kcal, rho_intra,
              input_channel, entry_kind, telegram_chat_id, telegram_message_id,
              bot_card_message_id, client_mutation_id, revision, created_at_ms,
              updated_at_ms, deleted_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            e.id,
            this.userId,
            e.logDate,
            e.mealSlot,
            e.localTimeHhmm,
            e.tzOffsetMin,
            e.foodRefType,
            e.foodRefId,
            e.displayName,
            e.grams,
            e.weightState,
            e.yieldFactorApplied,
            e.macros.kcal,
            e.macros.proteinG,
            e.macros.fatG,
            e.macros.carbsG,
            e.macros.fiberG ?? 0,
            e.macros.polyolsG ?? 0,
            e.macros.alcoholG ?? 0,
            e.sourceType,
            e.confidence,
            e.sigmaKcal,
            e.rhoIntra,
            e.inputChannel,
            e.entryKind,
            e.telegramChatId,
            e.telegramMessageId,
            e.botCardMessageId,
            e.clientMutationId ?? null,
            e.revision ?? 1,
            now,
            e.updatedAtMs ?? now,
            e.deletedAtMs,
          ),
      );
      stmts.push(this.changelogStmt("food_entry", e.id, e.updatedAtMs ?? now));
    }

    await this.db.batch(stmts);
    const dailyLogs: DailyNutritionAggregate[] = [];
    for (const d of dates) {
      dailyLogs.push(await this.recomputeDay(d, { trainingDayType, nowMs: now }));
    }
    return { inserted: [...entries], dailyLogs };
  }

  async attachBotCardMessageId(entryIds: readonly string[], botCardMessageId: number): Promise<void> {
    if (entryIds.length === 0) return;
    await this.db.batch(
      entryIds.map((id) =>
        this.db
          .prepare("UPDATE nutrition_food_entries SET bot_card_message_id = ? WHERE user_id = ? AND id = ?")
          .bind(botCardMessageId, this.userId, id),
      ),
    );
  }

  async findEntriesByTelegramMessage(chatId: number, messageId: number): Promise<FoodEntry[]> {
    const res = await this.db
      .prepare(
        `SELECT * FROM nutrition_food_entries
         WHERE user_id = ? AND telegram_chat_id = ? AND telegram_message_id = ? AND deleted_at_ms IS NULL
         ORDER BY created_at_ms ASC`,
      )
      .bind(this.userId, chatId, messageId)
      .all<FoodEntryRow>();
    return res.results.map(rowToEntry);
  }

  async findEntriesByBotCard(chatId: number, botCardMessageId: number): Promise<FoodEntry[]> {
    const res = await this.db
      .prepare(
        `SELECT * FROM nutrition_food_entries
         WHERE user_id = ? AND telegram_chat_id = ? AND bot_card_message_id = ? AND deleted_at_ms IS NULL
         ORDER BY created_at_ms ASC`,
      )
      .bind(this.userId, chatId, botCardMessageId)
      .all<FoodEntryRow>();
    return res.results.map(rowToEntry);
  }

  async softDeleteEntries(entryIds: readonly string[]): Promise<DailyNutritionAggregate[]> {
    if (entryIds.length === 0) return [];
    const now = Date.now();
    const dates = new Set<string>();
    const stmts: D1PreparedStatement[] = [];
    for (const id of entryIds) {
      const row = await this.db
        .prepare("SELECT log_date FROM nutrition_food_entries WHERE user_id = ? AND id = ?")
        .bind(this.userId, id)
        .first<{ log_date: string }>();
      if (row) dates.add(row.log_date);
      stmts.push(
        this.db
          .prepare(
            "UPDATE nutrition_food_entries SET deleted_at_ms = ?, updated_at_ms = ?, revision = revision + 1 WHERE user_id = ? AND id = ?",
          )
          .bind(now, now, this.userId, id),
      );
      stmts.push(this.changelogStmt("food_entry", id, now));
    }
    await this.db.batch(stmts);
    const dailyLogs: DailyNutritionAggregate[] = [];
    for (const d of dates) dailyLogs.push(await this.recomputeDay(d, { nowMs: now }));
    return dailyLogs;
  }

  async scaleEntryGrams(entryId: string, newGrams: number): Promise<{ entry: FoodEntry | null; dailyLog: DailyNutritionAggregate | null }> {
    if (!Number.isFinite(newGrams) || newGrams <= 0 || newGrams > 5000) {
      return { entry: null, dailyLog: null };
    }
    const row = await this.db
      .prepare("SELECT * FROM nutrition_food_entries WHERE user_id = ? AND id = ? AND deleted_at_ms IS NULL")
      .bind(this.userId, entryId)
      .first<FoodEntryRow>();
    if (!row) return { entry: null, dailyLog: null };

    const ratio = newGrams / row.grams;
    const now = Date.now();
    const nextKcal = Math.round(row.kcal * ratio * 10) / 10;
    const nextP = Math.round(row.protein_g * ratio * 10) / 10;
    const nextF = Math.round(row.fat_g * ratio * 10) / 10;
    const nextC = Math.round(row.carbs_g * ratio * 10) / 10;
    const nextFib = Math.round(row.fiber_g * ratio * 10) / 10;
    const nextPol = Math.round(row.polyols_g * ratio * 10) / 10;
    const nextAlc = Math.round(row.alcohol_g * ratio * 10) / 10;
    const nextSigma = Math.round(row.sigma_kcal * ratio * 10) / 10;

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE nutrition_food_entries
           SET grams = ?, kcal = ?, protein_g = ?, fat_g = ?, carbs_g = ?,
               fiber_g = ?, polyols_g = ?, alcohol_g = ?, sigma_kcal = ?,
               revision = revision + 1, updated_at_ms = ?
           WHERE user_id = ? AND id = ?`,
        )
        .bind(newGrams, nextKcal, nextP, nextF, nextC, nextFib, nextPol, nextAlc, nextSigma, now, this.userId, entryId),
      this.changelogStmt("food_entry", entryId, now),
    ]);

    const updatedRow = await this.db
      .prepare("SELECT * FROM nutrition_food_entries WHERE user_id = ? AND id = ?")
      .bind(this.userId, entryId)
      .first<FoodEntryRow>();
    const dailyLog = await this.recomputeDay(row.log_date, { nowMs: now });
    return { entry: updatedRow ? rowToEntry(updatedRow) : null, dailyLog };
  }

  async toggleEntryRawCooked(entryId: string): Promise<{ entry: FoodEntry | null; dailyLog: DailyNutritionAggregate | null }> {
    const row = await this.db
      .prepare("SELECT * FROM nutrition_food_entries WHERE user_id = ? AND id = ? AND deleted_at_ms IS NULL")
      .bind(this.userId, entryId)
      .first<FoodEntryRow>();
    if (!row) return { entry: null, dailyLog: null };

    const y = row.yield_factor_applied > 0.2 && row.yield_factor_applied !== 1.0 ? row.yield_factor_applied : 3.0;
    const per100: MacroProfile = {
      kcal: (row.kcal / row.grams) * 100,
      proteinG: (row.protein_g / row.grams) * 100,
      fatG: (row.fat_g / row.grams) * 100,
      carbsG: (row.carbs_g / row.grams) * 100,
      fiberG: (row.fiber_g / row.grams) * 100,
      polyolsG: (row.polyols_g / row.grams) * 100,
      alcoholG: (row.alcohol_g / row.grams) * 100,
    };
    const toggled = toggleRawCookedMacros(per100, row.weight_state, y);
    const scaled = buildEntryMacrosAndUncertainty(toggled.nextMacrosPer100g, row.grams, row.source_type);
    const now = Date.now();

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE nutrition_food_entries
           SET weight_state = ?, yield_factor_applied = ?,
               kcal = ?, protein_g = ?, fat_g = ?, carbs_g = ?,
               fiber_g = ?, polyols_g = ?, alcohol_g = ?, sigma_kcal = ?,
               revision = revision + 1, updated_at_ms = ?
           WHERE user_id = ? AND id = ?`,
        )
        .bind(
          toggled.nextState,
          y,
          scaled.macros.kcal,
          scaled.macros.proteinG,
          scaled.macros.fatG,
          scaled.macros.carbsG,
          scaled.macros.fiberG,
          scaled.macros.polyolsG,
          scaled.macros.alcoholG,
          scaled.sigmaKcal,
          now,
          this.userId,
          entryId,
        ),
      this.changelogStmt("food_entry", entryId, now),
    ]);

    const updatedRow = await this.db
      .prepare("SELECT * FROM nutrition_food_entries WHERE user_id = ? AND id = ?")
      .bind(this.userId, entryId)
      .first<FoodEntryRow>();
    const dailyLog = await this.recomputeDay(row.log_date, { nowMs: now });
    return { entry: updatedRow ? rowToEntry(updatedRow) : null, dailyLog };
  }

  /** Resolves coexistence of legacy_manual_total and granular items on a date. */
  async resolveMergeAmbiguity(
    logDate: string,
    resolution: "keep_manual" | "add_items",
  ): Promise<DailyNutritionAggregate> {
    const now = Date.now();
    if (resolution === "keep_manual") {
      // Soft-delete granular items on that date so future recomputes stay clean
      const items = await this.db
        .prepare(
          "SELECT id FROM nutrition_food_entries WHERE user_id = ? AND log_date = ? AND entry_kind != 'legacy_manual_total' AND deleted_at_ms IS NULL",
        )
        .bind(this.userId, logDate)
        .all<{ id: string }>();
      if (items.results.length > 0) {
        await this.softDeleteEntries(items.results.map((r) => r.id));
      }
      return this.recomputeDay(logDate, { mergeResolution: "keep_manual", nowMs: now });
    }
    return this.recomputeDay(logDate, { mergeResolution: "add_items", nowMs: now });
  }

  async upsertUserFood(food: UserFoodRecord): Promise<UserFoodRecord> {
    const now = food.updatedAtMs || Date.now();
    const norm = normalizeRuFoodQuery(food.name);
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO user_foods (
            id, user_id, name, normalized_name, brand, barcode_ean, default_state,
            default_package_g, kcal_100, protein_100, fat_100, carbs_100, fiber_100,
            polyols_100, source_type, use_count, last_used_at_ms, revision, updated_at_ms, deleted_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            normalized_name = excluded.normalized_name,
            brand = excluded.brand,
            barcode_ean = excluded.barcode_ean,
            kcal_100 = excluded.kcal_100,
            protein_100 = excluded.protein_100,
            fat_100 = excluded.fat_100,
            carbs_100 = excluded.carbs_100,
            fiber_100 = excluded.fiber_100,
            polyols_100 = excluded.polyols_100,
            use_count = user_foods.use_count + 1,
            last_used_at_ms = excluded.last_used_at_ms,
            revision = user_foods.revision + 1,
            updated_at_ms = excluded.updated_at_ms,
            deleted_at_ms = excluded.deleted_at_ms
          WHERE excluded.updated_at_ms >= user_foods.updated_at_ms AND user_foods.user_id = excluded.user_id`,
        )
        .bind(
          food.id,
          this.userId,
          food.name,
          norm,
          food.brand,
          food.barcodeEan,
          food.defaultState,
          food.defaultPackageG,
          food.kcal100,
          food.protein100,
          food.fat100,
          food.carbs100,
          food.fiber100,
          food.polyols100,
          food.sourceType,
          food.useCount,
          food.lastUsedAtMs || now,
          food.revision,
          now,
          food.deletedAtMs,
        ),
      this.changelogStmt("user_food", food.id, now),
    ]);
    return { ...food, normalizedName: norm, updatedAtMs: now };
  }

  async searchUserFoods(query: string, limit = 5): Promise<UserFoodRecord[]> {
    const norm = normalizeRuFoodQuery(query);
    if (!norm) return [];
    const res = await this.db
      .prepare(
        `SELECT * FROM user_foods
         WHERE user_id = ? AND deleted_at_ms IS NULL AND normalized_name LIKE ?
         ORDER BY use_count DESC, last_used_at_ms DESC LIMIT ?`,
      )
      .bind(this.userId, `%${norm}%`, limit)
      .all<Record<string, unknown>>();
    return res.results.map(mapUserFoodRow);
  }

  async upsertUserRecipe(recipe: UserRecipeRecord): Promise<UserRecipeRecord> {
    const now = recipe.updatedAtMs || Date.now();
    const norm = normalizeRuFoodQuery(recipe.name);
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO user_recipes (
            id, user_id, name, normalized_name, total_raw_grams, cooked_weight_grams,
            servings_count, kcal_total, protein_total, fat_total, carbs_total, fiber_total,
            ingredients_json, revision, updated_at_ms, deleted_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            normalized_name = excluded.normalized_name,
            total_raw_grams = excluded.total_raw_grams,
            cooked_weight_grams = excluded.cooked_weight_grams,
            servings_count = excluded.servings_count,
            kcal_total = excluded.kcal_total,
            protein_total = excluded.protein_total,
            fat_total = excluded.fat_total,
            carbs_total = excluded.carbs_total,
            fiber_total = excluded.fiber_total,
            ingredients_json = excluded.ingredients_json,
            revision = user_recipes.revision + 1,
            updated_at_ms = excluded.updated_at_ms,
            deleted_at_ms = excluded.deleted_at_ms
          WHERE excluded.updated_at_ms >= user_recipes.updated_at_ms AND user_recipes.user_id = excluded.user_id`,
        )
        .bind(
          recipe.id,
          this.userId,
          recipe.name,
          norm,
          recipe.totalRawGrams,
          recipe.cookedWeightGrams,
          recipe.servingsCount,
          recipe.kcalTotal,
          recipe.proteinTotal,
          recipe.fatTotal,
          recipe.carbsTotal,
          recipe.fiberTotal,
          recipe.ingredientsJson,
          recipe.revision,
          now,
          recipe.deletedAtMs,
        ),
      this.changelogStmt("user_recipe", recipe.id, now),
    ]);
    return { ...recipe, normalizedName: norm, updatedAtMs: now };
  }

  async searchUserRecipes(query: string, limit = 5): Promise<UserRecipeRecord[]> {
    const norm = normalizeRuFoodQuery(query);
    if (!norm) return [];
    const res = await this.db
      .prepare(
        `SELECT * FROM user_recipes
         WHERE user_id = ? AND deleted_at_ms IS NULL AND normalized_name LIKE ?
         ORDER BY updated_at_ms DESC LIMIT ?`,
      )
      .bind(this.userId, `%${norm}%`, limit)
      .all<Record<string, unknown>>();
    return res.results.map(mapUserRecipeRow);
  }

  /** Incremental keyset pull from nutrition_sync_changelog (never uses OFFSET). */
  async pull(afterSeq = 0, limit = 200): Promise<{
    cursor: number;
    hasMore: boolean;
    entries: FoodEntry[];
    userFoods: UserFoodRecord[];
    userRecipes: UserRecipeRecord[];
    dailyLogs: DailyNutritionAggregate[];
  }> {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const changes = await this.db
      .prepare(
        `SELECT seq, entity_type, entity_id FROM nutrition_sync_changelog
         WHERE user_id = ? AND seq > ?
         ORDER BY seq ASC LIMIT ?`,
      )
      .bind(this.userId, afterSeq, safeLimit)
      .all<{ seq: number; entity_type: string; entity_id: string }>();

    const rows = changes.results;
    const cursor = rows.length > 0 ? rows[rows.length - 1].seq : afterSeq;
    const entryIds = new Set<string>();
    const foodIds = new Set<string>();
    const recipeIds = new Set<string>();
    const dayDates = new Set<string>();

    for (const r of rows) {
      if (r.entity_type === "food_entry") entryIds.add(r.entity_id);
      else if (r.entity_type === "user_food") foodIds.add(r.entity_id);
      else if (r.entity_type === "user_recipe") recipeIds.add(r.entity_id);
      else if (r.entity_type === "daily_log") dayDates.add(r.entity_id);
    }

    const fetchByIds = async <T>(table: string, col: string, ids: Set<string>): Promise<T[]> => {
      const list = [...ids];
      if (list.length === 0) return [];
      const out: T[] = [];
      for (let i = 0; i < list.length; i += 40) {
        const chunk = list.slice(i, i + 40);
        const ph = chunk.map(() => "?").join(",");
        const res = await this.db
          .prepare(`SELECT * FROM ${table} WHERE user_id = ? AND ${col} IN (${ph})`)
          .bind(this.userId, ...chunk)
          .all<T>();
        out.push(...res.results);
      }
      return out;
    };

    const entries = (await fetchByIds<FoodEntryRow>("nutrition_food_entries", "id", entryIds)).map(rowToEntry);
    const userFoods = (await fetchByIds<Record<string, unknown>>("user_foods", "id", foodIds)).map(mapUserFoodRow);
    const userRecipes = (await fetchByIds<Record<string, unknown>>("user_recipes", "id", recipeIds)).map(mapUserRecipeRow);
    const dailyLogs = (await fetchByIds<DailyLogAggRow>("daily_nutrition_logs", "log_date", dayDates)).map((r) =>
      rowToDailyAgg(this.userId, r),
    );

    return {
      cursor,
      hasMore: rows.length === safeLimit,
      entries,
      userFoods,
      userRecipes,
      dailyLogs,
    };
  }

  /** Idempotent LWW push batch (chunks <=30 entries to respect D1 100-param limit). */
  async push(payload: {
    entries?: readonly FoodEntry[];
    userFoods?: readonly UserFoodRecord[];
    userRecipes?: readonly UserRecipeRecord[];
  }): Promise<{
    cursor: number;
    appliedEntries: number;
    dailyLogs: DailyNutritionAggregate[];
    mergePrompts: DailyNutritionAggregate[];
  }> {
    const affectedDates = new Set<string>();
    const incomingEntries = (payload.entries ?? []).slice(0, 100);
    let appliedEntries = 0;

    for (const e of incomingEntries) {
      const existing = await this.db
        .prepare("SELECT updated_at_ms, client_mutation_id FROM nutrition_food_entries WHERE id = ? AND user_id = ?")
        .bind(e.id, this.userId)
        .first<{ updated_at_ms: number; client_mutation_id: string | null }>();

      if (existing && existing.updated_at_ms > e.updatedAtMs) {
        continue; // Server copy is newer (LWW)
      }
      if (existing && existing.updated_at_ms === e.updatedAtMs && existing.client_mutation_id === (e.clientMutationId ?? null)) {
        continue; // Exact replay
      }

      const now = e.updatedAtMs || Date.now();
      await this.db.batch([
        this.db
          .prepare(
            `INSERT INTO nutrition_food_entries (
              id, user_id, log_date, meal_slot, local_time_hhmm, tz_offset_min,
              food_ref_type, food_ref_id, display_name, grams, weight_state,
              yield_factor_applied, kcal, protein_g, fat_g, carbs_g, fiber_g,
              polyols_g, alcohol_g, source_type, confidence, sigma_kcal, rho_intra,
              input_channel, entry_kind, telegram_chat_id, telegram_message_id,
              bot_card_message_id, client_mutation_id, revision, created_at_ms,
              updated_at_ms, deleted_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              log_date = excluded.log_date,
              meal_slot = excluded.meal_slot,
              display_name = excluded.display_name,
              grams = excluded.grams,
              weight_state = excluded.weight_state,
              yield_factor_applied = excluded.yield_factor_applied,
              kcal = excluded.kcal,
              protein_g = excluded.protein_g,
              fat_g = excluded.fat_g,
              carbs_g = excluded.carbs_g,
              fiber_g = excluded.fiber_g,
              polyols_g = excluded.polyols_g,
              alcohol_g = excluded.alcohol_g,
              source_type = excluded.source_type,
              confidence = excluded.confidence,
              sigma_kcal = excluded.sigma_kcal,
              rho_intra = excluded.rho_intra,
              revision = nutrition_food_entries.revision + 1,
              updated_at_ms = excluded.updated_at_ms,
              deleted_at_ms = excluded.deleted_at_ms
            WHERE nutrition_food_entries.user_id = excluded.user_id`,
          )
          .bind(
            e.id,
            this.userId,
            e.logDate,
            e.mealSlot,
            e.localTimeHhmm,
            e.tzOffsetMin,
            e.foodRefType,
            e.foodRefId,
            e.displayName,
            e.grams,
            e.weightState,
            e.yieldFactorApplied,
            e.macros.kcal,
            e.macros.proteinG,
            e.macros.fatG,
            e.macros.carbsG,
            e.macros.fiberG ?? 0,
            e.macros.polyolsG ?? 0,
            e.macros.alcoholG ?? 0,
            e.sourceType,
            e.confidence,
            e.sigmaKcal,
            e.rhoIntra,
            e.inputChannel,
            e.entryKind,
            e.telegramChatId,
            e.telegramMessageId,
            e.botCardMessageId,
            e.clientMutationId ?? null,
            e.revision ?? 1,
            now,
            now,
            e.deletedAtMs,
          ),
        this.changelogStmt("food_entry", e.id, now),
      ]);
      appliedEntries++;
      affectedDates.add(e.logDate);
    }

    for (const f of (payload.userFoods ?? []).slice(0, 30)) {
      await this.upsertUserFood(f);
    }
    for (const r of (payload.userRecipes ?? []).slice(0, 20)) {
      await this.upsertUserRecipe(r);
    }

    const dailyLogs: DailyNutritionAggregate[] = [];
    const mergePrompts: DailyNutritionAggregate[] = [];
    for (const date of affectedDates) {
      const agg = await this.recomputeDay(date);
      dailyLogs.push(agg);
      if (agg.hasMergeAmbiguity) mergePrompts.push(agg);
    }

    const latest = await this.db
      .prepare("SELECT MAX(seq) AS seq FROM nutrition_sync_changelog WHERE user_id = ?")
      .bind(this.userId)
      .first<{ seq: number | null }>();

    return {
      cursor: latest?.seq ?? 0,
      appliedEntries,
      dailyLogs,
      mergePrompts,
    };
  }
}

function mapUserFoodRow(r: Record<string, unknown>): UserFoodRecord {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    name: String(r.name),
    normalizedName: String(r.normalized_name),
    brand: r.brand === null ? null : String(r.brand),
    barcodeEan: r.barcode_ean === null ? null : String(r.barcode_ean),
    defaultState: (r.default_state as WeightState) ?? "as_packaged",
    defaultPackageG: r.default_package_g === null ? null : Number(r.default_package_g),
    kcal100: Number(r.kcal_100),
    protein100: Number(r.protein_100),
    fat100: Number(r.fat_100),
    carbs100: Number(r.carbs_100),
    fiber100: Number(r.fiber_100 ?? 0),
    polyols100: Number(r.polyols_100 ?? 0),
    sourceType: (r.source_type as NutritionSourceType) ?? "label_ocr",
    useCount: Number(r.use_count ?? 1),
    lastUsedAtMs: Number(r.last_used_at_ms ?? 0),
    revision: Number(r.revision ?? 1),
    updatedAtMs: Number(r.updated_at_ms ?? 0),
    deletedAtMs: r.deleted_at_ms === null ? null : Number(r.deleted_at_ms),
  };
}

function mapUserRecipeRow(r: Record<string, unknown>): UserRecipeRecord {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    name: String(r.name),
    normalizedName: String(r.normalized_name),
    totalRawGrams: Number(r.total_raw_grams),
    cookedWeightGrams: r.cooked_weight_grams === null ? null : Number(r.cooked_weight_grams),
    servingsCount: r.servings_count === null ? null : Number(r.servings_count),
    kcalTotal: Number(r.kcal_total),
    proteinTotal: Number(r.protein_total),
    fatTotal: Number(r.fat_total),
    carbsTotal: Number(r.carbs_total),
    fiberTotal: Number(r.fiber_total ?? 0),
    ingredientsJson: String(r.ingredients_json ?? "[]"),
    revision: Number(r.revision ?? 1),
    updatedAtMs: Number(r.updated_at_ms ?? 0),
    deletedAtMs: r.deleted_at_ms === null ? null : Number(r.deleted_at_ms),
  };
}
