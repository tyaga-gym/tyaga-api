import assert from "node:assert/strict";
import test from "node:test";
import { LaidDupPlan } from "@tyaga-app/core/domain/LaidDupPlan";
import { v2RecoveryReview } from "@tyaga-app/core/domain/LaidV2Recovery";
import { TrainingProgram } from "@tyaga-app/core/domain/TrainingProgram";
import { validRoutine } from "../server/validation";
import type { Routine, Workout } from "@tyaga-app/core/lib/types";

const cycle = LaidDupPlan.routines({ version: "v2", extras: true, light: true, startMonday: "2026-10-26",
  maxes: { bench: 108, squat: 135, ohp: 54, deadlift: 162 } });
const today = "2026-11-10";
const history: Workout[] = ["2026-11-02", "2026-11-03", "2026-11-09", today].map((date, i) => {
  const w = new TrainingProgram(cycle[i % 2]).start([], "UTC", date, date);
  const e = w.exercises[0], s = e.sets[0];
  return { ...w, exercises: [{ ...e, sets: [{ ...s, done: true, reps: s.reps - 1, rir: 0,
    laidV2: { ...s.laidV2, rirSource: "explicit", rest: { source: "measured", warmupSeconds: s.laidV2!.plan!.target.restSeconds } } }] }] };
});
function review(logs: Workout[], routines: Routine[] = cycle, date = today) {
  return v2RecoveryReview(LaidDupPlan.cycleState(routines, logs, date), logs, date);
}

test("DUP v2 recovery needs two repeated, recent, comparable declines and does not change the plan", () => {
  const copy = structuredClone(cycle);
  const offer = review([...history, ...history].reverse());
  assert.deepEqual(offer, { next: 3, starts: "2026-11-16", pairs: [
    { lift: "squat", dates: ["2026-11-02", "2026-11-09"] }, { lift: "bench", dates: ["2026-11-03", today] },
  ] });
  assert.deepEqual(cycle, copy);
  assert.equal(review(history.slice(0, 3)), null);
  assert.equal(review(history, cycle, "2026-11-09"), null);
  assert.equal(review(history, cycle, "2026-11-16"), null);
  assert.equal(review(history, LaidDupPlan.withDeloadWeek(cycle, 4, true)), null);
  assert.equal(review(history, LaidDupPlan.withDeloadWeek(cycle, 2, true)), null);
  assert.equal(review(history, cycle.map(r => ({ ...r, periodization: { ...r.periodization!, painFlags: ["bench"] } }))), null);
  for (const kind of ["rest", "rir", "other", "return", "corrected"]) {
    const logs = structuredClone(history);
    const w = logs[3], top = w.exercises[0].sets[0], plan = top.laidV2!.plan!;
    if (kind === "rest") top.laidV2!.rest = { source: "measured", warmupSeconds: 30 };
    if (kind === "rir") top.rir = null;
    if (kind === "other") plan.cycleId = "other";
    if (kind === "return") plan.mode = "return";
    if (kind === "corrected") {
      logs.push({ ...history[3], revision: 1 });
      w.revision = 2;
      top.rir = 3;
      top.reps = plan.target.reps;
    }
    assert.equal(review(logs), null, kind);
  }
});

test("DUP v2 recovery preserves nine work weeks, including an extra week before the final S day", () => {
  const inserted = LaidDupPlan.withDeloadWeek(cycle, 3, true);
  assert.equal(review(history, inserted), null);
  const extended = LaidDupPlan.withDeloadWeek(inserted, 10, true);
  assert.equal(extended.length, 6);
  for (const r of extended) {
    assert.deepEqual(validRoutine(r, new Map()).periodization?.deloadWeeks, [3, 6, 10]);
    const p = r.periodization!;
    assert.equal(LaidDupPlan.totalWeeks(p), 12);
    assert.deepEqual(p.deloadWeeks, [3,6,10]);
    for (let week = 0; week < 9; week++) {
      const raw = LaidDupPlan.rawWeekStart(p, week);
      assert.equal(LaidDupPlan.isDeloadWeek(p, raw), false);
      const pos = LaidDupPlan.weekPosition(p, raw);
      assert.equal(pos.finished, false);
      assert.equal(pos.week, week);
    }
    assert.equal(LaidDupPlan.weekPosition(p, 12).finished, true);
    const day = LaidDupPlan.day(p.day, 3, p.maxes, p);
    if (day.prescriptionMode === "percent_1rm") {
      assert.equal(day.heavy.percent, 75);
      assert.equal(day.work.sets, 1);
    }
  }
  assert.deepEqual(LaidDupPlan.withDeloadWeek(extended, 1, true), []);
  assert.deepEqual(LaidDupPlan.withDeloadWeek(inserted, 3, false), cycle);
});

test("DUP v2 deload updates only default descriptions, including a late week", () => {
  const adjusted = LaidDupPlan.withDeloadWeek(cycle, 3, true);
  assert.ok(adjusted.every(r => r.notes.includes("(11 нед.,")));
  const manual = `${cycle[0].notes} Мой комментарий`;
  const mixed = LaidDupPlan.withDeloadWeek([{ ...cycle[0], notes: manual }, ...cycle.slice(1)], 3, true);
  assert.equal(mixed[0].notes, manual);
  assert.equal(LaidDupPlan.withDeloadWeek(mixed, 3, false)[0].notes, manual);
  const multi = LaidDupPlan.routines({ version: "v2", extras: true, light: true, startMonday: "2026-10-26",
    maxes: cycle[0].periodization!.maxes, deloadWeeks: [3, 6, 10] });
  assert.ok(multi.every(r => r.notes.includes("(12 нед.,")));
});

test("DUP v2 return: weights and set counts agree on tiles, detailed preview and start; scheduled deload wins", () => {
  for (const today of ["2026-11-10", "2026-11-18", "2026-12-01", "2026-12-29"]) {
    const logs = history.slice(0, 1);
    const { plan } = LaidDupPlan.cycleReturnState(cycle, logs, today);
    const state = LaidDupPlan.cycleState(cycle, logs, today);
    const p = state.first;
    assert.ok(plan.active);
    for (const r of cycle) {
      const day = LaidDupPlan.day(r.periodization!.day, state.rawWeek, state.activeMaxes, p);
      const original = structuredClone(day);
      const tile = LaidDupPlan.returnDay(day, plan);
      if (day.prescriptionMode !== "percent_1rm") continue;
      const detailed = LaidDupPlan.dayExercisesPreview(r, state.rawWeek, logs, today, { cycle })[0];
      const started = new TrainingProgram(r).start(logs, "UTC", today, today, { cycle });
      const sets = started.exercises[0].sets.filter(s => !s.warmup);
      assert.equal(sets.length, 1 + tile.work.sets);
      assert.equal(tile.heavy.weightKg, sets[0].weight);
      assert.equal(tile.work.weightKg, sets[1].weight);
      assert.equal(detailed.setsRepsLabel, `1×${tile.heavy.reps} + ${tile.work.sets}×${tile.work.reps}`);
      assert.deepEqual(day, original);
      const deload = LaidDupPlan.day(r.periodization!.day, 6, state.activeMaxes, p);
      assert.equal(LaidDupPlan.returnDay(deload, plan), deload);
    }
  }
});
