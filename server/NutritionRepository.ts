import type {
  BiologicalSex,
  DailyNutritionLog,
  DupDayType,
  EngineMode,
  FfmFormula,
  GoalMode,
  NeatLevel,
  NutritionCheckinRecord,
  NutritionProfile,
  NutritionState,
  TrainingLevel,
} from "@tyaga-app/core/domain/AdaptiveNutritionEngine";
import type { EnergyStatus } from "@tyaga-app/core/domain/DeloadEngine";
import { isCalendarDate } from "@tyaga-app/core/lib/calendar";
import { AuthError } from "./AccountService";
import { InputError, num, object, str } from "./validation";

const SEX_VALUES = ["male", "female"] as const;
const ENGINE_MODES: readonly EngineMode[] = ["pro", "lite"];
const FFM_FORMULAS = ["janmahasatian", "boer"] as const;
const NEAT_LEVELS = ["sedentary", "light", "moderate", "active", "very_active"] as const;
const TRAINING_LEVELS = ["novice", "intermediate", "advanced"] as const;
const GOAL_MODES = ["bulk", "lean_bulk", "recomp", "maintenance", "mild_cut", "mini_cut", "cut"] as const;

function toLegacyGoalMode(goal: GoalMode): "lean_bulk" | "recomp" | "maintenance" | "mini_cut" | "cut" {
  if (goal === "bulk") return "lean_bulk";
  if (goal === "mild_cut") return "cut";
  return goal;
}
const DAY_TYPES = ["legs", "push", "pull", "rest", "deload"] as const;
const ENERGY_STATUSES = [
  "deficit",
  "maintenance",
  "optimal_surplus",
  "high_surplus",
  "unknown",
] as const;

const MAX_NUTRITION_LOGS = 3660;

type NutritionProfileRow = {
  user_id: string;
  sex: BiologicalSex;
  age_years: number;
  height_cm: number;
  baseline_weight_kg: number;
  body_fat_pct: number | null;
  ffm_formula: FfmFormula;
  neat_level: NeatLevel;
  weekly_training_sessions: number;
  training_level: TrainingLevel;
  long_levers: number;
  goal_mode: GoalMode;
  goal_mode_v2?: GoalMode | null;
  phase_started_date: string;
  creatine_start_date: string | null;
  creatine_stop_date: string | null;
  carb_cycling_enabled: number;
  current_target_kcal: number | null;
  last_energy_status: EnergyStatus;
  created_at: number;
  updated_at: number;
};

type NutritionCheckinRow = {
  id: string;
  user_id: string;
  checkin_date: string;
  engine_mode: EngineMode;
  tdee_status: string;
  goal_mode: GoalMode;
  goal_mode_v2?: GoalMode | null;
  prior_tdee_kcal: number;
  adaptive_tdee_kcal: number;
  uncertainty_sd_kcal: number | null;
  confidence: number;
  trend_weight_kg: number;
  rate_pct_per_week: number;
  next_target_kcal: number | null;
  kcal_delta_hint: number | null;
  safety_floor_kcal: number;
  safety_floor_hit: number;
  achieved_ea_kcal_kg_ffm: number | null;
  neat_plateau_detected: number;
  diet_break_recommended: number;
  diet_break_reason: string | null;
  energy_status: EnergyStatus;
  capacity_multiplier: number;
  adjustment_reason: string;
  created_at: number;
};

type DailyNutritionLogRow = {
  id: string;
  user_id: string;
  log_date: string;
  calories_kcal: number;
  protein_g: number | null;
  fat_g: number | null;
  carbs_g: number | null;
  day_type: DupDayType;
  partial_log: number;
  day_closed: number;
  notes: string | null;
  created_at: number;
  updated_at: number;
};

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new InputError(`Некорректное значение поля ${field}`);
  }
  return value as T;
}

function calendarDate(value: unknown, field: string): string {
  const s = str(value, 10, 10);
  if (!isCalendarDate(s)) {
    throw new InputError(`Проверь дату в поле ${field}`);
  }
  return s;
}

function optionalBool(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new InputError("Некорректное логическое значение");
  return value;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** D1 persistence for Nutrition v5 profile and daily calorie/macro logs, scoped by accountId. */
export class NutritionRepository {
  constructor(
    private db: D1Database,
    private accountId: string,
  ) {}

  private parseState(input: unknown): NutritionState {
    const v = object(input);
    if (v.accountId !== undefined && v.accountId !== this.accountId) {
      throw new AuthError("Аккаунт изменился. Открой вкладку питания заново.", 401);
    }
    const raw = v.state !== undefined ? object(v.state) : v;
    const p = object(raw.profile);

    const profile: NutritionProfile = {
      sex: oneOf(p.sex, SEX_VALUES, "sex"),
      ageYears: Math.round(num(p.ageYears, 14, 100)),
      heightCm: round1(num(p.heightCm, 120, 240)),
      weightKg: round1(num(p.weightKg, 30, 300)),
      bodyFatPct:
        p.bodyFatPct === null || p.bodyFatPct === undefined
          ? null
          : round1(num(p.bodyFatPct, 4, 55)),
      ffmFormula:
        p.ffmFormula === undefined ? "janmahasatian" : oneOf(p.ffmFormula, FFM_FORMULAS, "ffmFormula"),
      neatLevel:
        p.neatLevel === undefined ? "moderate" : oneOf(p.neatLevel, NEAT_LEVELS, "neatLevel"),
      weeklyTrainingSessions:
        p.weeklyTrainingSessions === undefined ? 5.25 : round2(num(p.weeklyTrainingSessions, 0, 14)),
      trainingLevel:
        p.trainingLevel === undefined
          ? "intermediate"
          : oneOf(p.trainingLevel, TRAINING_LEVELS, "trainingLevel"),
      longLevers: optionalBool(p.longLevers, false),
    };

    const goalMode = oneOf(raw.goalMode, GOAL_MODES, "goalMode");
    const phaseStartedDate = calendarDate(raw.phaseStartedDate, "phaseStartedDate");
    const creatineStartDate =
      raw.creatineStartDate === null || raw.creatineStartDate === undefined
        ? null
        : calendarDate(raw.creatineStartDate, "creatineStartDate");
    const creatineStopDate =
      raw.creatineStopDate === null || raw.creatineStopDate === undefined
        ? null
        : calendarDate(raw.creatineStopDate, "creatineStopDate");
    const carbCyclingEnabled = optionalBool(raw.carbCyclingEnabled, true);
    const currentTargetKcal =
      raw.currentTargetKcal === null || raw.currentTargetKcal === undefined
        ? null
        : Math.round(num(raw.currentTargetKcal, 1000, 7000));
    const lastEnergyStatus =
      raw.lastEnergyStatus === undefined
        ? "unknown"
        : oneOf(raw.lastEnergyStatus, ENERGY_STATUSES, "lastEnergyStatus");

    if (!Array.isArray(raw.logs) || raw.logs.length > MAX_NUTRITION_LOGS) {
      throw new InputError("Проверь список записей питания");
    }

    const byDate = new Map<string, DailyNutritionLog>();
    for (const entry of raw.logs) {
      const item = object(entry);
      const date = calendarDate(item.date, "date");
      if (byDate.has(date)) {
        throw new InputError("В журнале питания повторяются даты");
      }
      const partialLog = optionalBool(item.partialLog, false);
      const dayClosed = !partialLog && optionalBool(item.dayClosed, false);
      byDate.set(date, {
        date,
        caloriesKcal: Math.round(num(item.caloriesKcal, 0, 15000)),
        proteinG:
          item.proteinG === undefined || item.proteinG === null
            ? undefined
            : Math.round(num(item.proteinG, 0, 2000)),
        fatG:
          item.fatG === undefined || item.fatG === null
            ? undefined
            : Math.round(num(item.fatG, 0, 2000)),
        carbsG:
          item.carbsG === undefined || item.carbsG === null
            ? undefined
            : Math.round(num(item.carbsG, 0, 3000)),
        dayType:
          item.dayType === undefined ? "push" : oneOf(item.dayType, DAY_TYPES, "dayType"),
        partialLog,
        ...(dayClosed ? { dayClosed: true } : {}),
      });
    }

    return {
      profile,
      goalMode,
      phaseStartedDate,
      creatineStartDate,
      ...(creatineStopDate ? { creatineStopDate } : {}),
      carbCyclingEnabled,
      currentTargetKcal,
      lastEnergyStatus,
      logs: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
    };
  }

  async read(): Promise<{ accountId: string; state: NutritionState | null; updatedAt: number | null }> {
    const profileRow = await this.db
      .prepare("SELECT * FROM nutrition_profiles WHERE user_id = ?")
      .bind(this.accountId)
      .first<NutritionProfileRow>();

    if (!profileRow) {
      return { accountId: this.accountId, state: null, updatedAt: null };
    }

    const logRows = await this.db
      .prepare("SELECT * FROM daily_nutrition_logs WHERE user_id = ? ORDER BY log_date ASC")
      .bind(this.accountId)
      .all<DailyNutritionLogRow>();

    const state: NutritionState = {
      profile: {
        sex: profileRow.sex,
        ageYears: profileRow.age_years,
        heightCm: profileRow.height_cm,
        weightKg: profileRow.baseline_weight_kg,
        bodyFatPct: profileRow.body_fat_pct,
        ffmFormula: profileRow.ffm_formula,
        neatLevel: profileRow.neat_level,
        weeklyTrainingSessions: profileRow.weekly_training_sessions,
        trainingLevel: profileRow.training_level,
        longLevers: profileRow.long_levers === 1,
      },
      goalMode: (profileRow.goal_mode_v2 ?? profileRow.goal_mode) as GoalMode,
      phaseStartedDate: profileRow.phase_started_date,
      creatineStartDate: profileRow.creatine_start_date,
      ...(profileRow.creatine_stop_date ? { creatineStopDate: profileRow.creatine_stop_date } : {}),
      carbCyclingEnabled: profileRow.carb_cycling_enabled === 1,
      currentTargetKcal: profileRow.current_target_kcal,
      lastEnergyStatus: profileRow.last_energy_status,
      logs: logRows.results.map((r) => ({
        date: r.log_date,
        caloriesKcal: r.calories_kcal,
        ...(r.protein_g !== null ? { proteinG: r.protein_g } : {}),
        ...(r.fat_g !== null ? { fatG: r.fat_g } : {}),
        ...(r.carbs_g !== null ? { carbsG: r.carbs_g } : {}),
        dayType: r.day_type,
        partialLog: r.partial_log === 1,
        ...(r.day_closed === 1 && r.partial_log !== 1 ? { dayClosed: true } : {}),
      })),
    };

    return { accountId: this.accountId, state, updatedAt: profileRow.updated_at };
  }

  async save(input: unknown): Promise<{ accountId: string; state: NutritionState; updatedAt: number }> {
    const state = this.parseState(input);
    const now = Date.now();
    const p = state.profile;
    const incomingDates = new Set(state.logs.map((l) => l.date));
    const existingManual = await this.db
      .prepare(
        "SELECT log_date FROM daily_nutrition_logs WHERE user_id = ? AND entries_count = 0",
      )
      .bind(this.accountId)
      .all<{ log_date: string }>();
    const manualDatesToRemove = existingManual.results
      .map((r) => r.log_date)
      .filter((d) => !incomingDates.has(d));

    // Profile upsert must come first and avoid INSERT OR REPLACE so daily_nutrition_logs FK doesn't cascade-delete unexpectedly.
    // Safe v1 adapter: only remove omitted manual-only rows (entries_count = 0); NEVER wipe granular Telegram/v2 rows (entries_count > 0).
    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO nutrition_profiles (
            user_id, sex, age_years, height_cm, baseline_weight_kg, body_fat_pct,
            ffm_formula, neat_level, weekly_training_sessions, training_level, long_levers,
            goal_mode, goal_mode_v2, phase_started_date, creatine_start_date, creatine_stop_date, carb_cycling_enabled,
            current_target_kcal, last_energy_status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET
            sex = excluded.sex,
            age_years = excluded.age_years,
            height_cm = excluded.height_cm,
            baseline_weight_kg = excluded.baseline_weight_kg,
            body_fat_pct = excluded.body_fat_pct,
            ffm_formula = excluded.ffm_formula,
            neat_level = excluded.neat_level,
            weekly_training_sessions = excluded.weekly_training_sessions,
            training_level = excluded.training_level,
            long_levers = excluded.long_levers,
            goal_mode = excluded.goal_mode,
            goal_mode_v2 = excluded.goal_mode_v2,
            phase_started_date = excluded.phase_started_date,
            creatine_start_date = excluded.creatine_start_date,
            creatine_stop_date = excluded.creatine_stop_date,
            carb_cycling_enabled = excluded.carb_cycling_enabled,
            current_target_kcal = excluded.current_target_kcal,
            last_energy_status = excluded.last_energy_status,
            updated_at = excluded.updated_at`,
        )
        .bind(
          this.accountId,
          p.sex,
          p.ageYears,
          p.heightCm,
          p.weightKg,
          p.bodyFatPct ?? null,
          p.ffmFormula ?? "janmahasatian",
          p.neatLevel ?? "moderate",
          p.weeklyTrainingSessions ?? 5.25,
          p.trainingLevel ?? "intermediate",
          p.longLevers ? 1 : 0,
          toLegacyGoalMode(state.goalMode),
          state.goalMode,
          state.phaseStartedDate,
          state.creatineStartDate ?? null,
          state.creatineStopDate ?? null,
          state.carbCyclingEnabled ? 1 : 0,
          state.currentTargetKcal ?? null,
          state.lastEnergyStatus,
          now,
          now,
        ),
      ...manualDatesToRemove.map((date) =>
        this.db
          .prepare(
            "DELETE FROM daily_nutrition_logs WHERE user_id = ? AND log_date = ? AND entries_count = 0",
          )
          .bind(this.accountId, date),
      ),
      ...state.logs.map((log) =>
        this.db
          .prepare(
            `INSERT INTO daily_nutrition_logs (
              id, user_id, log_date, calories_kcal, protein_g, fat_g, carbs_g,
              day_type, partial_log, day_closed, notes, entry_mode, entries_count,
              day_status, revision, updated_at_ms, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'manual_override', 0, ?, 1, ?, ?, ?)
            ON CONFLICT(user_id, log_date) DO UPDATE SET
              calories_kcal = CASE
                WHEN daily_nutrition_logs.entries_count > 0 THEN daily_nutrition_logs.calories_kcal
                ELSE excluded.calories_kcal
              END,
              protein_g = CASE
                WHEN daily_nutrition_logs.entries_count > 0 THEN daily_nutrition_logs.protein_g
                ELSE excluded.protein_g
              END,
              fat_g = CASE
                WHEN daily_nutrition_logs.entries_count > 0 THEN daily_nutrition_logs.fat_g
                ELSE excluded.fat_g
              END,
              carbs_g = CASE
                WHEN daily_nutrition_logs.entries_count > 0 THEN daily_nutrition_logs.carbs_g
                ELSE excluded.carbs_g
              END,
              day_type = excluded.day_type,
              partial_log = CASE
                WHEN daily_nutrition_logs.entries_count > 0 THEN daily_nutrition_logs.partial_log
                ELSE excluded.partial_log
              END,
              day_closed = CASE
                WHEN daily_nutrition_logs.entries_count > 0 THEN daily_nutrition_logs.day_closed
                ELSE excluded.day_closed
              END,
              revision = CASE
                WHEN daily_nutrition_logs.entries_count > 0 THEN daily_nutrition_logs.revision
                ELSE daily_nutrition_logs.revision + 1
              END,
              updated_at_ms = CASE
                WHEN daily_nutrition_logs.entries_count > 0 THEN daily_nutrition_logs.updated_at_ms
                ELSE excluded.updated_at_ms
              END,
              updated_at = excluded.updated_at`,
          )
          .bind(
            `${this.accountId}:${log.date}`,
            this.accountId,
            log.date,
            log.caloriesKcal,
            log.proteinG ?? null,
            log.fatG ?? null,
            log.carbsG ?? null,
            log.dayType ?? "push",
            log.partialLog ? 1 : 0,
            log.dayClosed && !log.partialLog ? 1 : 0,
            log.partialLog ? "incomplete_explicit" : log.dayClosed ? "closed_explicit" : "open",
            now,
            now,
            now,
          ),
      ),
    ];

    await this.db.batch(statements);
    return { accountId: this.accountId, state, updatedAt: now };
  }

  private parseCheckin(input: unknown): { checkin: NutritionCheckinRecord; state?: unknown } {
    const v = object(input);
    if (v.accountId !== undefined && v.accountId !== this.accountId) {
      throw new AuthError("Аккаунт изменился. Открой вкладку питания заново.", 401);
    }
    const c = v.checkin !== undefined ? object(v.checkin) : v;
    const optNum = (val: unknown, min: number, max: number) =>
      val === undefined || val === null ? null : num(val, min, max);
    const checkin: NutritionCheckinRecord = {
      checkinDate: calendarDate(c.checkinDate, "checkinDate"),
      engineMode: oneOf(c.engineMode, ENGINE_MODES, "engineMode"),
      tdeeStatus: str(c.tdeeStatus, 60, 1),
      goalMode: oneOf(c.goalMode, GOAL_MODES, "goalMode"),
      priorTdeeKcal: Math.round(num(c.priorTdeeKcal, 500, 15000)),
      adaptiveTdeeKcal: Math.round(num(c.adaptiveTdeeKcal, 500, 15000)),
      uncertaintySdKcal: optNum(c.uncertaintySdKcal, 0, 5000),
      confidence: round2(num(c.confidence, 0, 1)),
      trendWeightKg: round1(num(c.trendWeightKg, 25, 350)),
      ratePctPerWeek: round2(num(c.ratePctPerWeek, -10, 10)),
      nextTargetKcal:
        c.nextTargetKcal === null || c.nextTargetKcal === undefined
          ? null
          : Math.round(num(c.nextTargetKcal, 800, 8000)),
      kcalDeltaHint: optNum(c.kcalDeltaHint, -3000, 3000),
      safetyFloorKcal: Math.round(num(c.safetyFloorKcal, 800, 6000)),
      safetyFloorHit: optionalBool(c.safetyFloorHit, false),
      achievedEaKcalPerKgFfm: optNum(c.achievedEaKcalPerKgFfm, 0, 200),
      neatPlateauDetected: optionalBool(c.neatPlateauDetected, false),
      dietBreakRecommended: optionalBool(c.dietBreakRecommended, false),
      dietBreakReason:
        c.dietBreakReason === null || c.dietBreakReason === undefined
          ? null
          : str(c.dietBreakReason, 120, 1),
      energyStatus: oneOf(c.energyStatus, ENERGY_STATUSES, "energyStatus"),
      capacityMultiplier: round2(num(c.capacityMultiplier, 0.7, 1.25)),
      adjustmentReason: str(c.adjustmentReason, 200, 1),
    };
    return { checkin, state: v.state };
  }

  async listCheckins(limit = 12): Promise<{ accountId: string; checkins: NutritionCheckinRecord[] }> {
    const safeLimit = Math.max(1, Math.min(52, Math.floor(limit)));
    const rows = await this.db
      .prepare("SELECT * FROM nutrition_checkins WHERE user_id = ? ORDER BY checkin_date DESC LIMIT ?")
      .bind(this.accountId, safeLimit)
      .all<NutritionCheckinRow>();
    return {
      accountId: this.accountId,
      checkins: rows.results.map((r) => ({
        checkinDate: r.checkin_date,
        engineMode: r.engine_mode,
        tdeeStatus: r.tdee_status,
        goalMode: (r.goal_mode_v2 ?? r.goal_mode) as GoalMode,
        priorTdeeKcal: r.prior_tdee_kcal,
        adaptiveTdeeKcal: r.adaptive_tdee_kcal,
        uncertaintySdKcal: r.uncertainty_sd_kcal,
        confidence: r.confidence,
        trendWeightKg: r.trend_weight_kg,
        ratePctPerWeek: r.rate_pct_per_week,
        nextTargetKcal: r.next_target_kcal,
        kcalDeltaHint: r.kcal_delta_hint,
        safetyFloorKcal: r.safety_floor_kcal,
        safetyFloorHit: r.safety_floor_hit === 1,
        achievedEaKcalPerKgFfm: r.achieved_ea_kcal_kg_ffm,
        neatPlateauDetected: r.neat_plateau_detected === 1,
        dietBreakRecommended: r.diet_break_recommended === 1,
        dietBreakReason: r.diet_break_reason,
        energyStatus: r.energy_status,
        capacityMultiplier: r.capacity_multiplier,
        adjustmentReason: r.adjustment_reason,
        createdAt: r.created_at,
      })),
    };
  }

  async saveCheckin(input: unknown): Promise<{ accountId: string; checkin: NutritionCheckinRecord }> {
    const { checkin, state } = this.parseCheckin(input);
    if (state !== undefined) {
      await this.save({ accountId: this.accountId, state });
    } else {
      const existingProfile = await this.db
        .prepare("SELECT 1 FROM nutrition_profiles WHERE user_id = ?")
        .bind(this.accountId)
        .first<{ 1: number }>();
      if (!existingProfile) {
        throw new InputError("Сначала сохрани профиль питания");
      }
    }
    const now = Date.now();
    await this.db
      .prepare(
        `INSERT INTO nutrition_checkins (
          id, user_id, checkin_date, engine_mode, tdee_status, goal_mode, goal_mode_v2,
          prior_tdee_kcal, adaptive_tdee_kcal, uncertainty_sd_kcal, confidence,
          trend_weight_kg, rate_pct_per_week, next_target_kcal, kcal_delta_hint,
          safety_floor_kcal, safety_floor_hit, achieved_ea_kcal_kg_ffm,
          neat_plateau_detected, diet_break_recommended, diet_break_reason,
          energy_status, capacity_multiplier, adjustment_reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, checkin_date) DO UPDATE SET
          engine_mode = excluded.engine_mode,
          tdee_status = excluded.tdee_status,
          goal_mode = excluded.goal_mode,
          goal_mode_v2 = excluded.goal_mode_v2,
          prior_tdee_kcal = excluded.prior_tdee_kcal,
          adaptive_tdee_kcal = excluded.adaptive_tdee_kcal,
          uncertainty_sd_kcal = excluded.uncertainty_sd_kcal,
          confidence = excluded.confidence,
          trend_weight_kg = excluded.trend_weight_kg,
          rate_pct_per_week = excluded.rate_pct_per_week,
          next_target_kcal = excluded.next_target_kcal,
          kcal_delta_hint = excluded.kcal_delta_hint,
          safety_floor_kcal = excluded.safety_floor_kcal,
          safety_floor_hit = excluded.safety_floor_hit,
          achieved_ea_kcal_kg_ffm = excluded.achieved_ea_kcal_kg_ffm,
          neat_plateau_detected = excluded.neat_plateau_detected,
          diet_break_recommended = excluded.diet_break_recommended,
          diet_break_reason = excluded.diet_break_reason,
          energy_status = excluded.energy_status,
          capacity_multiplier = excluded.capacity_multiplier,
          adjustment_reason = excluded.adjustment_reason`,
      )
      .bind(
        `${this.accountId}:${checkin.checkinDate}`,
        this.accountId,
        checkin.checkinDate,
        checkin.engineMode,
        checkin.tdeeStatus,
        toLegacyGoalMode(checkin.goalMode),
        checkin.goalMode,
        checkin.priorTdeeKcal,
        checkin.adaptiveTdeeKcal,
        checkin.uncertaintySdKcal ?? null,
        checkin.confidence,
        checkin.trendWeightKg,
        checkin.ratePctPerWeek,
        checkin.nextTargetKcal,
        checkin.kcalDeltaHint ?? null,
        checkin.safetyFloorKcal,
        checkin.safetyFloorHit ? 1 : 0,
        checkin.achievedEaKcalPerKgFfm ?? null,
        checkin.neatPlateauDetected ? 1 : 0,
        checkin.dietBreakRecommended ? 1 : 0,
        checkin.dietBreakReason,
        checkin.energyStatus,
        checkin.capacityMultiplier,
        checkin.adjustmentReason,
        now,
      )
      .run();

    return { accountId: this.accountId, checkin: { ...checkin, createdAt: now } };
  }
}
