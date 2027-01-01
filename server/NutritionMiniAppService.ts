// Full-featured backend service for the Tyaga Telegram Mini App (/tg-miniapp).
// Acyclic dependency boundary: imports only @tyaga-app/core/*, env, FoodAiPipeline,
// FoodCatalogService, and NutritionSyncV2Repository.

import {
  AdaptiveTdeeEstimator,
  MacroPeriodizer,
  NutritionPhaseController,
  PHASE_CONFIG,
  type DailyNutritionLog,
  type DupDayType,
  type GoalMode,
  type NeatLevel,
  type NutritionProfile,
} from "@tyaga-app/core/domain/AdaptiveNutritionEngine";
import {
  buildDynamicDayBudget,
  computeBodyAssessment,
  DAY_TYPE_META,
} from "@tyaga-app/core/domain/NutritionAnalyticsEngine";
import { StrengthTotal } from "@tyaga-app/core/domain/StrengthTotal";
import { SupplementsStore, type SupplementsState } from "@tyaga-app/core/domain/Supplements";
import { TrainingCalendar } from "@tyaga-app/core/domain/TrainingCalendar";
import { UserPreferences } from "@tyaga-app/core/domain/UserPreferences";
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
import type { Routine, Workout } from "@tyaga-app/core/lib/types";
import type { Env } from "./env";
import { anonymizeUserHash, FoodAiPipeline, hasTextAiProvider } from "./FoodAiPipeline";
import { FoodCatalogService } from "./FoodCatalogService";
import { NutritionSyncV2Repository } from "./NutritionSyncV2Repository";
import { PreferencesRepository } from "./PreferencesRepository";
import { InputError } from "./validation";

const MAX_PHOTO_BYTES = 400_000;
const VALID_GOALS = new Set<GoalMode>([
  "bulk",
  "lean_bulk",
  "recomp",
  "maintenance",
  "mild_cut",
  "mini_cut",
  "cut",
]);

function toLegacyGoalMode(goal: GoalMode): "lean_bulk" | "recomp" | "maintenance" | "mini_cut" | "cut" {
  if (goal === "bulk") return "lean_bulk";
  if (goal === "mild_cut") return "cut";
  return goal;
}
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

const VALID_DUP_DAY_TYPES = new Set<DupDayType>(["legs", "pull", "push", "rest", "deload"]);

/** Deterministic physiological target kcal for a given goalMode + profile using PHASE_CONFIG & RED-S floor. */
function computeGoalTargetKcal(
  profile: NutritionProfile,
  goalMode: GoalMode,
  baseTdeeKcal: number,
  bmrKcal: number,
  ffmKg: number,
  estimatedBfPct: number,
): number {
  const cfg = PHASE_CONFIG[goalMode];
  const level = profile.trainingLevel ?? "intermediate";
  const targetRatePct = cfg.ratePctByLevel[level];
  let rawGoalDelta = ((targetRatePct / 100) * profile.weightKg * cfg.kcalPerKg) / 7;
  if (goalMode === "recomp") {
    const bfCut = profile.sex === "male" ? 16.0 : 25.0;
    rawGoalDelta = estimatedBfPct > bfCut ? -150 : 0;
  }
  const goalDelta = Math.max(cfg.deltaBounds[0], Math.min(cfg.deltaBounds[1], rawGoalDelta));
  const sessionsWk = profile.weeklyTrainingSessions ?? 4;
  const netDailyEeeKcal = (3.2 * ffmKg * sessionsWk) / 7;
  const eaFactor =
    profile.sex === "female"
      ? goalMode === "mini_cut"
        ? 27.0
        : 30.0
      : goalMode === "mini_cut"
        ? 22.0
        : 25.0;
  const eaFloor = eaFactor * ffmKg + netDailyEeeKcal;
  const bmrFloor = 0.95 * bmrKcal;
  const sexFloor = profile.sex === "male" ? 1500 : 1200;
  const safetyFloorKcal = Math.ceil(Math.max(eaFloor, bmrFloor, sexFloor) / 10) * 10;
  const rawTarget = Math.round((baseTdeeKcal + goalDelta) / 10) * 10;
  return Math.max(safetyFloorKcal, rawTarget);
}

interface LoadedAccount {
  id: string;
  platformId: string;
  displayName: string;
  email: string;
  isShadowAccount: boolean;
  telegramUsername: string | null;
  timeZone: string;
  profile: NutritionProfile;
  goalMode: GoalMode;
  carbCyclingEnabled: boolean;
  targetKcal: number;
  bmrKcal: number;
  ffmKg: number;
  estimatedBfPct: number;
  priorTdeeKcal: number;
  creatineStartDate: string | null;
  creatineStopDate: string | null;
  latestWeighInKg: number | null;
  latestWeighInDate: string | null;
  recentWorkoutsPerWeek: number;
  hasCustomNutritionProfile: boolean;
}

async function loadAccount(db: D1Database, userId: string): Promise<LoadedAccount> {
  const [acc, np, tgLink] = await Promise.all([
    db
      .prepare("SELECT id, platform_id, display_name, email, time_zone, body_mass_kg FROM accounts WHERE id = ?")
      .bind(userId)
      .first<{
        id: string;
        platform_id: string;
        display_name: string;
        email: string;
        time_zone: string;
        body_mass_kg: number | null;
      }>(),
    db
      .prepare("SELECT * FROM nutrition_profiles WHERE user_id = ?")
      .bind(userId)
      .first<Record<string, unknown>>(),
    db
      .prepare("SELECT telegram_username FROM telegram_links WHERE user_id = ? AND revoked_at_ms IS NULL")
      .bind(userId)
      .first<{ telegram_username: string | null }>()
      .catch(() => null),
  ]);

  const platformId = acc?.platform_id || userId;
  const timeZone = acc?.time_zone || "Europe/Moscow";
  const todayIso = localClockInTimeZone(Date.now(), timeZone).dateIso;
  const since28d = addCalendarDays(todayIso, -28);

  const [latestWeights, recentWorkouts] = await Promise.all([
    db
      .prepare(
        "SELECT doc_key, payload FROM bodyweight_documents WHERE owner_id IN (?, ?) AND doc_key LIKE 'weight:%' AND deleted = 0 ORDER BY doc_key DESC LIMIT 5",
      )
      .bind(platformId, userId)
      .all<{ doc_key: string; payload: string }>()
      .catch(() => ({ results: [] as Array<{ doc_key: string; payload: string }> })),
    db
      .prepare("SELECT COUNT(*) AS cnt FROM workouts WHERE owner_id IN (?, ?) AND date >= ?")
      .bind(platformId, userId, since28d)
      .first<{ cnt: number }>()
      .catch(() => ({ cnt: 0 })),
  ]);

  let latestWeighInKg: number | null = null;
  let latestWeighInDate: string | null = null;
  for (const row of latestWeights.results) {
    try {
      const p = JSON.parse(row.payload) as { date?: string; weightKg?: number; kg?: number };
      const w = Number(p.weightKg ?? p.kg);
      if (Number.isFinite(w) && w >= 30 && w <= 300) {
        latestWeighInKg = Math.round(w * 10) / 10;
        latestWeighInDate = p.date ?? row.doc_key.slice(7);
        break;
      }
    } catch {
      // Ignore malformed row
    }
  }

  const recentWorkoutsPerWeek = Math.round(((Number(recentWorkouts?.cnt ?? 0) / 4) * 4)) / 4;
  const hasCustomNutritionProfile = Boolean(np);
  // Priority: latest weigh-in from main Tyaga -> main Tyaga account body_mass_kg -> nutrition baseline -> 80
  const weightKg = Number(
    latestWeighInKg ??
      (acc?.body_mass_kg && acc.body_mass_kg >= 30 ? acc.body_mass_kg : null) ??
      np?.baseline_weight_kg ??
      80,
  );
  const weeklyTrainingSessions =
    np?.weekly_training_sessions !== undefined && np?.weekly_training_sessions !== null
      ? Number(np.weekly_training_sessions)
      : recentWorkoutsPerWeek > 0
        ? Math.max(1, Math.min(10, recentWorkoutsPerWeek))
        : 4;

  const profile: NutritionProfile = {
    sex: (np?.sex as NutritionProfile["sex"]) ?? "male",
    ageYears: Number(np?.age_years ?? 28),
    heightCm: Number(np?.height_cm ?? 178),
    weightKg,
    bodyFatPct: np?.body_fat_pct === null || np?.body_fat_pct === undefined ? null : Number(np.body_fat_pct),
    ffmFormula: (np?.ffm_formula as NutritionProfile["ffmFormula"]) ?? "janmahasatian",
    neatLevel: (np?.neat_level as NutritionProfile["neatLevel"]) ?? "moderate",
    weeklyTrainingSessions,
    trainingLevel: (np?.training_level as NutritionProfile["trainingLevel"]) ?? "intermediate",
    longLevers: Number(np?.long_levers ?? 0) === 1,
  };
  const rawGoal = String(np?.goal_mode_v2 ?? np?.goal_mode ?? "maintenance");
  const goalMode: GoalMode = VALID_GOALS.has(rawGoal as GoalMode) ? (rawGoal as GoalMode) : "maintenance";
  const carbCyclingEnabled =
    np?.carb_cycling_enabled === undefined || np?.carb_cycling_enabled === null
      ? true
      : Number(np.carb_cycling_enabled) === 1;
  const prior = new AdaptiveTdeeEstimator().estimatePriorTdee(profile);
  const autoGoalTarget = computeGoalTargetKcal(
    profile,
    goalMode,
    prior.priorTdeeKcal,
    prior.bmrKcal,
    prior.ffmKg,
    prior.estimatedBfPct,
  );
  const targetKcal =
    np?.current_target_kcal !== undefined && np?.current_target_kcal !== null
      ? Math.round(Number(np.current_target_kcal))
      : autoGoalTarget;
  const email = acc?.email ?? "";
  return {
    id: userId,
    platformId,
    displayName: acc?.display_name || "Атлет",
    email,
    isShadowAccount: !email || email.endsWith("@local.invalid"),
    telegramUsername: tgLink?.telegram_username ?? null,
    timeZone,
    profile,
    goalMode,
    carbCyclingEnabled,
    targetKcal,
    bmrKcal: prior.bmrKcal,
    ffmKg: prior.ffmKg,
    estimatedBfPct: prior.estimatedBfPct,
    priorTdeeKcal: prior.priorTdeeKcal,
    creatineStartDate: np?.creatine_start_date ? String(np.creatine_start_date) : null,
    creatineStopDate: np?.creatine_stop_date ? String(np.creatine_stop_date) : null,
    latestWeighInKg,
    latestWeighInDate,
    recentWorkoutsPerWeek,
    hasCustomNutritionProfile,
  };
}

interface ResolvedDayContext {
  dayType: DupDayType;
  autoDayType: DupDayType;
  overridden: boolean;
  overrideReason: string | null;
  status: "completed" | "planned" | "cancelled" | "manual_training" | "rest";
  workoutName: string | null;
  exercisesCount: number;
  plannedSets: number;
}

async function resolveDayType(
  db: D1Database,
  userId: string,
  platformId: string,
  dateIso: string,
  preloadedRoutines?: readonly Routine[],
  preloadedDayWorkouts?: readonly Workout[],
): Promise<ResolvedDayContext> {
  const [override, routinesRaw, workoutsRaw] = await Promise.all([
    db
      .prepare("SELECT day_type, reason FROM daily_daytype_overrides WHERE user_id = ? AND log_date = ?")
      .bind(userId, dateIso)
      .first<{ day_type: string; reason: string | null }>()
      .catch(() => null),
    preloadedRoutines
      ? Promise.resolve(null)
      : db
          .prepare("SELECT payload FROM routines WHERE owner_id IN (?, ?)")
          .bind(platformId, userId)
          .all<{ payload: string }>()
          .catch(() => ({ results: [] as Array<{ payload: string }> })),
    preloadedDayWorkouts
      ? Promise.resolve(null)
      : db
          .prepare("SELECT payload FROM workouts WHERE owner_id IN (?, ?) AND date = ?")
          .bind(platformId, userId, dateIso)
          .all<{ payload: string }>()
          .catch(() => ({ results: [] as Array<{ payload: string }> })),
  ]);

  const routines: readonly Routine[] =
    preloadedRoutines ??
    (routinesRaw?.results ?? [])
      .map((r) => {
        try {
          return JSON.parse(r.payload) as Routine;
        } catch {
          return null;
        }
      })
      .filter((x): x is Routine => Boolean(x));

  const dayWorkouts: readonly Workout[] =
    preloadedDayWorkouts ??
    (workoutsRaw?.results ?? [])
      .map((r) => {
        try {
          return JSON.parse(r.payload) as Workout;
        } catch {
          return null;
        }
      })
      .filter((x): x is Workout => Boolean(x));

  const scheduledSlots = TrainingCalendar.onDate(routines, dateIso);
  const autoDayType = classifyTrainingDayFromWorkouts(dateIso, dayWorkouts, routines, false);

  const primaryWorkout = dayWorkouts[0] ?? null;
  const primaryRoutine = scheduledSlots[0]?.routine ?? null;
  const workoutName = primaryWorkout?.name ?? primaryRoutine?.name ?? null;
  const exercisesCount = primaryWorkout
    ? (primaryWorkout.exercises?.length ?? 0)
    : primaryRoutine
      ? (primaryRoutine.exercises?.length ?? 0)
      : 0;
  const plannedSets = primaryWorkout
    ? (primaryWorkout.exercises ?? []).reduce(
        (sum, ex) => sum + (ex.sets ?? []).filter((s) => !s.warmup && s.kind !== "warmup" && s.done !== false).length,
        0,
      )
    : primaryRoutine
      ? (primaryRoutine.exercises ?? []).reduce((sum, ex) => sum + Math.max(1, (ex.sets ?? []).length || 3), 0)
      : 0;

  if (override?.day_type && VALID_DUP_DAY_TYPES.has(override.day_type as DupDayType)) {
    const active = override.day_type as DupDayType;
    const isCancelled =
      active === "rest" && (autoDayType !== "rest" || override.reason === "workout_cancelled");
    const status: ResolvedDayContext["status"] = isCancelled
      ? "cancelled"
      : active !== "rest" && autoDayType === "rest"
        ? "manual_training"
        : primaryWorkout
          ? "completed"
          : primaryRoutine
            ? "planned"
            : active === "rest"
              ? "rest"
              : "manual_training";
    return {
      dayType: active,
      autoDayType,
      overridden: true,
      overrideReason: override.reason ?? null,
      status,
      workoutName,
      exercisesCount,
      plannedSets,
    };
  }

  const status: ResolvedDayContext["status"] = primaryWorkout
    ? "completed"
    : primaryRoutine && autoDayType !== "rest"
      ? "planned"
      : "rest";

  return {
    dayType: autoDayType,
    autoDayType,
    overridden: false,
    overrideReason: null,
    status,
    workoutName,
    exercisesCount,
    plannedSets,
  };
}

async function loadWeighIns(db: D1Database, userId: string, platformId: string) {
  const rows = await db
    .prepare(
      "SELECT payload, updated_at FROM bodyweight_documents WHERE owner_id IN (?, ?) AND doc_key LIKE 'weight:%' AND deleted = 0 ORDER BY doc_key ASC, updated_at ASC",
    )
    .bind(platformId, userId)
    .all<{ payload: string; updated_at: string }>()
    .catch(() => ({ results: [] as Array<{ payload: string; updated_at: string }> }));
  const byDate = new Map<string, number>();
  for (const r of rows.results) {
    try {
      const p = JSON.parse(r.payload) as { date?: string; weightKg?: number; kg?: number };
      const w = Number(p.weightKg ?? p.kg);
      if (p.date && isCalendarDate(p.date) && Number.isFinite(w) && w > 0) {
        byDate.set(p.date, w);
      }
    } catch {
      // Ignore malformed row
    }
  }
  return [...byDate.entries()]
    .map(([date, weightKg]) => ({ date, weightKg }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

export class NutritionMiniAppService {
  constructor(
    private readonly env: Env,
    private readonly userId: string,
    private readonly fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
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

    // Auto-close any past days still marked 'open' once 00:00 local time has passed
    const staleOpen = await this.env.DB.prepare(
      `SELECT log_date FROM daily_nutrition_logs
       WHERE user_id = ? AND log_date < ? AND day_status = 'open' AND deleted_at_ms IS NULL
       ORDER BY log_date DESC LIMIT 7`,
    )
      .bind(this.userId, clock.dateIso)
      .all<{ log_date: string }>()
      .catch(() => ({ results: [] as Array<{ log_date: string }> }));
    for (const row of staleOpen.results) {
      await this.syncRepo
        .recomputeDay(row.log_date, {
          bmrKcal: acc.bmrKcal,
          targetKcal: acc.targetKcal,
          isNightCutoff: true,
          nowMs,
        })
        .catch(() => {});
    }

    const since90d = addCalendarDays(clock.dateIso, -90);
    const since28d = addCalendarDays(clock.dateIso, -28);

    const [entries, existingAgg, recentFoodsRaw, weighIns, logRows, routinesRows, recentWorkoutsRows, prefsResult] =
      await Promise.all([
        this.syncRepo.listDayEntries(date),
        this.syncRepo.getDailyAggregate(date),
        this.syncRepo.listRecentFrequentFoods(12),
        loadWeighIns(this.env.DB, this.userId, acc.platformId),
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
        this.env.DB.prepare("SELECT payload FROM routines WHERE owner_id IN (?, ?)")
          .bind(acc.platformId, this.userId)
          .all<{ payload: string }>()
          .catch(() => ({ results: [] as Array<{ payload: string }> })),
        this.env.DB.prepare("SELECT payload FROM workouts WHERE owner_id IN (?, ?) AND date >= ?")
          .bind(acc.platformId, this.userId, since90d)
          .all<{ payload: string }>()
          .catch(() => ({ results: [] as Array<{ payload: string }> })),
        new PreferencesRepository(this.env.DB, this.userId).read().catch(() => ({
          accountId: this.userId,
          preferences: null,
          updatedAt: null,
        })),
      ]);

    const routines: Routine[] = routinesRows.results
      .map((r) => {
        try {
          return JSON.parse(r.payload) as Routine;
        } catch {
          return null;
        }
      })
      .filter((x): x is Routine => Boolean(x));

    const recentWorkouts: Workout[] = recentWorkoutsRows.results
      .map((r) => {
        try {
          return JSON.parse(r.payload) as Workout;
        } catch {
          return null;
        }
      })
      .filter((x): x is Workout => Boolean(x));

    const dayWorkouts = recentWorkouts.filter((w) => w.date === date);
    const resolvedDay = await resolveDayType(
      this.env.DB,
      this.userId,
      acc.platformId,
      date,
      routines,
      dayWorkouts,
    );
    const trainingDayType = resolvedDay.dayType;

    const supplements: SupplementsState = prefsResult.preferences?.supplements ?? SupplementsStore.empty();
    const supplementsSummary = SupplementsStore.summary(supplements, date);
    const creatineWindow = SupplementsStore.detectCreatineWindow(supplements, clock.dateIso);
    const effectiveCreatineStart = acc.creatineStartDate ?? creatineWindow.startDate;
    const effectiveCreatineStop = acc.creatineStopDate ?? creatineWindow.stopDate;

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
      effectiveCreatineStart,
      effectiveCreatineStop,
    );
    const checkIn = new NutritionPhaseController().computeWeeklyCheckIn(tdee, acc.profile, acc.goalMode, {
      previousTargetKcal: acc.targetKcal,
    });
    const activeWeightKg = tdee.trendWeightKg || acc.profile.weightKg;
    const budget = buildDynamicDayBudget({
      baseTargetKcal: acc.targetKcal,
      tdeeKcal: tdee.adaptiveTdeeKcal || acc.priorTdeeKcal,
      weightKg: activeWeightKg,
      ffmKg: acc.ffmKg,
      bmrKcal: acc.bmrKcal,
      sex: acc.profile.sex,
      goalMode: acc.goalMode,
      dayType: trainingDayType,
      carbCyclingEnabled: acc.carbCyclingEnabled,
    });
    const restBudget = buildDynamicDayBudget({
      baseTargetKcal: acc.targetKcal,
      tdeeKcal: tdee.adaptiveTdeeKcal || acc.priorTdeeKcal,
      weightKg: activeWeightKg,
      ffmKg: acc.ffmKg,
      bmrKcal: acc.bmrKcal,
      sex: acc.profile.sex,
      goalMode: acc.goalMode,
      dayType: "rest",
      carbCyclingEnabled: acc.carbCyclingEnabled,
    });
    const trainingRefType: DupDayType =
      resolvedDay.autoDayType !== "rest" ? resolvedDay.autoDayType : trainingDayType !== "rest" ? trainingDayType : "push";
    const trainingBudget = buildDynamicDayBudget({
      baseTargetKcal: acc.targetKcal,
      tdeeKcal: tdee.adaptiveTdeeKcal || acc.priorTdeeKcal,
      weightKg: activeWeightKg,
      ffmKg: acc.ffmKg,
      bmrKcal: acc.bmrKcal,
      sex: acc.profile.sex,
      goalMode: acc.goalMode,
      dayType: trainingRefType,
      carbCyclingEnabled: acc.carbCyclingEnabled,
    });
    const macroTargets = new MacroPeriodizer().allocateDailyMacros(
      acc.targetKcal,
      activeWeightKg,
      acc.ffmKg,
      acc.profile.sex,
      acc.goalMode,
      trainingDayType,
      tdee.adaptiveTdeeKcal || acc.priorTdeeKcal,
      acc.carbCyclingEnabled,
    );

    const kcalDeltaFromRest = Math.round(budget.finalTargetKcal - restBudget.finalTargetKcal);
    const remProtein = Math.max(0, Math.round(budget.targetMacros.proteinG - (dailyLog?.totals.proteinG ?? 0)));
    const remCarbs = Math.max(0, Math.round(budget.targetMacros.carbsG - (dailyLog?.totals.carbsG ?? 0)));
    const metaActive = DAY_TYPE_META[trainingDayType];

    let coachingTipRu: string;
    if (resolvedDay.status === "cancelled") {
      coachingTipRu = `Тренировка на сегодня отменена — калории снижены до ${restBudget.finalTargetKcal} ккал (−${Math.max(0, trainingBudget.finalTargetKcal - restBudget.finalTargetKcal)} ккал), белок остаётся ${budget.targetMacros.proteinG} г для сохранения мышц.`;
    } else if (trainingDayType !== "rest") {
      coachingTipRu = `${metaActive.labelRu}${resolvedDay.workoutName ? ` («${resolvedDay.workoutName}»)` : ""}: бюджет повышен на +${Math.max(0, kcalDeltaFromRest)} ккал к дню отдыха. ${remProtein > 10 ? `До цели по белку ещё ${remProtein} г` : "Белок почти закрыт"}${remCarbs > 20 ? `, углеводов в запасе ${remCarbs} г под тренировку.` : "."}`;
    } else {
      coachingTipRu = `Сегодня день отдыха: калории и углеводы плавно снижены (${budget.finalTargetKcal} ккал), белок держим стабильным (${budget.targetMacros.proteinG} г) — мышцы восстанавливаются 24–48 часов.`;
    }

    const strengthSummary = StrengthTotal.fromWorkouts(recentWorkouts, acc.timeZone, activeWeightKg);
    const workoutsLast28d = recentWorkouts.filter((w) => w.date >= since28d).length;
    const bodyAssessment = computeBodyAssessment({
      profile: acc.profile,
      tdeeKcal: tdee.adaptiveTdeeKcal || acc.priorTdeeKcal,
      sbdTotalKg: strengthSummary.totalKg,
      squatE1rmKg: strengthSummary.lifts.squat.e1rmKg,
      benchE1rmKg: strengthSummary.lifts.bench.e1rmKg,
      deadliftE1rmKg: strengthSummary.lifts.deadlift.e1rmKg,
      workoutsLast28d,
    });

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
      dayTypeOverridden: resolvedDay.overridden,
      todayWorkout: {
        status: resolvedDay.status,
        name: resolvedDay.workoutName,
        autoDayType: resolvedDay.autoDayType,
        activeDayType: trainingDayType,
        overridden: resolvedDay.overridden,
        exercisesCount: resolvedDay.exercisesCount,
        plannedSets: resolvedDay.plannedSets,
        kcalDeltaFromRest,
        trainingKcalIfActive: trainingBudget.finalTargetKcal,
        restKcalIfCancelled: restBudget.finalTargetKcal,
        coachingTipRu,
      },
      targetKcal: acc.targetKcal,
      macroTargets: {
        ...macroTargets,
        fiberG: budget.targetMacros.fiberG,
      },
      budget,
      bodyAssessment,
      supplements,
      supplementsSummary: {
        total: supplementsSummary.total,
        taken: supplementsSummary.taken,
        percent: supplementsSummary.percent,
        streak: supplementsSummary.streak,
        stackCount: supplementsSummary.stackCount,
      },
      creatineWindow,
      account: {
        id: acc.id,
        displayName: acc.displayName,
        email: acc.isShadowAccount ? null : acc.email,
        isShadowAccount: acc.isShadowAccount,
        telegramUsername: acc.telegramUsername,
      },
      profileSync: {
        weightFromMainTyaga: acc.latestWeighInKg !== null,
        latestWeighInKg: acc.latestWeighInKg,
        latestWeighInDate: acc.latestWeighInDate,
        recentWorkoutsPerWeek: acc.recentWorkoutsPerWeek,
      },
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
        carbCyclingEnabled: acc.carbCyclingEnabled,
        currentTargetKcal: acc.targetKcal,
        creatineStartDate: effectiveCreatineStart,
        creatineStopDate: effectiveCreatineStop,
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
    const { dayType: trainingDayType } = await resolveDayType(this.env.DB, this.userId, acc.platformId, logDate);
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
    if (unresolved.length > 0 && hasTextAiProvider(this.env)) {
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
    const { dayType: trainingDayType } = await resolveDayType(this.env.DB, this.userId, acc.platformId, logDate);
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
    const acc = await loadAccount(this.env.DB, this.userId);
    const { dayType: trainingDayType } = await resolveDayType(this.env.DB, this.userId, acc.platformId, date);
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
    const acc = await loadAccount(this.env.DB, this.userId);
    const { dayType: trainingDayType } = await resolveDayType(this.env.DB, this.userId, acc.platformId, date);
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
      .bind(acc.platformId, docKey, JSON.stringify(docVal), crypto.randomUUID(), new Date(nowMs).toISOString())
      .run();

    await this.env.DB.prepare("UPDATE accounts SET body_mass_kg = ? WHERE id = ?")
      .bind(rounded, this.userId)
      .run()
      .catch(() => {});

    const weighIns = await loadWeighIns(this.env.DB, this.userId, acc.platformId);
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
    const carbCyclingEnabled =
      typeof patch.carbCyclingEnabled === "boolean"
        ? patch.carbCyclingEnabled
        : acc.carbCyclingEnabled;

    const updatedProfile: NutritionProfile = {
      ...acc.profile,
      sex,
      ageYears,
      heightCm,
      weightKg,
      neatLevel,
      weeklyTrainingSessions,
    };
    const nextPrior = new AdaptiveTdeeEstimator().estimatePriorTdee(updatedProfile);
    const goalOrMetricsChanged =
      goalMode !== acc.goalMode ||
      sex !== acc.profile.sex ||
      ageYears !== acc.profile.ageYears ||
      heightCm !== acc.profile.heightCm ||
      Math.abs(weightKg - acc.profile.weightKg) >= 0.1 ||
      neatLevel !== acc.profile.neatLevel ||
      weeklyTrainingSessions !== acc.profile.weeklyTrainingSessions;

    const autoCalc =
      patch.autoCalculateTarget === true ||
      patch.currentTargetKcal === null ||
      (goalOrMetricsChanged && patch.currentTargetKcal === undefined);

    const currentTargetKcal = autoCalc
      ? computeGoalTargetKcal(
          updatedProfile,
          goalMode,
          nextPrior.priorTdeeKcal,
          nextPrior.bmrKcal,
          nextPrior.ffmKg,
          nextPrior.estimatedBfPct,
        )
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

    const stmts: D1PreparedStatement[] = [
      this.env.DB.prepare(
        `INSERT INTO nutrition_profiles (
          user_id, sex, age_years, height_cm, baseline_weight_kg, ffm_formula,
          neat_level, weekly_training_sessions, training_level, long_levers,
          goal_mode, goal_mode_v2, phase_started_date, creatine_start_date, creatine_stop_date,
          carb_cycling_enabled, current_target_kcal, last_energy_status,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          sex = excluded.sex,
          age_years = excluded.age_years,
          height_cm = excluded.height_cm,
          baseline_weight_kg = excluded.baseline_weight_kg,
          neat_level = excluded.neat_level,
          weekly_training_sessions = excluded.weekly_training_sessions,
          goal_mode = excluded.goal_mode,
          goal_mode_v2 = excluded.goal_mode_v2,
          carb_cycling_enabled = excluded.carb_cycling_enabled,
          creatine_start_date = excluded.creatine_start_date,
          creatine_stop_date = excluded.creatine_stop_date,
          current_target_kcal = excluded.current_target_kcal,
          updated_at = excluded.updated_at`,
      ).bind(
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
        toLegacyGoalMode(goalMode),
        goalMode,
        todayIso,
        creatineStartDate,
        creatineStopDate,
        carbCyclingEnabled ? 1 : 0,
        currentTargetKcal,
        nowMs,
        nowMs,
      ),
    ];

    // Keep main Tyaga account body_mass_kg synced when weight changes
    if (typeof patch.weightKg === "number" && Number.isFinite(patch.weightKg)) {
      stmts.push(
        this.env.DB.prepare("UPDATE accounts SET body_mass_kg = ? WHERE id = ?").bind(weightKg, this.userId),
      );
      const docKey = `weight:${todayIso}`;
      const docVal = {
        id: crypto.randomUUID(),
        date: todayIso,
        weightKg,
        createdAt: nowMs,
        note: "",
      };
      stmts.push(
        this.env.DB.prepare(
          `INSERT INTO bodyweight_documents (owner_id, doc_key, payload, revision, mutation_id, updated_at, deleted)
           VALUES (?, ?, ?, 1, ?, ?, 0)
           ON CONFLICT(owner_id, doc_key) DO UPDATE SET
             payload = excluded.payload,
             revision = bodyweight_documents.revision + 1,
             mutation_id = excluded.mutation_id,
             updated_at = excluded.updated_at,
             deleted = 0`,
        ).bind(acc.platformId, docKey, JSON.stringify(docVal), crypto.randomUUID(), new Date(nowMs).toISOString()),
      );
    }

    await this.env.DB.batch(stmts);
    return { ok: true, targetKcal: currentTargetKcal, goalMode };
  }

  async getSupplements() {
    const acc = await loadAccount(this.env.DB, this.userId);
    const today = localClockInTimeZone(Date.now(), acc.timeZone).dateIso;
    const repo = new PreferencesRepository(this.env.DB, this.userId);
    const current = await repo.read();
    const supplements = current.preferences?.supplements ?? SupplementsStore.empty();
    return {
      supplements,
      summary: SupplementsStore.summary(supplements, today),
      creatineWindow: SupplementsStore.detectCreatineWindow(supplements, today),
    };
  }

  async saveSupplements(rawSupplements: unknown) {
    const acc = await loadAccount(this.env.DB, this.userId);
    const today = localClockInTimeZone(Date.now(), acc.timeZone).dateIso;
    const repo = new PreferencesRepository(this.env.DB, this.userId);
    const existing = await repo.read();
    const mergedPayload = UserPreferences.normalize({
      ...(existing.preferences ?? {}),
      supplements: rawSupplements,
    });
    const saved = await repo.save({ accountId: this.userId, preferences: mergedPayload });
    const supplements = saved.preferences.supplements;
    const creatineWindow = SupplementsStore.detectCreatineWindow(supplements, today);

    // Sync detected creatine mask dates cleanly to nutrition_profiles
    if (creatineWindow.startDate || creatineWindow.stopDate) {
      await this.env.DB.prepare(
        "UPDATE nutrition_profiles SET creatine_start_date = COALESCE(?, creatine_start_date), creatine_stop_date = ?, updated_at = ? WHERE user_id = ?",
      )
        .bind(creatineWindow.startDate, creatineWindow.stopDate, Date.now(), this.userId)
        .run()
        .catch(() => {});
    }

    return {
      ok: true,
      supplements,
      summary: SupplementsStore.summary(supplements, today),
      creatineWindow,
    };
  }
}
