import test from "node:test";
import assert from "node:assert/strict";
import { EXERCISES, exerciseById } from "@tyaga-app/core/lib/catalog";
import { makeExerciseEntry } from "@tyaga-app/core/lib/model";
import { findFits, fitTargets } from "@tyaga-app/core/domain/ExerciseFit";
import { ExerciseSwap } from "@tyaga-app/core/domain/ExerciseSwap";
import { validRoutine } from "../server/validation";

function check(oldId: string, nextId: string) {
  const entry = makeExerciseEntry(oldId);
  const current = exerciseById(oldId)!;
  const next = exerciseById(nextId)!;
  entry.sets.forEach(row => {
    if (current.recording.loadMode === "assisted_bodyweight") row.assistanceKg = 35;
    if (current.recording.laterality === "unilateral") row.performedSides = "left";
    row.execution = { startAngle: 10, endAngle: 70, rom: "custom", tempo: "2-1-2" };
  });
  const target = makeExerciseEntry(nextId);
  target.sets = ExerciseSwap.routineSets(entry.sets, next);
  const routine = validRoutine({ id: "selection", revision: 1, name: "День", days: [1], notes: "", progression: "repeat",
    repMin: 6, repMax: 10, restSeconds: 90, incrementKg: 2.5, exercises: [target] }, new Map());
  const saved = routine.exercises[0];
  assert.equal(saved.exerciseId, nextId);
  assert.equal(saved.sets.length, entry.sets.length);
  saved.sets.forEach((s, index) => {
    assert.equal(s.weight, 0);
    assert.notEqual(s.id, entry.sets[index].id);
    assert.equal(s.done, false);
    assert.equal(s.assistanceKg, next.recording.loadMode === "assisted_bodyweight" ? 0 : undefined);
    assert.equal(s.performedSides, undefined);
    assert.deepEqual(s.execution, { tempo: "2-1-2" });
  });
  assert.equal(entry.sets[0].execution?.startAngle, 10);
}

test("Сохранение замены: помощь гравитрона не принадлежит подтягиванию без помощи и обратно", () => {
  check("pullup-assisted", "pullup");
  check("pullup", "pullup-assisted");
});

test("Все предлагаемые пары проходят проверку программы: нет чужой стороны, углов, величины помощи и личных замеров", () => {
  const encountered = new Set<string>();
  for (const source of EXERCISES) for (const muscle of fitTargets(source)) {
    const result = findFits({ source, pool: EXERCISES, nowMs: 1, profile: { measurements: { armCm: 67, femurCm: 52, tibiaCm: 40 } } },
      { target: muscle.id, broaden: true });
    for (const { exercise } of result.items) {
      const pair = `${source.id}:${exercise.id}`;
      if (encountered.has(pair)) continue;
      encountered.add(pair);
      check(source.id, exercise.id);
    }
  }
  assert.ok(encountered.size > 400);
  assert.ok(encountered.has("pullup:pullup-assisted"));
  assert.ok(encountered.has("pullup-assisted:pullup"));
  assert.ok(encountered.has("db-row:row"));
});
