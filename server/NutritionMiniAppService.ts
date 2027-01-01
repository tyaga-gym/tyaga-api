// Full-featured backend service for the Tyaga Telegram Mini App (/tg-miniapp).
// Acyclic dependency boundary: imports only @tyaga-app/core/*, env, FoodAiPipeline,
// FoodCatalogService, and NutritionSyncV2Repository.

import {
  AdaptiveTdeeEstimator,
  MacroPeriodizer,
  NutritionPhaseController,
  type DailyNutritionLog,
  type DupDayType,
  type GoalMode,
  type NeatLevel,
  type NutritionProfile,
} from "@tyaga-app/core/domain/AdaptiveNutritionEngine";
import {
  resolveCookingState,
  splitFoodSegments,
} from "@tyaga-app/core/domain/FoodTextParser";
import {
  classifyTrainingDayFromWorkouts,
  localClockInTimeZone,
} from "@tyaga-app/core/domain/NutritionAggregation";
import {
  buildEntryMacrosAndUncertainty,
  validateGs1Barcode,
  verifyNutritionItem,
  type DailyNutritionAggregate,
  type DayCompletionStatus,
  type FoodEntry,
  type MealSlot,
  type NutritionSourceType,
} from "@tyaga-app/core/domain/NutritionVerifier";
import { addCalendarDays, isCalendarDate } from "@tyaga-app/core/lib/calendar";
import type { Workout } from "@tyaga-app/core/lib/types";
import type { Env } from "./env";
import { anonymizeUserHash, FoodAiPipeline } from "./FoodAiPipeline";
import { FoodCatalogService } from "./FoodCatalogService";
import { NutritionSyncV2Repository } from "./NutritionSyncV2Repository";
import { InputError } from "./validation";

const MAX_PHOTO_BYTES = 400_000;
const VALID_GOALS = new Set<GoalMode>(["lean_bulk", "recomp", "maintenance", "mini_cut", "cut"]);
const VALID_NEAT = new Set<NeatLevel>(["sedentary", "light", "moderate", "active", "very_active"]);
const VALID_SLOTS = new Set<MealSlot>([
  "breakfast",
  "lunch",
  "dinner",
  "snack",
  "pre_workout",
  "post_workout",
  "other",
]);
const VALID_DAY_STATUS = new Set<DayCompletionStatus>([
  "open",
  "closed_explicit",
  "closed_auto",
  "incomplete_explicit",
  "incomplete_auto",
]);

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const cleaned = b64.includes(",") ? b64.slice(b64.indexOf(",") + 1) : b64;
  const binary = atob(cleaned.replace(/\s+/g, ""));
  if (binary.length > MAX_PHOTO_BYTES) {
    throw new InputError("Фото слишком большое (макс. 400 КБ после сжатия).");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

interface LoadedAccount {
  timeZone: string;
  profile: NutritionProfile;
  goalMode: GoalMode;
  targetKcal: number;
  bmrKcal: number;
  ffmKg: number;
  creatineStartDate: string | null;
  creatineStopDate: string | null;
}

async function loadAccount(db: D1Database, userId: string): Promise<LoadedAccount> {
  const acc = await db
    .prepare("SELECT time_zone, body_mass_kg FROM accounts WHERE id = ?")
    .bind(userId)
    .first<{ time_zone: string; body_mass_kg: number | null }>();
  const np = await db
    .prepare("SELECT * FROM nutrition_profiles WHERE user_id = ?")
    .bind(userId)
    .first<Record<string, unknown>>();

  const timeZone = acc?.time_zone || "Europe/Moscow";
  const weightKg = Number(np?.baseline_weight_kg ?? acc?.body_mass_kg ?? 80);
  const profile: NutritionProfile = {
    sex: (np?.sex as NutritionProfile["sex"]) ?? "male",
    ageYears: Number(np?.age_years ?? 28),
    heightCm: Number(np?.height_cm ?? 178),
    weightKg,
    bodyFatPct: np?.body_fat_pct === null || np?.body_fat_pct === undefined ? null : Number(np.body_fat_pct),
    ffmFormula: (np?.ffm_formula as NutritionProfile["ffmFormula"]) ?? "janmahasatian",
    neatLevel: (np?.neat_level as NutritionProfile["neatLevel"]) ?? "moderate",
    weeklyTrainingSessions: Number(np?.weekly_training_sessions ?? 4),
    trainingLevel: (np?.training_level as NutritionProfile["trainingLevel"]) ?? "intermediate",
    longLevers: Number(np?.long_levers ?? 0) === 1,
  };
  const goalMode = (np?.goal_mode as GoalMode) ?? "maintenance";
  const prior = new AdaptiveTdeeEstimator().estimatePriorTdee(profile);
  const targetKcal = Math.round(Number(np?.current_target_kcal ?? prior.priorTdeeKcal));
  return {
    timeZone,
    profile,
    goalMode,
    targetKcal,
    bmrKcal: prior.bmrKcal,
    ffmKg: prior.ffmKg,
    creatineStartDate: np?.creatine_start_date ? String(np.creatine_start_date) : null,
    creatineStopDate: np?.creatine_stop_date ? String(np.creatine_stop_date) : null,
  };
}

async function resolveDayType(db: D1Database, userId: string, dateIso: string): Promise<DupDayType> {
  const rows = await db
    .prepare("SELECT payload FROM workouts WHERE owner_id = ? AND date = ?")
    .bind(userId, dateIso)
    .all<{ payload: string }>()
    .catch(() => ({ results: [] as Array<{ payload: string }> }));
  const workouts = rows.results.map((r) => JSON.parse(r.payload) as Workout);
  return classifyTrainingDayFromWorkouts(dateIso, workouts, [], false);
}

async function loadWeighIns(db: D1Database, userId: string) {
  const rows = await db
    .prepare(
      "SELECT payload FROM bodyweight_documents WHERE owner_id = ? AND doc_key LIKE 'weight:%' AND deleted = 0 ORDER BY doc_key ASC",
    )
    .bind(userId)
    .all<{ payload: string }>()
    .catch(() => ({ results: [] as Array<{ payload: string }> }));
  return rows.results
    .map((r) => {
      try {
        const p = JSON.parse(r.payload) as { date?: string; weightKg?: number };
        if (p.date && isCalendarDate(p.date) && typeof p.weightKg === "number" && p.weightKg > 0) {
          return { date: p.date, weightKg: p.weightKg };
        }
      } catch {
        // Ignore malformed row
      }
      return null;
    })
    .filter((v): v is { date: string; weightKg: number } => v !== null)
    .sort((a, b) => a.date.localeCompare(b.date));
}

export class NutritionMiniAppService {
  constructor(
    private readonly env: Env,
    private readonly userId: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private get syncRepo() {
    return new NutritionSyncV2Repository(this.env.DB, this.userId);
  }

  private get catalog() {
    return new FoodCatalogService(this.env.CATALOG_DB, this.fetchImpl);
  }

  private get ai() {
    return new FoodAiPipeline(this.env, this.fetchImpl);
  }

  async getDashboard(requestedDate?: string) {
    const acc = await loadAccount(this.env.DB, this.userId);
    const nowMs = Date.now();
    const clock = localClockInTimeZone(nowMs, acc.timeZone);
    const date = requestedDate && isCalendarDate(requestedDate) ? requestedDate : clock.dateIso;

    const [entries, existingAgg, recentFoodsRaw, trainingDayType, weighIns, logRows] = await Promise.all([
      this.syncRepo.listDayEntries(date),
      this.syncRepo.getDailyAggregate(date),
      this.syncRepo.listRecentFrequentFoods(12),
      resolveDayType(this.env.DB, this.userId, date),
      loadWeighIns(this.env.DB, this.userId),
      this.env.DB.prepare(
        `SELECT log_date, calories_kcal, protein_g, fat_g, carbs_g, day_type, partial_log, day_closed,
                day_status, var_rand_day, sd_corr_day, photo_kcal_share
         FROM daily_nutrition_logs
         WHERE user_id = ? AND deleted_at_ms IS NULL
         ORDER BY log_date ASC`,
      )
        .bind(this.userId)
        .all<{
          log_date: string;
          calories_kcal: number;
          protein_g: number | null;
          fat_g: number | null;
          carbs_g: number | null;
          day_type: DupDayType;
          partial_log: number;
          day_closed: number;
          day_status: DailyNutritionLog["dayStatus"];
          var_rand_day: number;
          sd_corr_day: number;
          photo_kcal_share: number;
        }>(),
    ]);

    const dailyLog: DailyNutritionAggregate | null =
      existingAgg ??
      (entries.length > 0 ? await this.syncRepo.recomputeDay(date, { trainingDayType, nowMs }) : null);

    const logs: DailyNutritionLog[] = logRows.results.map((r) => ({
      date: r.log_date,
      caloriesKcal: r.calories_kcal,
      proteinG: r.protein_g ?? undefined,
      fatG: r.fat_g ?? undefined,
      carbsG: r.carbs_g ?? undefined,
      dayType: r.day_type,
      partialLog: r.partial_log === 1,
      dayClosed: r.day_closed === 1,
      dayStatus: r.day_status,
      varRandDay: r.var_rand_day,
      sdCorrDay: r.sd_corr_day,
      photoKcalShare: r.photo_kcal_share,
    }));

    const tdee = new AdaptiveTdeeEstimator().estimateTdee(
      acc.profile,
      weighIns,
      logs,
      acc.goalMode,
      clock.dateIso,
      acc.creatineStartDate,
      acc.creatineStopDate,
    );
    const checkIn = new NutritionPhaseController().computeWeeklyCheckIn(tdee, acc.profile, acc.goalMode, {
      previousTargetKcal: acc.targetKcal,
    });
    const macroTargets = new MacroPeriodizer().allocateDailyMacros(
      acc.targetKcal,
      tdee.trendWeightKg || acc.profile.weightKg,
      acc.ffmKg,
      acc.profile.sex,
      acc.goalMode,
      trainingDayType,
    );

    const last7Days: Array<{ date: string; kcal: number; proteinG: number; dayStatus: string }> = [];
    const byDate = new Map(logs.map((l) => [l.date, l]));
    for (let i = 6; i >= 0; i--) {
      const d = addCalendarDays(date, -i);
      const l = byDate.get(d);
      last7Days.push({
        date: d,
        kcal: Math.round(l?.caloriesKcal ?? 0),
        proteinG: Math.round(l?.proteinG ?? 0),
        dayStatus: l?.dayStatus ?? "open",
      });
    }

    return {
      date,
      today: clock.dateIso,
      timeZone: acc.timeZone,
      trainingDayType,
      targetKcal: acc.targetKcal,
      macroTargets,
      dailyLog,
      entries,
      recentFoods: recentFoodsRaw.map((f) => ({
        name: f.name,
        count: f.count,
        entry: f.lastEntry,
      })),
      profile: {
        ...acc.profile,
        goalMode: acc.goalMode,
        currentTargetKcal: acc.targetKcal,
        creatineStartDate: acc.creatineStartDate,
        creatineStopDate: acc.creatineStopDate,
      },
      tdee: {
        mode: tdee.mode,
        status: tdee.status,
        priorTdeeKcal: Math.round(tdee.priorTdeeKcal),
        adaptiveTdeeKcal: Math.round(tdee.adaptiveTdeeKcal),
        uncertaintySdKcal: tdee.uncertaintySdKcal ? Math.round(tdee.uncertaintySdKcal) : null,
        confidence: tdee.confidence,
        trendWeightKg: tdee.trendWeightKg,
        metabolicTrendWeightKg: tdee.metabolicTrendWeightKg,
        rateKgPerWeek: tdee.rateKgPerWeek,
        ratePctPerWeek: tdee.ratePctPerWeek,
        trendSeries: tdee.trendSeries.slice(-28),
      },
      checkIn,
      recentWeights: weighIns.slice(-28),
      last7Days,
    };
  }

  async quickLogText(input: { text: string; date?: string; mealSlot?: MealSlot }) {
    const rawText = input.text.trim();
    if (!rawText) throw new InputError("Введи название продукта или блюда.");

    const acc = await loadAccount(this.env.DB, this.userId);
    const nowMs = Date.now();
    const clock = localClockInTimeZone(nowMs, acc.timeZone);
    const logDate = input.date && isCalendarDate(input.date) ? input.date : clock.dateIso;
    const trainingDayType = await resolveDayType(this.env.DB, this.userId, logDate);
    const preferredSlot = input.mealSlot && VALID_SLOTS.has(input.mealSlot) ? input.mealSlot : undefined;

    const segments = splitFoodSegments(rawText, logDate, clock.hour);
    const entries: FoodEntry[] = [];
    const unresolved: string[] = [];

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const best = (await this.catalog.searchLocal(seg.query, this.syncRepo, 1))[0];
      if (!best || best.matchScore < 0.5 || seg.grams === null) {
        unresolved.push(seg.rawSegment);
        continue;
      }
      const stateRes = resolveCookingState(seg.rawSegment, best.category, seg.grams);
      const sourceType: NutritionSourceType =
        best.sourceLayer === "L1_recipe"
          ? "homemade_recipe"
          : seg.unitLabel === "г" || seg.unitLabel === "мл"
            ? "weighed_db"
            : "text_portion_est";
      const v = verifyNutritionItem({
        macrosPer100g: best.macrosPer100g,
        portionGrams: seg.grams,
        sourceType,
        originKind: "catalog",
        category: best.category,
        weightState: stateRes.state,
      });
      if (v.status === "REJECT") continue;
      const calc = buildEntryMacrosAndUncertainty(
        v.normalizedMacrosPer100g,
        seg.grams,
        sourceType,
        v.adjustedCv,
        v.adjustedConfidence,
      );
      entries.push({
        id: crypto.randomUUID(),
        userId: this.userId,
        logDate,
        mealSlot: preferredSlot ?? seg.mealSlot,
        localTimeHhmm: clock.hhmm,
        tzOffsetMin: clock.tzOffsetMin,
        foodRefType:
          best.sourceLayer === "L1_user"
            ? "user_food"
            : best.sourceLayer === "L1_recipe"
              ? "user_recipe"
              : best.sourceLayer === "L3_off_cache"
                ? "off_cache"
                : "catalog",
        foodRefId: best.refId,
        displayName: best.canonicalName,
        grams: seg.grams,
        weightState: stateRes.state,
        yieldFactorApplied: best.yieldFactorDefault,
        macros: calc.macros,
        sourceType,
        confidence: calc.confidence,
        sigmaKcal: calc.sigmaKcal,
        rhoIntra: calc.rhoIntra,
        inputChannel: "mini_app",
        entryKind: "item",
        telegramChatId: null,
        telegramMessageId: null,
        botCardMessageId: null,
        clientMutationId: `miniapp:${nowMs}:${i}`,
        revision: 1,
        updatedAtMs: nowMs,
        deletedAtMs: null,
      });
    }

    let usedAi = false;
    if (
      unresolved.length > 0 &&
      (this.env.GEMINI_API_KEY || this.env.OPENAI_API_KEY || this.env.LIQUID_API_KEY || this.env.AI)
    ) {
      usedAi = true;
      const userHash = await anonymizeUserHash(this.userId);
      const aiRes = await this.ai.decomposeFoodText(unresolved.join(", "), userHash, {
        mealSlot: preferredSlot ?? segments[0]?.mealSlot,
      });
      if (aiRes) {
        for (let j = 0; j < aiRes.items.length; j++) {
          const it = aiRes.items[j];
          const l2 = (await this.catalog.searchLocal(it.name, this.syncRepo, 1))[0];
          const base = l2?.macrosPer100g ?? it.fallbackPer100g;
          if (!base) continue;
          const sourceType: NutritionSourceType = l2 ? "text_portion_est" : "llm_fallback_est";
          const v = verifyNutritionItem({
            macrosPer100g: base,
            portionGrams: it.grams,
            sourceType,
            originKind: "llm",
            category: it.category ?? l2?.category,
          });
          if (v.status === "REJECT") continue;
          const calc = buildEntryMacrosAndUncertainty(
            v.normalizedMacrosPer100g,
            it.grams,
            sourceType,
            v.adjustedCv,
            v.adjustedConfidence,
          );
          entries.push({
            id: crypto.randomUUID(),
            userId: this.userId,
            logDate,
            mealSlot: preferredSlot ?? segments[0]?.mealSlot ?? "other",
            localTimeHhmm: clock.hhmm,
            tzOffsetMin: clock.tzOffsetMin,
            foodRefType: l2 ? "catalog" : "ad_hoc",
            foodRefId: l2?.refId ?? null,
            displayName: l2?.canonicalName ?? it.name,
            grams: it.grams,
            weightState: it.state,
            yieldFactorApplied: l2?.yieldFactorDefault ?? 1,
            macros: calc.macros,
            sourceType,
            confidence: calc.confidence,
            sigmaKcal: calc.sigmaKcal,
            rhoIntra: calc.rhoIntra,
            inputChannel: "mini_app",
            entryKind: "item",
            telegramChatId: null,
            telegramMessageId: null,
            botCardMessageId: null,
            clientMutationId: `miniapp:${nowMs}:ai:${j}`,
            revision: 1,
            updatedAtMs: nowMs,
            deletedAtMs: null,
          });
        }
      }
    }

    if (entries.length === 0) {
      throw new InputError("Не удалось распознать блюдо — укажи граммовку (например: «200г гречки вареной»).");
    }

    const { dailyLogs } = await this.syncRepo.insertEntries(entries, trainingDayType);
    return { entries, dailyLog: dailyLogs[0] ?? null, usedAi };
  }

  async photoLog(input: {
    imageBase64: string;
    mimeType?: string;
    caption?: string;
    date?: string;
    mealSlot?: MealSlot;
  }) {
    const bytes = base64ToArrayBuffer(input.imageBase64);
    const mimeType = input.mimeType === "image/png" || input.mimeType === "image/webp" ? input.mimeType : "image/jpeg";
    const acc = await loadAccount(this.env.DB, this.userId);
    const nowMs = Date.now();
    const clock = localClockInTimeZone(nowMs, acc.timeZone);
    const logDate = input.date && isCalendarDate(input.date) ? input.date : clock.dateIso;
    const trainingDayType = await resolveDayType(this.env.DB, this.userId, logDate);
    const mealSlot: MealSlot = input.mealSlot && VALID_SLOTS.has(input.mealSlot) ? input.mealSlot : "snack";

    const userHash = await anonymizeUserHash(this.userId);
    const parsed = await this.ai.analyzeFoodPhoto(bytes, mimeType, input.caption, userHash);
    if (!parsed || parsed.imageKind === "not_food") {
      return {
        imageKind: "not_food" as const,
        entries: [] as FoodEntry[],
        dailyLog: await this.syncRepo.getDailyAggregate(logDate),
        message: "На фото не распознана еда или этикетка. Попробуй ближе и при хорошем свете.",
      };
    }

    const entries: FoodEntry[] = [];
    if (parsed.imageKind === "barcode_only" && parsed.barcodeEan) {
      const gs1 = validateGs1Barcode(parsed.barcodeEan);
      if (gs1.valid) {
        const lookup = await this.catalog.lookupBarcode(gs1.normalized, this.syncRepo);
        if (lookup.match) {
          const grams = lookup.match.defaultPackageGrams ?? 100;
          const calc = buildEntryMacrosAndUncertainty(lookup.match.macrosPer100g, grams, "verified_barcode");
          entries.push({
            id: crypto.randomUUID(),
            userId: this.userId,
            logDate,
            mealSlot,
            localTimeHhmm: clock.hhmm,
            tzOffsetMin: clock.tzOffsetMin,
            foodRefType: lookup.match.sourceLayer === "L3_off_cache" ? "off_cache" : lookup.match.sourceLayer === "L1_user" ? "user_food" : "catalog",
            foodRefId: lookup.match.refId,
            displayName: lookup.match.canonicalName,
            grams,
            weightState: "as_packaged",
            yieldFactorApplied: 1,
            macros: calc.macros,
            sourceType: "verified_barcode",
            confidence: calc.confidence,
            sigmaKcal: calc.sigmaKcal,
            rhoIntra: calc.rhoIntra,
            inputChannel: "mini_app",
            entryKind: "item",
            telegramChatId: null,
            telegramMessageId: null,
            botCardMessageId: null,
            clientMutationId: `miniapp:ean:${nowMs}`,
            revision: 1,
            updatedAtMs: nowMs,
            deletedAtMs: null,
          });
        }
      }
    } else if (parsed.imageKind === "nutrition_label" && parsed.labelData) {
      const ld = parsed.labelData;
      const grams = ld.packageGrams ?? 100;
      const v = verifyNutritionItem({
        macrosPer100g: ld.per100g,
        portionGrams: grams,
        sourceType: "label_ocr",
        originKind: "label",
        barcodeEan: parsed.barcodeEan,
      });
      if (v.status !== "REJECT") {
        const foodId = crypto.randomUUID();
        await this.syncRepo.upsertUserFood({
          id: foodId,
          userId: this.userId,
          name: ld.nameRu,
          normalizedName: ld.nameRu.toLowerCase(),
          brand: ld.brand ?? null,
          barcodeEan: parsed.barcodeEan ?? null,
          defaultState: "as_packaged",
          defaultPackageG: ld.packageGrams ?? null,
          kcal100: v.normalizedMacrosPer100g.kcal,
          protein100: v.normalizedMacrosPer100g.proteinG,
          fat100: v.normalizedMacrosPer100g.fatG,
          carbs100: v.normalizedMacrosPer100g.carbsG,
          fiber100: v.normalizedMacrosPer100g.fiberG,
          polyols100: v.normalizedMacrosPer100g.polyolsG,
          sourceType: "label_ocr",
          useCount: 1,
          lastUsedAtMs: nowMs,
          revision: 1,
          updatedAtMs: nowMs,
          deletedAtMs: null,
        });
        const calc = buildEntryMacrosAndUncertainty(v.normalizedMacrosPer100g, grams, "label_ocr", v.adjustedCv, v.adjustedConfidence);
        entries.push({
          id: crypto.randomUUID(),
          userId: this.userId,
          logDate,
          mealSlot,
          localTimeHhmm: clock.hhmm,
          tzOffsetMin: clock.tzOffsetMin,
          foodRefType: "user_food",
          foodRefId: foodId,
          displayName: ld.nameRu,
          grams,
          weightState: "as_packaged",
          yieldFactorApplied: 1,
          macros: calc.macros,
          sourceType: "label_ocr",
          confidence: calc.confidence,
          sigmaKcal: calc.sigmaKcal,
          rhoIntra: calc.rhoIntra,
          inputChannel: "mini_app",
          entryKind: "item",
          telegramChatId: null,
          telegramMessageId: null,
          botCardMessageId: null,
          clientMutationId: `miniapp:lbl:${nowMs}`,
          revision: 1,
          updatedAtMs: nowMs,
          deletedAtMs: null,
        });
      }
    } else {
      for (let i = 0; i < parsed.items.length; i++) {
        const it = parsed.items[i];
        const best = (await this.catalog.searchLocal(it.name, this.syncRepo, 1))[0];
        const base = best?.macrosPer100g ?? it.fallbackPer100g;
        if (!base) continue;
        const sourceType: NutritionSourceType = best ? "photo_plate" : "llm_fallback_est";
        const v = verifyNutritionItem({
          macrosPer100g: base,
          portionGrams: it.grams,
          sourceType,
          originKind: "llm",
          category: it.category ?? best?.category,
          photoNeedsHiddenFatAudit: parsed.needsHiddenFatAudit,
          hasHiddenFatsLogged: parsed.hiddenFatsLogged,
        });
        if (v.status === "REJECT") continue;
        const calc = buildEntryMacrosAndUncertainty(v.normalizedMacrosPer100g, it.grams, sourceType, v.adjustedCv, v.adjustedConfidence);
        entries.push({
          id: crypto.randomUUID(),
          userId: this.userId,
          logDate,
          mealSlot,
          localTimeHhmm: clock.hhmm,
          tzOffsetMin: clock.tzOffsetMin,
          foodRefType: best ? (best.sourceLayer === "L1_user" ? "user_food" : best.sourceLayer === "L1_recipe" ? "user_recipe" : "catalog") : "ad_hoc",
          foodRefId: best?.refId ?? null,
          displayName: it.isHiddenFat ? `${it.name} (оценка)` : (best?.canonicalName ?? it.name),
          grams: it.grams,
          weightState: it.state,
          yieldFactorApplied: best?.yieldFactorDefault ?? 1,
          macros: calc.macros,
          sourceType,
          confidence: calc.confidence,
          sigmaKcal: calc.sigmaKcal,
          rhoIntra: calc.rhoIntra,
          inputChannel: "mini_app",
          entryKind: "item",
          telegramChatId: null,
          telegramMessageId: null,
          botCardMessageId: null,
          clientMutationId: `miniapp:photo:${nowMs}:${i}`,
          revision: 1,
          updatedAtMs: nowMs,
          deletedAtMs: null,
        });
      }
    }

    if (entries.length === 0) {
      return {
        imageKind: parsed.imageKind,
        entries: [] as FoodEntry[],
        dailyLog: await this.syncRepo.getDailyAggregate(logDate),
        message: "Не удалось уверенно определить граммовку — уточни текстом.",
      };
    }

    const { dailyLogs } = await this.syncRepo.insertEntries(entries, trainingDayType);
    return {
      imageKind: parsed.imageKind,
      entries,
      dailyLog: dailyLogs[0] ?? null,
      message: `Добавлено позиций: ${entries.length}`,
    };
  }

  async setDayStatus(date: string, status: DayCompletionStatus) {
    if (!isCalendarDate(date)) throw new InputError("Некорректная дата.");
    if (!VALID_DAY_STATUS.has(status)) throw new InputError("Некорректный статус дня.");
    const trainingDayType = await resolveDayType(this.env.DB, this.userId, date);
    const dailyLog = await this.syncRepo.recomputeDay(date, {
      explicitDayStatus: status,
      trainingDayType,
    });
    return { dailyLog };
  }

  async repeatYesterday(date: string, mealSlot?: MealSlot) {
    if (!isCalendarDate(date)) throw new InputError("Некорректная дата.");
    const prevDate = addCalendarDays(date, -1);
    const prevEntries = await this.syncRepo.listDayEntries(prevDate);
    const filtered = mealSlot && VALID_SLOTS.has(mealSlot)
      ? prevEntries.filter((e) => e.mealSlot === mealSlot)
      : prevEntries;
    if (filtered.length === 0) {
      throw new InputError(`За ${prevDate} нет записей для повтора.`);
    }
    const nowMs = Date.now();
    const trainingDayType = await resolveDayType(this.env.DB, this.userId, date);
    const clones: FoodEntry[] = filtered.map((e, i) => ({
      ...e,
      id: crypto.randomUUID(),
      logDate: date,
      inputChannel: "mini_app",
      telegramChatId: null,
      telegramMessageId: null,
      botCardMessageId: null,
      clientMutationId: `miniapp:rep:${nowMs}:${i}`,
      revision: 1,
      updatedAtMs: nowMs,
      deletedAtMs: null,
    }));
    const { dailyLogs } = await this.syncRepo.insertEntries(clones, trainingDayType);
    return { entries: clones, dailyLog: dailyLogs[0] ?? null };
  }

  async logWeight(input: { weightKg: number; date?: string; note?: string }) {
    if (!Number.isFinite(input.weightKg) || input.weightKg < 30 || input.weightKg > 300) {
      throw new InputError("Укажи вес от 30 до 300 кг.");
    }
    const acc = await loadAccount(this.env.DB, this.userId);
    const nowMs = Date.now();
    const clock = localClockInTimeZone(nowMs, acc.timeZone);
    const date = input.date && isCalendarDate(input.date) ? input.date : clock.dateIso;
    const rounded = Math.round(input.weightKg * 10) / 10;
    const docKey = `weight:${date}`;
    const docVal = {
      id: crypto.randomUUID(),
      date,
      weightKg: rounded,
      createdAt: nowMs,
      note: (input.note ?? "").slice(0, 120),
    };
    await this.env.DB.prepare(
      `INSERT INTO bodyweight_documents (owner_id, doc_key, payload, revision, mutation_id, updated_at, deleted)
       VALUES (?, ?, ?, 1, ?, ?, 0)
       ON CONFLICT(owner_id, doc_key) DO UPDATE SET
         payload = excluded.payload,
         revision = bodyweight_documents.revision + 1,
         mutation_id = excluded.mutation_id,
         updated_at = excluded.updated_at,
         deleted = 0`,
    )
      .bind(this.userId, docKey, JSON.stringify(docVal), crypto.randomUUID(), new Date(nowMs).toISOString())
      .run();

    const weighIns = await loadWeighIns(this.env.DB, this.userId);
    const series = new AdaptiveTdeeEstimator().computeTrendWeight(
      weighIns,
      acc.creatineStartDate,
      0.15,
      0.008,
      0.6,
      7,
      acc.creatineStopDate,
    );
    const latest = series[series.length - 1] ?? null;
    return { date, weightKg: rounded, latestTrend: latest, trendSeries: series.slice(-28) };
  }

  async updateProfile(patch: Record<string, unknown>) {
    const acc = await loadAccount(this.env.DB, this.userId);
    const nowMs = Date.now();
    const todayIso = localClockInTimeZone(nowMs, acc.timeZone).dateIso;

    const sex = patch.sex === "female" ? "female" : patch.sex === "male" ? "male" : acc.profile.sex;
    const ageYears =
      typeof patch.ageYears === "number" && Number.isFinite(patch.ageYears)
        ? Math.round(Math.max(14, Math.min(100, patch.ageYears)))
        : acc.profile.ageYears;
    const heightCm =
      typeof patch.heightCm === "number" && Number.isFinite(patch.heightCm)
        ? Math.round(Math.max(120, Math.min(240, patch.heightCm)) * 10) / 10
        : acc.profile.heightCm;
    const weightKg =
      typeof patch.weightKg === "number" && Number.isFinite(patch.weightKg)
        ? Math.round(Math.max(30, Math.min(300, patch.weightKg)) * 10) / 10
        : acc.profile.weightKg;
    const neatLevel: NeatLevel =
      typeof patch.neatLevel === "string" && VALID_NEAT.has(patch.neatLevel as NeatLevel)
        ? (patch.neatLevel as NeatLevel)
        : (acc.profile.neatLevel ?? "moderate");
    const weeklyTrainingSessions =
      typeof patch.weeklyTrainingSessions === "number" && Number.isFinite(patch.weeklyTrainingSessions)
        ? Math.round(Math.max(0, Math.min(14, patch.weeklyTrainingSessions)) * 4) / 4
        : acc.profile.weeklyTrainingSessions;
    const goalMode: GoalMode =
      typeof patch.goalMode === "string" && VALID_GOALS.has(patch.goalMode as GoalMode)
        ? (patch.goalMode as GoalMode)
        : acc.goalMode;
    const currentTargetKcal =
      patch.currentTargetKcal === null
        ? null
        : typeof patch.currentTargetKcal === "number" && Number.isFinite(patch.currentTargetKcal)
          ? Math.round(Math.max(1000, Math.min(7000, patch.currentTargetKcal)))
          : acc.targetKcal;
    const creatineStartDate =
      patch.creatineStartDate === null
        ? null
        : typeof patch.creatineStartDate === "string" && isCalendarDate(patch.creatineStartDate)
          ? patch.creatineStartDate
          : acc.creatineStartDate;
    const creatineStopDate =
      patch.creatineStopDate === null
        ? null
        : typeof patch.creatineStopDate === "string" && isCalendarDate(patch.creatineStopDate)
          ? patch.creatineStopDate
          : acc.creatineStopDate;

    await this.env.DB.prepare(
      `INSERT INTO nutrition_profiles (
        user_id, sex, age_years, height_cm, baseline_weight_kg, ffm_formula,
        neat_level, weekly_training_sessions, training_level, long_levers,
        goal_mode, phase_started_date, creatine_start_date, creatine_stop_date,
        carb_cycling_enabled, current_target_kcal, last_energy_status,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'unknown', ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        sex = excluded.sex,
        age_years = excluded.age_years,
        height_cm = excluded.height_cm,
        baseline_weight_kg = excluded.baseline_weight_kg,
        neat_level = excluded.neat_level,
        weekly_training_sessions = excluded.weekly_training_sessions,
        goal_mode = excluded.goal_mode,
        creatine_start_date = excluded.creatine_start_date,
        creatine_stop_date = excluded.creatine_stop_date,
        current_target_kcal = excluded.current_target_kcal,
        updated_at = excluded.updated_at`,
    )
      .bind(
        this.userId,
        sex,
        ageYears,
        heightCm,
        weightKg,
        acc.profile.ffmFormula,
        neatLevel,
        weeklyTrainingSessions,
        acc.profile.trainingLevel,
        acc.profile.longLevers ? 1 : 0,
        goalMode,
        todayIso,
        creatineStartDate,
        creatineStopDate,
        currentTargetKcal,
        nowMs,
        nowMs,
      )
      .run();

    return { ok: true };
  }
}
