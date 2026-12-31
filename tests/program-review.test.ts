import test from "node:test";
import assert from "node:assert/strict";
import { EXERCISES } from "@tyaga-app/core/lib/catalog";
import { makeExerciseEntry } from "@tyaga-app/core/lib/model";
import { TrainingProgram } from "@tyaga-app/core/domain/TrainingProgram";
import { prepareReviewDraft, reviewProgram } from "@tyaga-app/core/domain/ProgramReview";
import { validRoutine } from "../server/validation";

test("Разбор недели: после проверки черновика сервером сохраняются все показанные изменения, а не замеры", () => {
  const base = { workouts: [], timeZone: "Europe/Astrakhan", nowMs: Date.parse("2026-11-09T14:00Z"),
    profile: { longLevers: true, measurements: { femurCm: 53.4, tibiaCm: 39.7, upperArmCm: 38.2, armCm: 69.5 } } };
  const all = EXERCISES.filter(e => e.recording.type !== "duration");
  const modes = new Set<boolean>();
  const kinds = new Set<string>();
  let checked = 0;
  for (const [i] of all.entries()) {
    // Соседние и отдалённые варианты каталога; все упражнения попадают в начало одного дня.
    for (const [step, days] of [[1, [0]], [3, [0, 3]], [19, [1, 5]]] as [number, number[]][]) {
      const exercises = [0, 1, 2, 3].map(n => makeExerciseEntry(all[(i + n * step) % all.length].id));
      const day = { ...TrainingProgram.empty(), revision: 1, name: "День", days, exercises };
      const input = { ...base, routines: [day] };
      const initial = reviewProgram(input);
      for (const change of initial.changes) {
        const draft = prepareReviewDraft(input, change);
        assert.ok(draft);
        const body = JSON.stringify(draft);
        assert.doesNotMatch(body, /measurements|longLevers|femurCm|tibiaCm|upperArmCm|review|effects|nextId/);
        const saved = validRoutine(JSON.parse(body), new Map());
        const updated = reviewProgram({ ...base, routines: [saved] });
        assert.equal(updated.total, initial.total);
        assert.equal(updated.unknown, 0);
        for (const before of initial.areas) {
          const after = updated.areas.find(a => a.region === before.region)!;
          assert.equal(after.units, change.effects.find(e => e.label === before.label)?.after ?? before.units, `${change.nextId}: ${before.label}`);
          if (before.direct) assert.ok(after.direct);
        }
        if (change.positionEffect) {
          const after = updated.positions.find(p => p.label === change.positionEffect!.label)!;
          for (const row of change.positionEffect.rows) assert.equal(after[row.position], row.after);
        }
        modes.add(change.transfer);
        kinds.add(change.kind);
        checked++;
      }
    }
  }
  assert.ok(checked > 300);
  assert.deepEqual(modes, new Set([true, false]));
  assert.deepEqual(kinds, new Set(["length", "support", "coverage"]));
});
