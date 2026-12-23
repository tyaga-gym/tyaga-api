import assert from "node:assert/strict";
import test from "node:test";
import { validWorkout } from "../server/validation";
import { AnalyticsFacts } from "@tyaga-app/core/domain/AnalyticsFacts";
import { ManualSetEdits } from "@tyaga-app/core/domain/ManualSetEdits";
import { SetPropagation } from "@tyaga-app/core/domain/SetPropagation";
import { WorkoutFlow } from "@tyaga-app/core/domain/WorkoutFlow";
import { WorkoutSession } from "@tyaga-app/core/domain/WorkoutSession";
import { makeWorkout } from "@tyaga-app/core/lib/model";
import type { SetEntry } from "@tyaga-app/core/lib/types";

test("Task 4: droppedBy='stop_set' survives save/validation while staying excluded from flow, edits, propagation and analytics", () => {
  const w = makeWorkout(["bench"], [], "UTC");
  w.date = "2026-11-09";
  const [ex] = w.exercises;
  const doneSet: SetEntry = { ...ex.sets[0], id: "s1", weight: 100, reps: 2, rir: 0, done: true, warmup: false };
  const activeNext: SetEntry = { ...ex.sets[0], id: "s2", weight: 90, reps: 4, rir: null, done: false, warmup: false };
  const emptyFuture: SetEntry = { ...ex.sets[0], id: "s3", weight: 90, reps: 0, rir: null, done: false, warmup: false };
  const droppedSet: SetEntry = {
    ...ex.sets[0],
    id: "s4",
    weight: 90,
    reps: 0,
    rir: null,
    done: false,
    warmup: false,
    droppedBy: "stop_set",
  };
  ex.sets = [doneSet, activeNext, emptyFuture, droppedSet];

  // WorkoutFlow skips droppedSet in counts and navigation
  const flow = new WorkoutFlow(w.exercises);
  assert.equal(flow.workingTotal, 3);
  assert.equal(flow.workingDone, 1);
  assert.equal(flow.after("s3")?.position.set.id, "s2");

  // ManualSetEdits ignores droppedSet even if its weight/reps were touched prior to Stop-Set
  let edits = ManualSetEdits.record(undefined, ex.exerciseId, emptyFuture, { weight: 90 });
  edits = ManualSetEdits.record(edits, ex.exerciseId, droppedSet, { weight: 85 });
  assert.deepEqual(
    ManualSetEdits.unchecked(flow.positions, edits).map((p) => p.set.id),
    [],
  );

  // SetPropagation skips droppedSet
  const propagated = SetPropagation.apply([activeNext, droppedSet], 0, { weight: 85 });
  assert.equal(propagated[1].weight, 90);

  // WorkoutSession.withoutUnperformed strips plain emptyFuture (reps: 0) but retains droppedSet
  const { workout: prepared } = new WorkoutSession(w).withoutUnperformed();
  assert.deepEqual(
    prepared.exercises[0].sets.map((s) => s.id),
    ["s1", "s2", "s4"],
  );
  assert.equal(prepared.exercises[0].sets[2].droppedBy, "stop_set");

  // Server validation accepts droppedBy="stop_set" with reps: 0 and done: false, rejects invalid combinations
  const validated = validWorkout(prepared, { now: new Date("2026-11-10T12:00Z"), timeZone: "UTC" });
  assert.equal(validated.exercises[0].sets[2].droppedBy, "stop_set");
  assert.throws(() =>
    validWorkout(
      {
        ...prepared,
        exercises: [{ ...prepared.exercises[0], sets: [{ ...droppedSet, done: true }] }],
      },
      { now: new Date("2026-11-10T12:00Z"), timeZone: "UTC" },
    ),
  );

  // AnalyticsFacts excludes droppedSet
  const facts = new AnalyticsFacts([validated], {
    now: new Date("2026-11-10T12:00Z"),
    timeZone: "UTC",
  }).sets();
  assert.deepEqual(facts.map((f) => f.set.id), ["s1"]);
});
