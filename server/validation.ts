import { canMarkPhase, isEffortPhase } from "@tyaga-app/core/domain/EffortPhase";
import { LaidV2Log } from "@tyaga-app/core/domain/LaidV2Log";
import { SessionTelemetry } from "@tyaga-app/core/domain/SessionTelemetry";
import type { ExecutionProfileV4 } from "@tyaga-app/core/domain/KinematicTypesV4";
import { ExecutionProfile } from "@tyaga-app/core/domain/ExecutionProfile";
import { MachineRegistry } from "@tyaga-app/core/domain/MachineRegistry";
import type { MachineInstance, RoutineOccurrenceOverride, RoutinePeriodization, SetEntry } from "@tyaga-app/core/lib/types";
import { MAX_OCCURRENCE_OVERRIDES } from "@tyaga-app/core/domain/TrainingCalendar";
import { PeriodizationRules } from "@tyaga-app/core/domain/PeriodizationRules";
import { isCalendarDate } from "@tyaga-app/core/lib/calendar";
import {
  exerciseById,
  MUSCLES,
  localDate,
  validTimeZone,
  type Workout,
  type Settings,
  type WorkoutExercise,
  type Exercise,
  type Routine,
  type RoutineCycle,
} from "@tyaga-app/core/lib/model";
export class InputError extends Error {}

/** Only invalid request JSON is a client error; stored JSON is handled separately. */
export function parseRequestJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) throw new InputError("Некорректный JSON");
    throw error;
  }
}

export function isChoice<const T extends string>(value: unknown, choices: readonly T[]): value is T {
  return typeof value === "string" && choices.includes(value as T);
}

/** Date.parse silently rolls e.g. February 30 and 24:00 into another day. */
export function utcMilliseconds(text: string, message: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(text))
    throw new InputError(message);
  const ms = Date.parse(text);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== text.slice(0, 19))
    throw new InputError(message);
  return ms;
}
export const object = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new InputError("Некорректные данные");
  return v as Record<string, unknown>;
};
export function str(v: unknown, max: number, min = 0) {
  if (typeof v !== "string" || v.length > max || v.trim().length < min)
    throw new InputError("Проверьте текстовые поля");
  return v.trim();
}
export function num(v: unknown, min: number, max: number, integer = false) {
  if (
    typeof v !== "number" ||
    !Number.isFinite(v) ||
    v < min ||
    v > max ||
    (integer && !Number.isInteger(v))
  )
    throw new InputError("Проверьте числовые поля");
  return v;
}
function bool(v: unknown) {
  if (typeof v !== "boolean") throw new InputError("Некорректное значение");
  return v;
}
export const validRevision = (v: unknown) => num(v ?? 0, 0, 2147483646, true);
function zone(v: unknown, fallback = "UTC") {
  const value = v === undefined ? fallback : str(v, 80, 1);
  if (!validTimeZone(value))
    throw new InputError(
      "Укажите часовой пояс IANA, например Europe/Amsterdam",
    );
  return value;
}
/** Calendar metadata is date-only, including a move to today from a future plan date. */
export function validProgramDate(value: unknown): string {
  if (typeof value !== "string" || !isCalendarDate(value))
    throw new InputError("Проверь дату тренировки по плану");
  return value;
}
export function validOccurrenceOverrides(value: unknown): RoutineOccurrenceOverride[] {
  if (!Array.isArray(value) || value.length > MAX_OCCURRENCE_OVERRIDES)
    throw new InputError(`В программе должно быть не больше ${MAX_OCCURRENCE_OVERRIDES} разовых правок плана`);
  const seen = new Set<string>();
  const overrides: RoutineOccurrenceOverride[] = [];
  for (const entry of value) {
    const rule = object(entry);
    const from = validProgramDate(rule.from);
    const to = rule.to === null ? null : validProgramDate(rule.to);
    if (seen.has(from)) throw new InputError("Для одной даты указано несколько правок плана");
    seen.add(from);
    if (from !== to) overrides.push({ from, to });
  }
  return overrides.sort((a, b) => a.from.localeCompare(b.from));
}
export function validHardestPhase(value: unknown) {
  if (value === undefined) return;
  if (!isEffortPhase(value)) throw new InputError("Проверь отметку самой трудной части повтора");
  return value;
}

export function validWorkout(
  value: unknown,
  options: {
    now?: Date;
    timeZone?: string;
    importedExercises?: Map<string, Exercise>;
    machines?: Map<string, MachineInstance>;
    allowIncomplete?: boolean;
  } = {},
): Workout {
  const w = object(value);
  const date = str(w.date, 10);
  const timeZone = zone(w.timeZone, options.timeZone);
  const parsedDate = new Date(date + "T12:00:00Z");
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(parsedDate.getTime()) ||
    parsedDate.toISOString().slice(0, 10) !== date
  )
    throw new InputError("Проверьте дату");
  if (date > localDate(options.now ?? new Date(), timeZone))
    throw new InputError(
      "Дата тренировки не может быть в будущем в выбранном часовом поясе",
    );
  if (
    !Array.isArray(w.exercises) ||
    !w.exercises.length ||
    w.exercises.length > 30
  )
    throw new InputError("Добавьте хотя бы одно упражнение");
  const seen = new Set<string>();
  const setIds = new Set<string>();
  const exercises: WorkoutExercise[] = w.exercises.map((value) => {
    const e = object(value);
    const exerciseId = str(e.exerciseId, 80, 1);
    const catalogRevision = num(e.catalogRevision ?? 1, 1, 3, true) as
      | 1
      | 2
      | 3;
    // Release 3 has two kinds of records: curated movements shipped with the
    // app, and per-user wger/custom records that arrive with the request.
    const exercise =
      catalogRevision === 3
        ? (exerciseById(exerciseId, 3) ??
          options.importedExercises?.get(exerciseId))
        : exerciseById(exerciseId, catalogRevision);
    if (
      !exercise ||
      exercise.catalogRevision !== catalogRevision ||
      seen.has(exerciseId)
    )
      throw new InputError("Некорректное упражнение или версия каталога");
    seen.add(exerciseId);
    if (exercise.source && !exercise.source.record.loggable)
      throw new InputError(
        "Эта служебная запись каталога не добавляется в тренировку.",
      );
    const metadata: Omit<WorkoutExercise, "sets"> = { exerciseId };
    if (e.catalogRevision !== undefined) {
      if (
        num(e.recordingSpecRevision, 1, 3, true) !== catalogRevision ||
        num(e.muscleMappingRevision, 1, 3, true) !== catalogRevision
      )
        throw new InputError("Версии упражнения не согласованы");
      metadata.catalogRevision = catalogRevision;
      metadata.recordingSpecRevision = catalogRevision;
      metadata.muscleMappingRevision = catalogRevision;
      metadata.displayNameSnapshot = str(e.displayNameSnapshot, 120, 1);
      if (metadata.displayNameSnapshot !== exercise.name)
        throw new InputError("Название не соответствует версии каталога");
      // Ignore client-provided definitions. Only the immutable database record,
      // or a curated release shipped with the app, is trusted.
      if (catalogRevision === 3 && (exercise.source || exercise.custom))
        metadata.externalDefinition = exercise;
    }
    if (e.muscleModelRevision !== undefined) metadata.muscleModelRevision = num(e.muscleModelRevision,1,1,true) as 1;
    if (e.execution !== undefined) metadata.execution = validExecution(e.execution);
    if (e.supersetId !== undefined) metadata.supersetId = str(e.supersetId, 80, 1);
    if (e.machineInstanceId !== undefined) {
      const id = str(e.machineInstanceId, 80, 1);
      const machine = options.machines?.get(id);
      if (options.machines && !machine) throw new InputError("Выбранный тренажёр недоступен");
      const snapshot = e.machineSnapshot !== undefined ? validMachine(e.machineSnapshot) : machine;
      if (!snapshot || snapshot.id !== id) throw new InputError("Не хватает данных тренажёра");
      if (machine && snapshot.model.id !== machine.model.id) throw new InputError("Снимок относится к другой модели тренажёра");
      metadata.machineInstanceId = id;
      metadata.machineSnapshot = snapshot;
    }
    if (e.equipmentNote !== undefined)
      metadata.equipmentNote = str(e.equipmentNote, 120);
    if (e.progressionNote !== undefined)
      metadata.progressionNote = str(e.progressionNote, 500);
    if (e.repMin !== undefined || e.repMax !== undefined) {
      const repMin = num(e.repMin, 1, 200, true);
      metadata.repMin = repMin;
      metadata.repMax = num(e.repMax, repMin, 200, true);
    }
    if (exercise.recording.laterality === "unilateral") {
      if (!isChoice(e.performedSides, ["both", "left", "right"]))
        throw new InputError("Укажи выполненные стороны");
      metadata.performedSides = e.performedSides;
    } else if (e.performedSides !== undefined)
      throw new InputError("Стороны не поддерживаются этим вариантом");
    if (e.bodyMassKg !== undefined) {
      if (
        !["bodyweight", "added_bodyweight", "assisted_bodyweight"].includes(
          exercise.recording.loadMode,
        )
      )
        throw new InputError("Масса тела не относится к этому правилу записи");
      metadata.bodyMassKg = num(e.bodyMassKg, 20, 500);
    }
    if (!Array.isArray(e.sets) || !e.sets.length || e.sets.length > 30)
      throw new InputError("Добавьте подходы");
    const sets = e.sets.map((value) => {
      const s = object(value);
      const id = str(s.id, 80, 1);
      if (setIds.has(id)) throw new InputError("Повторяющийся ID подхода");
      setIds.add(id);
      const droppedBy = s.droppedBy === undefined ? undefined : s.droppedBy === "stop_set" ? "stop_set" : (() => { throw new InputError("Некорректная причина снятия подхода"); })();
      const done = bool(s.done);
      if (droppedBy && done) throw new InputError("Снятый подход не может быть выполненным");
      const set: SetEntry = {
        id,
        weight: num(s.weight, 0, 1000),
        reps:
          exercise.recording.type === "duration"
            ? 1
            : droppedBy
              ? num(s.reps, 0, 200, true)
              : num(s.reps, 1, 200, true),
        rir: s.rir === null ? null : num(s.rir, 0, 10),
        done,
        warmup: bool(s.warmup),
        ...(droppedBy ? { droppedBy } : {}),
        ...(exercise.recording.loadMode === "assisted_bodyweight"
          ? { assistanceKg: num(s.assistanceKg, 0, 1000) }
          : {}),
        ...(exercise.recording.type === "duration"
          ? { durationSeconds: num(s.durationSeconds, 1, 86400, true) }
          : {}),
        ...(exercise.recording.type === "duration" && s.distanceKm !== undefined
          ? { distanceKm: num(s.distanceKm, 0, 1000) }
          : {}),
      };
      if (s.execution !== undefined) set.execution = validExecution(s.execution);
      const laidV2 = LaidV2Log.normalize(s.laidV2);
      if (laidV2) {
        set.laidV2 = laidV2;
        if (laidV2.plan) set.rir = LaidV2Log.actualRir(set);
      }
      const timing = SessionTelemetry.normalizeSetTiming(s.timing);
      if (timing) set.timing = timing;
      if (s.kind !== undefined) {
        if (!isChoice(s.kind, ["normal", "warmup", "dropset", "myorep", "reactivation"])) throw new InputError("Неизвестный тип подхода");
        set.kind = s.kind;
        if ((set.kind === "warmup" || set.kind === "reactivation") !== set.warmup) throw new InputError("Тип подхода не совпадает с отметкой разминки");
      }
      const phase = validHardestPhase(s.hardestPhase);
      if (phase && canMarkPhase(set)) set.hardestPhase = phase;
      if (s.performedSides !== undefined) {
        if (exercise.recording.laterality !== "unilateral" || !isChoice(s.performedSides, ["both", "left", "right"])) throw new InputError("Проверь стороны подхода");
        set.performedSides = s.performedSides;
      }
      if (
        ["bodyweight", "assisted_bodyweight"].includes(
          exercise.recording.loadMode,
        ) &&
        set.weight !== 0
      )
        throw new InputError("Для этого варианта внешний вес не записывается");
      if (
        exercise.recording.loadMode !== "assisted_bodyweight" &&
        s.assistanceKg !== undefined
      )
        throw new InputError(
          "Помощь поддерживается только в ассистированном варианте",
        );
      return set;
    });
    return { ...metadata, sets };
  });
  if (
    !options.allowIncomplete &&
    !exercises.some((e) => e.sets.some((s) => s.done && !s.warmup))
  )
    throw new InputError("Отметьте хотя бы один выполненный рабочий подход");
  const result: Workout = {
    id: str(w.id, 80, 1),
    name: str(w.name, 120, 1),
    date,
    duration: num(w.duration, 0, 1440),
    notes: str(w.notes, 2000),
    exercises,
    revision: validRevision(w.revision),
  };
  if (w.wearable !== undefined) {
    const h = object(w.wearable);
    if (
      h.provider !== "apple-health" ||
      !isChoice(h.activityType, [
        "HKWorkoutActivityTypeTraditionalStrengthTraining",
        "HKWorkoutActivityTypeFunctionalStrengthTraining",
      ])
    )
      throw new InputError("Нужна силовая тренировка из Apple Health");
    const startedAt = str(h.startedAt, 40, 1),
      endedAt = str(h.endedAt, 40, 1),
      importedAt = str(h.importedAt, 40, 1);
    const start = Date.parse(startedAt),
      end = Date.parse(endedAt);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      !Number.isFinite(Date.parse(importedAt)) ||
      end <= start ||
      end - start > 86400000 ||
      localDate(new Date(start), timeZone) !== date
    )
      throw new InputError(
        "Дата показателей Apple Health должна совпадать с датой тренировки",
      );
    const wearable: NonNullable<Workout["wearable"]> = {
      provider: "apple-health",
      sourceName: str(h.sourceName, 120, 1),
      activityType: h.activityType,
      startedAt,
      endedAt,
      importedAt,
      heartRateSamples: num(h.heartRateSamples, 0, 20000, true),
    };
    if (h.caloriesKcal !== undefined) {
      wearable.caloriesKcal = num(h.caloriesKcal, 0, 10000);
      if (!isChoice(h.energyKind, ["active", "reported"]))
        throw new InputError("Проверь тип энергии Apple Health");
      wearable.energyKind = h.energyKind;
    }
    for (const key of [
      "heartRateAverage",
      "heartRateMin",
      "heartRateMax",
    ] as const)
      if (h[key] !== undefined) wearable[key] = num(h[key], 1, 400);
    if (
      wearable.heartRateMin !== undefined &&
      wearable.heartRateMax !== undefined &&
      wearable.heartRateMin > wearable.heartRateMax
    )
      throw new InputError("Некорректный диапазон пульса");
    result.wearable = wearable;
  }
  if (w.timeZone !== undefined) result.timeZone = timeZone;
  if (w.createdAt !== undefined) {
    const stamp = str(w.createdAt, 40, 1);
    if (!Number.isFinite(Date.parse(stamp)))
      throw new InputError("Проверьте время создания");
    result.createdAt = stamp;
  }
  if (w.analysisVersion !== undefined)
    result.analysisVersion = num(w.analysisVersion, 1, 2, true) as 1 | 2;
  if (w.routineId !== undefined) result.routineId = str(w.routineId, 80, 1);
  if (w.programDate !== undefined) result.programDate = validProgramDate(w.programDate);
  if (w.restSeconds !== undefined)
    result.restSeconds = num(w.restSeconds, 15, 600, true);
  const sessionTiming = SessionTelemetry.normalizeSessionTiming(w.sessionTiming);
  if (sessionTiming) result.sessionTiming = sessionTiming;
  return result;
}
export function validCycle(value: unknown): RoutineCycle {
  const c = object(value);
  const weeks = num(c.weeks, 2, 52, true);
  return {
    weeks,
    deloadWeek: num(c.deloadWeek, 0, weeks - 1, true),
    setFactor: num(c.setFactor, 0.1, 1),
    weightFactor: num(c.weightFactor, 0.1, 1),
    deloadRir: num(c.deloadRir, 0, 10, true),
  };
}
/** Периодизация программы: те же правила, что у клиента (`PeriodizationRules`); текст ошибки — для человека. */
export function validPeriodization(value: unknown): RoutinePeriodization {
  const checked = PeriodizationRules.check(value);
  if (!checked.ok) throw new InputError(checked.message);
  return checked.value;
}
/** Shared by REST, backup restore and device sync. No extra fields on legacy plans. */
export function validRoutineOptions(v: Record<string, unknown>, days: unknown[]): Pick<Routine, "eightDayCycle" | "historyScope"> {
  const options: Pick<Routine, "eightDayCycle" | "historyScope"> = {};
  if (v.historyScope !== undefined) {
    if (v.historyScope !== "routine") throw new InputError("Проверь источник весов программы");
    options.historyScope = v.historyScope;
  }
  if (v.eightDayCycle !== undefined) {
    if (days.length || v.periodization !== undefined || v.cycle !== undefined)
      throw new InputError("Нельзя совместить недельное расписание и цикл из восьми дней");
    const cycle = object(v.eightDayCycle);
    options.eightDayCycle = { start: validProgramDate(cycle.start), day: num(cycle.day, 1, 8, true) };
  }
  return options;
}
export function validRoutine(
  value: unknown,
  importedExercises: Map<string, Exercise>,
  machines?: Map<string, MachineInstance>,
): Routine {
  const v = object(value);
  if (
    !Array.isArray(v.days) ||
    v.days.length > 7 ||
    new Set(v.days).size !== v.days.length
  )
    throw new InputError("Проверь дни программы");
  const repMin = num(v.repMin, 1, 200, true),
    repMax = num(v.repMax, repMin, 200, true);
  if (!isChoice(v.progression, ["repeat", "double"]))
    throw new InputError("Проверь правило прогрессии");
  const exercises = validWorkout(
    {
      id: "routine-validation",
      name: "Программа",
      date: localDate(new Date(), "UTC"),
      duration: 0,
      notes: "",
      exercises: v.exercises,
    },
    { timeZone: "UTC", importedExercises, machines, allowIncomplete: true },
  ).exercises;
  if (!exercises.some((e) => e.sets.some((s) => !s.warmup)))
    throw new InputError("Добавь хотя бы один рабочий подход в программу");
  const overrides = v.occurrenceOverrides === undefined ? [] : validOccurrenceOverrides(v.occurrenceOverrides);
  return {
    id: str(v.id, 80, 1),
    name: str(v.name, 120, 1),
    notes: str(v.notes, 2000),
    days: v.days.map((d) => num(d, 0, 6, true)),
    ...validRoutineOptions(v, v.days),
    ...(overrides.length ? { occurrenceOverrides: overrides } : {}),
    exercises: exercises.map((e) => ({
      ...e,
      sets: e.sets.map(({ laidV2: _laidV2, timing: _timing, hardestPhase: _phase, ...s }) => ({ ...s, done: false })),
    })),
    restSeconds: num(v.restSeconds, 15, 600, true),
    progression: v.progression,
    repMin,
    repMax,
    incrementKg: num(v.incrementKg, 0.25, 50),
    ...(v.cycle !== undefined ? { cycle: validCycle(v.cycle) } : {}),
    ...(v.periodization !== undefined ? { periodization: validPeriodization(v.periodization) } : {}),
    revision: validRevision(v.revision),
  };
}
export function validSettings(value: unknown): Settings {
  const v = object(value);
  const goals = object(v.goals);
  if (!isChoice(v.equipment, ["gym", "dumbbells", "bodyweight"]))
    throw new InputError("Проверьте оборудование");
  if (v.minorMode !== undefined && typeof v.minorMode !== "boolean")
    throw new InputError("Проверьте режим безопасности");
  return {
    goals: Object.fromEntries(
      MUSCLES.map((m) => [m.id, num(goals[m.id], 1, 40, true)]),
    ) as Settings["goals"],
    equipment: v.equipment,
    restSeconds: num(v.restSeconds, 15, 600, true),
    revision: validRevision(v.revision),
    ...(v.timeZone !== undefined ? { timeZone: zone(v.timeZone) } : {}),
    ...(v.minorMode === true ? { minorMode: true } : {}),
  };
}

export function validMachine(value: unknown): MachineInstance {
  try { return MachineRegistry.parse(value); }
  catch (error) { throw new InputError(error instanceof Error ? error.message : "Проверь тренажёр"); }
}
export function validAgentExecution(value: unknown): ExecutionProfileV4 {
  const input = object(value);
  const { rom, ...profile } = validExecution(input);
  if (rom === "custom") throw new InputError("Для этой амплитуды нет кинематической модели");
  return {
    ...profile,
    ...(rom && { rom }),
    ...(input.shoulderPlaneDeg !== undefined && { shoulderPlaneDeg: num(input.shoulderPlaneDeg, 0, 90) }),
  };
}

export function validExecution(value: unknown) {
  try { return ExecutionProfile.parse(value); }
  catch (error) { throw new InputError(error instanceof Error ? error.message : "Проверь выполнение"); }
}
