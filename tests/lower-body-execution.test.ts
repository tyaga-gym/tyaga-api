import test from "node:test";
import assert from "node:assert/strict";
import { makeWorkout } from "@tyaga-app/core/lib/model";
import { InputError, validAgentExecution, validRoutine, validWorkout } from "../server/validation";
import { BiomechanicsAgentService } from "../server/BiomechanicsAgentService";

const now = new Date("2026-11-10T12:00Z");
function sample() {
  const w = makeWorkout(["squat", "legpress", "rdl", "calf-standing-machine"], [], "UTC", false, now);
  for (const e of w.exercises) e.sets = [{ ...e.sets[0], done: true, warmup: false, weight: 50, reps: 8, rir: 2 }];
  const [squat, press, hinge, calf] = w.exercises;
  squat.sets[0].execution = { squatDepth: "below" };
  press.execution = { footHeight: "mid", stance: "на ширине плеч" };
  press.sets[0].execution = { footHeight: "low", pressDepth: "moderate", rom: "full" };
  hinge.sets[0].execution = { rdlKnee: "bent", tempo: "3-0-1" };
  calf.sets[0].execution = { calfKnee: "straight" };
  return w;
}

test("Сервер сохраняет технику на обоих уровнях в тренировке и шаблоне, не заполняя пропуски", () => {
  const w = sample();
  const saved = validWorkout(JSON.parse(JSON.stringify(w)), { now });
  const routine = validRoutine({ id: "legs", revision: 1, name: "Ноги", days: [1], notes: "", progression: "repeat",
    repMin: 8, repMax: 10, restSeconds: 90, incrementKg: 2.5, exercises: saved.exercises }, new Map());
  for (const { exercises } of [saved, routine]) {
    assert.deepEqual(exercises.map(e => e.execution), w.exercises.map(e => e.execution));
    assert.deepEqual(exercises.map(e => e.sets[0].execution), w.exercises.map(e => e.sets[0].execution));
  }
  assert.ok(routine.exercises.every(e => !e.sets[0].done));
});

test("Неподдерживаемые параметры ног не проходят проверку сервера и агента", () => {
  for (const execution of [{ squatDepth: 120 }, { pressDepth: "below" }, { footHeight: "wide" }, { rdlKnee: "straight" }, { calfKnee: "slight" }]) {
    const w = sample();
    assert.throws(() => validWorkout({ ...w, exercises: [{ ...w.exercises[0], execution }] }, { now }), InputError);
    assert.throws(() => validWorkout({ ...w, exercises: [{ ...w.exercises[0], sets: [{ ...w.exercises[0].sets[0], execution }] }] }, { now }), InputError);
    assert.throws(() => validAgentExecution(execution), InputError);
  }
  assert.deepEqual(validAgentExecution({ shoulderPlaneDeg: 0, stance: "high wide" }), { shoulderPlaneDeg: 0, stance: "high wide" });
  assert.throws(() => validAgentExecution({ shoulderPlaneDeg: 91 }), InputError);
});

test("Агент применяет глубину поверх базового дескриптора, не смешивая её с пиком и следующей записью", async () => {
  const db = { prepare: () => ({ bind: () => ({ first: async () => null }) }) } as unknown as D1Database;
  const service = new BiomechanicsAgentService(db, "athlete");
  const run = (pressDepth: string) => service.resolve({ queryText: "legpress", executionProfile: validAgentExecution({ pressDepth, footHeight: "high" }) });
  const shallow = await run("shallow");
  const deep = await run("deep");
  assert.equal(shallow.solved.stretchScore, 1);
  assert.equal(deep.solved.stretchScore, 3);
  assert.equal(deep.solved.regions.quads_vasti, 1);
  assert.equal(shallow.solved.resistanceProfile, deep.solved.resistanceProfile);
  assert.deepEqual((await run("shallow")).solved, shallow.solved);
});
