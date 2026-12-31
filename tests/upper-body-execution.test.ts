import test from "node:test";
import assert from "node:assert/strict";
import { makeWorkout } from "@tyaga-app/core/lib/model";
import { InputError, validAgentExecution, validRoutine, validWorkout } from "../server/validation";

const now = new Date("2026-11-10T12:00Z");
const bench = { gripWidthCm: 60.5, pressElbows: "moderate", benchAngle: 0, elbowFlexionDeg: 90 } as const;
const row = { gripWidthCm: 42, elbowPath: "flared", torsoAngle: 45, elbowFlexionDeg: 105 } as const;

test("Запись и программа сохраняют технику жима и тяги, но не замеры тела", () => {
  const w = makeWorkout(["bench", "row-bent-bar"], [], "UTC", false, now);
  const personal = { measurements: { forearmCm: 24.5 }, upperArmCm: 33.2, biacromialCm: 42 };
  [bench, row].forEach((item, index) => {
    const e = w.exercises[index];
    e.execution = { ...personal, ...item };
    e.sets = [{ ...e.sets[0], done: true, warmup: false, weight: 55, reps: 6, rir: 2, execution: { elbowFlexionDeg: 0, ...personal } }];
    assert.deepEqual(validAgentExecution({ ...personal, ...item }), item);
  });
  const saved = validWorkout(JSON.parse(JSON.stringify(w)), { now });
  const routine = validRoutine({ id: "upper", revision: 1, name: "Верх", days: [1], notes: "", progression: "repeat",
    repMin: 6, repMax: 10, restSeconds: 90, incrementKg: 2.5, exercises: w.exercises }, new Map());
  for (const { exercises } of [saved, routine]) {
    assert.deepEqual(exercises.map(e => e.execution), [bench, row]);
    for (const e of exercises) assert.deepEqual(e.sets[0].execution, { elbowFlexionDeg: 0 });
    assert.doesNotMatch(JSON.stringify(exercises), /upperArmCm|forearmCm|biacromialCm|measurements/);
  }
});

test("Запись, подход и разбор агента отклоняют ошибочные параметры, не интерпретируют строки как числа", () => {
  const w = makeWorkout(["bench"], [], "UTC", false, now);
  const [e] = w.exercises;
  for (const execution of [{ gripWidthCm: null }, { gripWidthCm: "55" }, { gripWidthCm: 151 }, { gripWidthCm: -1 },
    { elbowFlexionDeg: "0" }, { elbowFlexionDeg: 151 }, { pressElbows: ["flared"] }, { pressElbows: "toString" }]) {
    assert.throws(() => validAgentExecution(execution), InputError);
    assert.throws(() => validWorkout({ ...w, exercises: [{ ...e, execution }] }, { now }), InputError);
    assert.throws(() => validWorkout({ ...w, exercises: [{ ...e, sets: [{ ...e.sets[0], execution }] }] }, { now }), InputError);
  }
});
