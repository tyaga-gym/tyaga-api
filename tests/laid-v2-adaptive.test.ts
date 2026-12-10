import assert from "node:assert/strict";
import test from "node:test";
import { validWorkout, validRoutine } from "../server/validation";
import { LaidDupPlan } from "../src/domain/LaidDupPlan";
import { LaidV2Log } from "../src/domain/LaidV2Log";
import { LaidV2Progression } from "../src/domain/LaidV2Progression";
import { OneRepMaxFormulas } from "../src/domain/OneRepMaxFormulas";
import { toProgressionInventory } from "../src/domain/ProgressionEngine";
import { TrainingProgram } from "../src/domain/TrainingProgram";
import { newDraft, parseDraft } from "../src/lib/draft";
import { makeExerciseEntry } from "../src/lib/model";
import type { LaidDay, Routine, SetEntry, Workout } from "../src/lib/types";

const start = "2026-11-30";
const newCycle = () => LaidDupPlan.routines({
  version: "v2", extras: true, light: true, startMonday: start, maxes: { bench: 108, ohp: 40, squat: 100, deadlift: 120 },
});
function at(routine: Routine, date: string, programDate?: string) {
  return new TrainingProgram(routine).start([], "UTC", date, programDate);
}
function completed(set: SetEntry, changes: Partial<SetEntry> = {}, rest = LaidV2Log.target(set)?.restSeconds ?? 120): SetEntry {
  return {
    ...set, done: true, rir: 2, ...changes,
    laidV2: { ...set.laidV2, rirSource: "explicit", startedAt: 10_000_000, endedAt: 10_020_000,
      rest: { source: "measured", ...(set.laidV2?.plan?.role === "top" ? { warmupSeconds: rest } : { sameSeconds: rest }) } },
  };
}
function top(r: Routine, date: string, change?: Partial<SetEntry>, rest?: number): Workout {
  const w = at(r, date);
  const entry = w.exercises[0];
  const set = entry.sets[0];
  return { ...w, exercises: [{ ...entry, sets: [completed(set, { reps: set.reps + 2, rir: 3, ...change }, rest)] }] };
}

test("DUP v2 stores role, exact planned and effective targets, explicit RIR and rests in drafts and the API", () => {
  const cycle = newCycle();
  const session = at(cycle[1], "2026-12-01");
  const entry = session.exercises[0], row = entry.sets[0];
  assert.equal(row.rir, null);
  assert.equal(row.laidV2?.plan?.slot, "push1");
  assert.deepEqual(LaidV2Log.target(row), { loadKg: 102.5, reps: 3, min: 3, max: 3, rir: 2.5, restSeconds: 240 });
  const effective = LaidV2Log.mod(entry, row, { loadKg: 95, rir: 3 }, "readiness");
  assert.equal(effective.laidV2?.plan?.target.loadKg, 102.5);
  assert.equal(effective.laidV2?.plan?.effective?.loadKg, 95);
  const fact = completed(effective, { rir: 0 });
  const next = { ...session, exercises: [{ ...entry, sets: [fact] }] };
  assert.deepEqual(parseDraft(JSON.stringify(newDraft(next)))?.workout.exercises[0].sets[0].laidV2, fact.laidV2);
  assert.deepEqual(validWorkout(next, { now: new Date("2026-12-01T22:00:00Z") }).exercises[0].sets[0].laidV2, fact.laidV2);
  assert.equal(LaidV2Log.actualRir(fact), 0);
  assert.equal(LaidV2Log.actualRir({ ...row, rir: 3 }), null);
  assert.equal(LaidV2Log.mod(entry, fact, { loadKg: 90 }, "adjusted"), fact);
  assert.equal(validRoutine({ ...cycle[1], exercises: next.exercises }, new Map()).exercises[0].sets[0].laidV2, undefined);
});

test("DUP v2 records rest before the next approach, distinguishes warmup and supersets, and has no done-to-done measurement", () => {
  const cycle = newCycle();
  const w = at(cycle[1], "2026-12-01");
  const e = w.exercises[0], t = e.sets[0];
  const warmup = { ...t, id: "WU", warmup: true, done: true, laidV2: { endedAt: 1_000 } };
  const first = { ...t, laidV2: LaidV2Log.begin({ ...w, exercises: [{ ...e, sets: [warmup, t] }] }, e, t, 241_000) };
  assert.deepEqual(first.laidV2.rest, { source: "measured", warmupSeconds: 240, globalSeconds: 240 });
  assert.equal(LaidV2Log.restClass(first), "normal");
  assert.equal(LaidV2Log.restClass({ ...t, done: true, laidV2: { ...t.laidV2, endedAt: 240_000 } }), "unknown");
  const prior = completed(t, { reps: 3 });
  const other = w.exercises.find((e) => e.exerciseId === "incline-db")!;
  const otherSet = { ...other.sets[0], done: true, laidV2: { endedAt: 10_200_000 } };
  const backoff = e.sets[1];
  const work = { ...w, exercises: [{ ...e, sets: [prior, backoff] }, { ...other, sets: [otherSet] }] };
  const between = { ...backoff, laidV2: LaidV2Log.begin(work, e, backoff, 10_260_000) };
  assert.deepEqual(between.laidV2.rest, { source: "measured", sameSeconds: 240, globalSeconds: 60, interveningWork: true });
  assert.equal(LaidV2Log.trustedRest(between), false);
});

test("12 @ 2: short rest asks for more rest, long rest asks for confirmation, and failure never offers more weight", () => {
  const e = at(newCycle()[5], "2026-12-06").exercises.find((e) => e.exerciseId === "facepull-er")!;
  const p = e.sets[1].laidV2!.plan!;
  const baseline: SetEntry = { ...e.sets[1], weight: 20, laidV2: { plan: { ...p, target: { loadKg: 20, reps: 12, min: 12, max: 12, rir: 2, restSeconds: 120 } } } };
  assert.equal(LaidV2Log.restClass(completed(baseline, {}, 90)), "normal");
  assert.equal(LaidV2Log.restClass(completed(baseline, {}, 162)), "normal");
  assert.equal(LaidV2Progression.restAdvice(e, completed(baseline, { reps: 10, rir: 0 }, 60), baseline)?.rest, 120);
  assert.equal(LaidV2Progression.restAdvice(e, completed(baseline, { reps: 14 }, 300), baseline)?.decrease, undefined);
  assert.equal(LaidV2Progression.upgradeAllowed(e, completed(baseline, { reps: 14, rir: 0 })), false);
  assert.equal(LaidV2Progression.upgradeAllowed(e, completed(baseline, { reps: 14, rir: null })), false);
  assert.equal(LaidV2Progression.upgradeAllowed(e, completed(baseline, { reps: 14, rir: 2, weight: 15 })), false);
});

test("DUP v2 uses distinct lifts and slot snapshots, replaces future evidence on edit, never counts resync twice", () => {
  const cycle = newCycle(), bench = cycle[1], ohp = cycle[4], p = bench.periodization!;
  const b1 = top(bench, "2026-12-01"), b2 = top(bench, "2026-12-08");
  const o1 = top(ohp, "2026-12-05"), o2 = top(ohp, "2026-12-12");
  assert.equal(LaidDupPlan.autoMaxes(p, [b1, b1], "2026-12-08"), null);
  assert.equal(LaidDupPlan.autoMaxes(p, [b1, top(bench, "2026-12-08", { weight: 85 })], "2026-12-08"), null);
  const update = LaidDupPlan.autoMaxes(p, [b1, b2], "2026-12-08")!;
  const next = LaidDupPlan.applyAutoMaxes(p, update);
  assert.deepEqual(update.applied.map((i) => [i.lift, i.to]), [["bench", 109.5]]);
  assert.equal(LaidDupPlan.autoMaxes(next, [b1, b2], "2026-12-08"), null);
  const both = LaidDupPlan.autoMaxes(next, [b1, b2, o1, o2], "2026-12-12")!;
  assert.equal(both.maxes.ohp, 40.5);
  assert.equal(both.maxes.bench, 109.5);
  assert.deepEqual(both.v2TmStages, LaidDupPlan.autoMaxes(p, [o2, b2, o1, b1], "2026-12-12")?.v2TmStages);
  const edited = { ...b2, revision: 1, exercises: b2.exercises.map((e) => ({ ...e, sets: e.sets.map((s) => ({ ...s, rir: null })) })) };
  const corrected = LaidDupPlan.autoMaxes(next, [b1, b2, edited], "2026-12-09");
  assert.deepEqual(corrected?.v2TmStages, []);
  assert.equal(corrected?.maxes.bench, 108);
  assert.equal(LaidDupPlan.autoMaxes(next, [b1, edited], "2026-12-15"), null);
  const leg = cycle[3];
  const legs2 = top(leg, "2026-12-04");
  const signals = LaidV2Progression.signals(p, [legs2], "2026-12-04", "squat", "squat", 100, 0, new Set());
  assert.equal(signals[0].status, "up");
  assert.equal(legs2.exercises[0].sets[0].laidV2?.plan?.stimulus, "M");
});

test("DUP v2 does not drop TM after one failed top and ignores shortened rests", () => {
  const bench = newCycle()[1], p = bench.periodization!;
  const down = top(bench, "2026-12-01", { reps: 1, rir: 0 });
  assert.equal(LaidDupPlan.autoMaxes(p, [down], "2026-12-02"), null);
  const short = top(bench, "2026-12-08", { reps: 1, rir: 0 }, 60);
  assert.equal(LaidDupPlan.autoMaxes(p, [down, short], "2026-12-08"), null);
  const repeat = top(bench, "2026-12-08", { reps: 1, rir: 0 });
  assert.equal(LaidDupPlan.autoMaxes(p, [down, repeat], "2026-12-08")?.maxes.bench, 105.5);
});

test("DUP v2 starts new TM after deload and announces actual calendar week", () => {
  const cycle = newCycle(), b = cycle[1], p = b.periodization!;
  const up = LaidDupPlan.autoMaxes(p, [top(b, "2026-12-29"), top(b, "2027-01-05")], "2027-01-05")!;
  assert.equal(up.calendarWeek, 8);
  assert.match(LaidDupPlan.autoNotice(up, undefined, "v2"), /с недели 8/);
  const staged = { ...b, periodization: LaidDupPlan.applyAutoMaxes(p, up) };
  assert.equal(LaidDupPlan.planFor(staged, "2027-01-12")?.heavy.weightKg, 80);
  assert.ok(LaidDupPlan.planFor(staged, "2027-01-19")!.maxKg <= 108 * 1.0125);
  const moved = at(staged, "2027-01-12", "2027-01-05");
  assert.equal(moved.exercises[0].sets[0].laidV2?.plan?.scheduledDate, "2027-01-05");
  assert.equal(moved.exercises[0].sets[0].laidV2?.plan?.wave, 2);
});

test("DUP v2 adapts dumbbell load per hand, without mixed slots or copying overshot reps", () => {
  const cycle = newCycle();
  const logs = (day: LaidDay, date: string, achieved: number, weight: number): Workout => {
    const routine = cycle.find((r) => r.periodization?.day === day)!;
    const w = at(routine, date);
    const e = w.exercises.find((x) => x.exerciseId === "incline-db")!;
    const sets = e.sets.map((s) => {
      const p = s.laidV2!.plan!;
      return completed({ ...s, weight, laidV2: { plan: { ...p, target: { ...p.target, loadKg: weight } } } }, { reps: achieved });
    });
    return { ...w, exercises: [{ ...e, sets }] };
  };
  const rack = toProgressionInventory({ dumbbellStepsKg: [10, 12.5, 25, 27.5, 30, 40] });
  const w1 = logs("push2", "2026-12-05", 12, 25);
  const wrong = logs("push1", "2026-12-06", 14, 40);
  const e = at(cycle[4], "2026-12-12").exercises.find((x) => x.exerciseId === "incline-db")!;
  const history = LaidV2Progression.lastSlotSets([w1, wrong], e, cycle[4].periodization!.cycleId, "push2", "2026-12-12", "2026-12-12");
  const wave = LaidDupPlan.adaptV2AuxSets({ day: "push2", entry: e, inWave: 1, version: "v2", previousSets: history, inv: rack });
  assert.deepEqual(wave.sets.map((s) => [s.weight, s.reps]), [[27.5, 6], [27.5, 6], [27.5, 6]]);
  const easy = logs("push1", "2026-12-01", 14, 25);
  const aux = LaidDupPlan.adaptV2AuxSets({ day: "push1", entry: easy.exercises[0], inWave: 1, version: "v2", previousSets: easy.exercises[0].sets, inv: rack });
  assert.deepEqual(aux.sets.map((s) => [s.weight, s.reps]), [[27.5, 8], [27.5, 8], [27.5, 8]]);
  assert.equal(LaidV2Progression.nextLoad(e, 10, rack, true), 10);
  const assisted = { ...makeExerciseEntry("pullup-assisted"), bodyMassKg: 80 };
  assert.equal(LaidV2Progression.nextLoad(assisted, 20, rack, true), 15);
  assert.equal(LaidV2Progression.nextLoad({ ...assisted, bodyMassKg: undefined }, 20, rack, true), 20);
});

test("DUP v2 converts each anchor once and smooth e1RM never invents body mass or RIR", () => {
  assert.equal(LaidDupPlan.v2TmFromAnchor({ mode: "tested", kg: 120 }), 108);
  assert.equal(LaidDupPlan.v2TmFromAnchor({ mode: "manual", kg: 108 }), 108);
  const base = { weight: 100, reps: 3, rir: null, isWarmup: false, e1rmEligible: true, loadMode: "total_external" as const };
  const r3 = OneRepMaxFormulas.estimateV2(base), r4 = OneRepMaxFormulas.estimateV2({ ...base, reps: 4 });
  assert.equal(r3.effectiveReps, 3);
  assert.equal(r4.effectiveReps, 4);
  assert.ok(r4.e1rm / r3.e1rm < 1.05);
  assert.ok(OneRepMaxFormulas.smoothE1rm(100, 5.01) - OneRepMaxFormulas.smoothE1rm(100, 5) < 0.1);
  assert.equal(OneRepMaxFormulas.estimateV2({ ...base, loadMode: "added_bodyweight" }).e1rm, 0);
  assert.equal(OneRepMaxFormulas.estimateV2({ ...base, loadMode: "assisted_bodyweight", currentBodyweightKg: 80, assistanceKg: 20 }).effectiveWeight, 60);
});

test("DUP v2 rejects a moved heavy leg day beside the same movement during deload", async () => {
  const { TrainingCalendar } = await import("../src/domain/TrainingCalendar");
  const cycle = newCycle();
  assert.equal(TrainingCalendar.v2DeloadCollision(cycle, cycle[0], "2027-01-04", "2027-01-12", []), true);
  assert.equal(TrainingCalendar.v2DeloadCollision(cycle, cycle[0], "2027-01-04", "2027-01-13", []), false);
});

test("DUP v2 describes prior reps only with three independent matching conditions", async () => {
  const { LaidV2Review } = await import("../src/domain/LaidV2Review");
  const day = newCycle()[1];
  const draft = at(day, "2026-12-01");
  const entry = draft.exercises.find((e) => e.exerciseId === "incline-db")!;
  const s = entry.sets[1];
  const plan = s.laidV2!.plan!;
  const set = { ...s, weight: 25, laidV2: { plan: { ...plan, target: { ...plan.target, loadKg: 25 } } } };
  const history = (reps: number, date: string, rest?: number) => ({ ...draft, id: date, date, exercises: [{ ...entry, sets: [completed(set, { reps }, rest)] }] });
  const one = history(9, "2026-12-01"), two = history(11, "2026-12-08"), three = history(10, "2026-12-15");
  assert.equal(LaidV2Review.observedRange([one, two, history(12, "2026-12-16", 300)], entry, set, "2026-12-22"), null);
  assert.deepEqual(LaidV2Review.observedRange([one, two, three], entry, set, "2026-12-22"), [9, 11]);
});

test("DUP v2 never converts a heavier off-plan auxiliary set with missing RIR into a new prescription", () => {
  const entry = at(newCycle()[1], "2026-12-01").exercises.find((e) => e.exerciseId === "incline-db")!;
  const rack = toProgressionInventory({ dumbbellStepsKg: [25, 27.5, 30] });
  const previous = entry.sets.map((set) => {
    const plan = set.laidV2!.plan!;
    return completed({ ...set, laidV2: { plan: { ...plan, target: { ...plan.target, loadKg: 25 } } } }, { weight: 27.5, reps: 14, rir: null });
  });
  const result = LaidDupPlan.adaptV2AuxSets({ day: "push1", entry, inWave: 0, version: "v2", previousSets: previous, inv: rack });
  assert.deepEqual(result.sets.map((s) => s.weight), [25, 25, 25]);
});
