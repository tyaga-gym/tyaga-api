import assert from "node:assert/strict";
import test from "node:test";
import { validWorkout, validRoutine } from "../server/validation";
import { AnalyticsFacts } from "@tyaga-app/core/domain/AnalyticsFacts";
import { LaidDupPlan } from "@tyaga-app/core/domain/LaidDupPlan";
import { LaidV2Log } from "@tyaga-app/core/domain/LaidV2Log";
import { LaidV2Progression } from "@tyaga-app/core/domain/LaidV2Progression";
import { OneRepMaxFormulas } from "@tyaga-app/core/domain/OneRepMaxFormulas";
import { toProgressionInventory } from "@tyaga-app/core/domain/ProgressionEngine";
import { TrainingProgram } from "@tyaga-app/core/domain/TrainingProgram";
import { newDraft, parseDraft } from "@tyaga-app/core/lib/draft";
import { makeExerciseEntry } from "@tyaga-app/core/lib/model";
import type { LaidDay, Routine, SetEntry, Workout } from "@tyaga-app/core/lib/types";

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

  // Antagonist superset (ohp-bar + row) must NOT falsely flag interveningWork via shared secondary "shoulders"
  const ohpCycle = newCycle()[4];
  const ohpW = at(ohpCycle, "2026-12-05");
  const ohpEntry = ohpW.exercises.find((x) => x.exerciseId === "ohp-bar")!;
  const rowEntry = at(newCycle()[2], "2026-12-03").exercises.find((x) => x.exerciseId === "row-chest-supported")!;
  const ohpPrior = completed(ohpEntry.sets[0], { reps: 5 });
  const rowPartner = { ...rowEntry.sets[0], done: true, laidV2: { endedAt: 10_200_000 } };
  const supersetW = { ...ohpW, exercises: [{ ...ohpEntry, sets: [ohpPrior, ohpEntry.sets[1]] }, { ...rowEntry, sets: [rowPartner] }] };
  const nextOhp = LaidV2Log.begin(supersetW, ohpEntry, ohpEntry.sets[1], 10_260_000);
  assert.equal(nextOhp.rest?.source, "measured");
  assert.equal(nextOhp.rest?.source === "measured" ? Boolean(nextOhp.rest.interveningWork) : true, false);
});

test("DUP v2 keeps independent measured rest when set-duration timestamps are malformed", () => {
  const rest = { source: "measured" as const, sameSeconds: 120, globalSeconds: 90, warmupSeconds: 60, interveningWork: true as const };
  for (const value of [
    { startedAt: 99, endedAt: 10, rest },
    { startedAt: "discarded", endedAt: Number.NaN, rest },
    { rest },
  ]) {
    assert.deepEqual(LaidV2Log.normalize(value)?.rest, rest);
  }
});

test("12 @ 2: short rest asks for more rest, long rest asks for confirmation, and failure never offers more weight", () => {
  const e = at(newCycle()[5], "2026-12-06").exercises.find((e) => e.exerciseId === "facepull-er")!;
  const p = e.sets[1].laidV2!.plan!;
  const baseline: SetEntry = { ...e.sets[1], weight: 20, laidV2: { plan: { ...p, target: { loadKg: 20, reps: 12, min: 12, max: 12, rir: 2, restSeconds: 120 } } } };
  assert.equal(LaidV2Log.restClass(completed(baseline, {}, 90)), "normal");
  assert.equal(LaidV2Log.restClass(completed(baseline, {}, 162)), "normal");
  assert.equal(LaidV2Progression.restAdvice(e, completed(baseline, { reps: 10, rir: 0 }, 60), baseline)?.rest, 180);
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
  const { TrainingCalendar } = await import("@tyaga-app/core/domain/TrainingCalendar");
  const cycle = newCycle();
  assert.equal(TrainingCalendar.v2DeloadCollision(cycle, cycle[0], "2027-01-04", "2027-01-12", []), true);
  assert.equal(TrainingCalendar.v2DeloadCollision(cycle, cycle[0], "2027-01-04", "2027-01-13", []), false);
});

test("DUP v2 describes prior reps only with three independent matching conditions", async () => {
  const { LaidV2Review } = await import("@tyaga-app/core/domain/LaidV2Review");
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

function prescribedTop(r: Routine, date: string, rir: number | null, rest?: number): Workout {
  const w = at(r, date);
  const e = w.exercises[0];
  return { ...w, exercises: [{ ...e, sets: [completed(e.sets[0], { rir }, rest)] }] };
}

test("DUP v2: two easier top sets at prescribed reps are actionable in all waves, within-target RIR is not", () => {
  const r = newCycle()[1], p = r.periodization!;
  for (const [first, second, onTarget, easier] of [
    ["2026-12-01", "2026-12-08", 3, 4],
    ["2026-12-22", "2026-12-29", 2, 3],
    ["2027-01-19", "2027-01-26", 1, 3],
  ] as const) {
    const a = prescribedTop(r, first, easier), b = prescribedTop(r, second, easier);
    const change = LaidDupPlan.autoMaxes(p, [b, a], second);
    assert.equal(change?.maxes.bench, 109.5, first);
    assert.equal(LaidDupPlan.maxesFor(LaidDupPlan.applyAutoMaxes(p, change!), change!.fromWeek - 1).bench, 108);
    assert.equal(LaidDupPlan.autoMaxes(LaidDupPlan.applyAutoMaxes(p, change!), [a, b], second), null);
    assert.equal(LaidDupPlan.autoMaxes(p, [prescribedTop(r, first, onTarget), prescribedTop(r, second, onTarget)], second), null);
    assert.equal(LaidDupPlan.autoMaxes(p, [a, prescribedTop(r, second, onTarget)], second), null);
    assert.equal(LaidDupPlan.autoMaxes(p, [a, b], second, { minorMode: true }), null);
  }
});

test("DUP v2: reserve alone cannot compensate for lighter weight, missing facts, repeated attempts or failure", () => {
  const r = newCycle()[1], p = r.periodization!;
  const a = prescribedTop(r, "2026-12-01", 4), b = prescribedTop(r, "2026-12-08", 4);
  const original = b.exercises[0].sets[0];
  for (const patch of [
    { weight: original.weight - 2.5 }, { reps: original.reps - 1 }, { rir: 0 }, { rir: null },
    { warmup: true }, { done: false }, { laidV2: { ...original.laidV2, rirSource: undefined } },
    { laidV2: { ...original.laidV2, suppressed: true as const } }, { laidV2: { ...original.laidV2, rest: undefined } },
  ]) {
    const invalid = { ...b, exercises: [{ ...b.exercises[0], sets: [{ ...original, ...patch }] }] };
    assert.equal(LaidDupPlan.autoMaxes(p, [a, invalid], b.date), null, JSON.stringify(patch));
  }
  assert.equal(LaidDupPlan.autoMaxes(p, [a, { ...a, id: "copy", date: b.date, programDate: a.date }], b.date), null);
  assert.equal(LaidDupPlan.autoMaxes(p, [a, { ...b, date: a.date, programDate: b.date }], b.date), null);
  assert.equal(LaidDupPlan.autoMaxes(p, [a, b, { ...b, revision: 1, exercises: [] }], b.date), null);
  assert.equal(LaidDupPlan.autoMaxes({ ...p, painFlags: ["bench"] }, [a, b], b.date), null);
  assert.equal(LaidDupPlan.autoMaxes({ ...p, calibrationLifts: ["bench"] }, [a, b], b.date), null);
});

test("DUP v2: plan, saved routines, substitution slots and started week agree with the optional calf/core block", () => {
  for (const extras of [true, false]) {
    const cycle = LaidDupPlan.routines({ version: "v2", extras, light: true, startMonday: start, maxes: newCycle()[0].periodization!.maxes });
    const preview = LaidDupPlan.weeklyMuscleVolume({ version: "v2", extras });
    assert.equal(preview.totalSets, extras ? 124 : 104);
    assert.deepEqual(LaidDupPlan.cycleMuscleVolume(cycle), preview);
    const slots = LaidDupPlan.catalogSlots(extras, undefined, "v2");
    assert.equal(slots.reduce((sum, s) => sum + s.weeklySets, 0), preview.totalSets);
    const days = cycle.map((r, i) => {
      assert.equal(validRoutine(r, new Map()).periodization?.extras, extras);
      const day = at(r, [start, "2026-12-01", "2026-12-02", "2026-12-04", "2026-12-05", "2026-12-06"][i]);
      assert.deepEqual(day.exercises.map(e => e.exerciseId), r.exercises.map(e => e.exerciseId));
      return day.exercises.reduce((sum, e) => sum + e.sets.filter(s => !s.warmup).length, 0);
    });
    assert.deepEqual(days, extras ? [21, 19, 19, 21, 23, 21] : [13, 19, 19, 13, 19, 21]);
    assert.deepEqual(LaidDupPlan.upgradeCycleToV2(cycle), cycle);
  }
});

test("DUP v2: omitted energy evidence uses the conservative unknown state", () => {
  const cycle = newCycle();
  const bench = cycle[1], squat = cycle[0], p = bench.periodization!;
  const append = (w: Workout, entry: Workout["exercises"][number]): Workout => ({
    ...w,
    exercises: [...w.exercises, entry],
  });
  const squatVolume = (date: string, count: number, rir: number) => {
    const source = at(squat, date).exercises[0];
    const base = source.sets[0];
    return {
      ...source,
      sets: Array.from({ length: count }, (_, index) =>
        completed({ ...base, id: `energy-${date}-${index}` }, { reps: base.reps, rir }),
      ),
    };
  };
  const prior = append(at(squat, "2026-11-30"), squatVolume("2026-11-30", 4, 3));
  const first = append(top(bench, "2026-12-01", { rir: 4 }), squatVolume("2026-12-01", 28, 0));
  const middle = append(at(squat, "2026-12-04"), squatVolume("2026-12-04", 1, 0));
  const second = append(top(bench, "2026-12-08", { rir: 4 }), squatVolume("2026-12-08", 28, 0));
  const workouts = [prior, first, middle, second];
  const today = second.date;
  const updates = (options: Parameters<typeof LaidDupPlan.v2TmChanges>[3]) =>
    LaidDupPlan.v2TmChanges(p, workouts, today, options).updates.map(({ lift, toMax }) => [lift, toMax]);
  const omitted = updates({});
  const unknown = updates({ energyStatus: "unknown" });
  const optimalSurplus = updates({ energyStatus: "optimal_surplus" });

  assert.deepEqual(omitted, unknown);
  assert.deepEqual(unknown, [["squat", 97.5]]);
  assert.deepEqual(optimalSurplus, [["squat", 97.5], ["bench", 109.5]]);
});
test("DUP v2: deficit requires two strong confirmations and never rounds above the cap", () => {
  const r = newCycle()[1], p = r.periodization!;
  const options = { energyStatus: "deficit" as const };
  const a = prescribedTop(r, "2026-12-22", 2.5), b = prescribedTop(r, "2026-12-29", 4);
  assert.equal(LaidDupPlan.autoMaxes(p, [a, b], b.date, options), null);
  const pair = [prescribedTop(r, a.date, 4), b];
  assert.equal(LaidDupPlan.autoMaxes(p, pair, b.date, options)?.maxes.bench, 109);
  assert.equal(LaidDupPlan.autoMaxes(p, pair, b.date, { maxJumpFactor: 1.01 })?.maxes.bench, 109);
});

test("DUP v2: measured pauses up to twice the plan remain useful; a short miss never reduces TM", () => {
  const r = newCycle()[1], p = r.periodization!;
  const a = prescribedTop(r, "2026-12-01", 4, 480), b = prescribedTop(r, "2026-12-08", 4, 360);
  assert.equal(LaidDupPlan.autoMaxes(p, [a, b], b.date)?.maxes.bench, 109.5);
  for (const [seconds, eligible] of [[168, false], [179, false], [180, true]] as const) {
    const sample = prescribedTop(r, a.date, 0, seconds);
    const set = sample.exercises[0].sets[0];
    assert.equal(LaidV2Log.usableTopRest(set), eligible);
    assert.equal(LaidV2Log.restClass(set) === "short", !eligible);
    const missed = prescribedTop(r, b.date, 0);
    assert.equal(!!LaidDupPlan.autoMaxes(p, [sample, missed], b.date), eligible);
  }
  const tooLong = prescribedTop(r, a.date, 4, 481);
  assert.equal(LaidDupPlan.autoMaxes(p, [tooLong, b], b.date), null);
  const e = at(r, a.date).exercises[0];
  const plan = e.sets[1].laidV2!.plan!;
  const miss = completed(e.sets[0], { rir: 0, reps: 1 }, 95);
  const advice = LaidV2Progression.restAdvice(e, miss, e.sets[1]);
  assert.equal(advice?.rest, plan.target.restSeconds + 60);
  assert.equal(advice?.decrease, undefined);
  assert.equal(LaidV2Progression.restAdvice(e, completed(e.sets[0], { rir: 1, reps: 1 }, 95), e.sets[1])?.rest, plan.target.restSeconds);
  assert.equal(LaidV2Progression.restAdvice(e, completed(e.sets[0], { rir: 0 }), e.sets[1])?.decrease, true);
  assert.equal(LaidV2Progression.restAdvice(e, completed(e.sets[0], { rir: 0, reps: 1 }), e.sets[1])?.decrease, true);
  assert.equal(LaidV2Progression.restAdvice(e, miss, { ...e.sets[1], done: true }), null);
  assert.equal(LaidV2Progression.restAdvice(e, miss, { ...e.sets[1], laidV2: { plan, startedAt: 123 } }), null);
  assert.deepEqual(e.sets[1].laidV2?.plan, plan);
});

test("DUP v2 schedule only describes the same confirmed lift pair; short rests and different lifts do not pool", async () => {
  const { BiomechanicsEngine } = await import("@tyaga-app/core/domain/BiomechanicsEngine");
  const cycle = newCycle();
  const a = prescribedTop(cycle[1], "2026-12-01", 4);
  const b = prescribedTop(cycle[1], "2026-12-08", 4);
  const audit = (...ws: Workout[]) => BiomechanicsEngine.auditLaidCycle(cycle, ws, b.date);
  const signals = (...ws: Workout[]) => audit(...ws).topSetFeedback.filter(s => s.id !== "laid-pull-before-legs");
  assert.equal(audit().weeklyAxialSets, LaidDupPlan.cycleMuscleVolume(cycle).axialSets);
  assert.deepEqual(signals(a, b).map(s => s.id), ["laid-bench-up"]);
  assert.deepEqual(signals(a, prescribedTop(cycle[0], "2026-12-07", 4)), []);
  assert.deepEqual(signals(a, prescribedTop(cycle[1], b.date, 4, 50)), []);
  assert.deepEqual(signals(a, b, { ...b, revision: 1, exercises: [] }), []);
});

test("DUP v2: the table uses direct and indirect counts without re-counting primary groups; cues follow the slot", () => {
  const cycle = newCycle();
  const r = cycle[2];
  const row = r.exercises.find(e => e.exerciseId === "row-chest-supported")!;
  const volume = LaidDupPlan.cycleMuscleVolume([{ ...r, exercises: [row] }]);
  const back = volume.muscles.find(m => m.id === "back")!;
  const arm = volume.muscles.find(m => m.id === "biceps")!;
  assert.deepEqual([back.direct, back.indirect, back.sets], [4, 0, 4]);
  assert.deepEqual([arm.direct, arm.indirect, arm.sets], [0, 4, 2]);
  assert.match(LaidDupPlan.exerciseSpec("pull1", row.exerciseId, undefined, "v2").note!, /в стороны/);
  assert.match(LaidDupPlan.exerciseSpec("pull2", row.exerciseId, undefined, "v2").note!, /ближе к корпусу/);
  assert.equal(LaidDupPlan.exerciseSpec("pull2", "row", { [row.exerciseId]: "row" }, "v2").note, undefined);
});

test("DUP v2: the same strong pair does not lose a step for long levers", () => {
  const bench = newCycle()[1];
  const ws = ["2026-12-01", "2026-12-08"].map(d => {
    const w = prescribedTop(bench, d, 3);
    w.exercises[0].sets[0].reps += 3;
    return w;
  });
  const step = (longLevers: boolean) => LaidDupPlan.autoMaxes(bench.periodization!, ws, ws[1].date, { longLevers })?.maxes.bench;
  assert.equal(step(false), 110.5);
  assert.equal(step(true), step(false));
});

test("DUP v2: two easier M/H days need explicit confirmation; the background job preserves an accepted stage", () => {
  const r = newCycle()[1], p = { ...r.periodization!, autoEscalate: true };
  const ws = [prescribedTop(r, "2026-12-08", 4), prescribedTop(r, "2026-12-15", 4)];
  const date = ws[1].date;
  const opts = { automatic: true };
  const suggestions = LaidDupPlan.tmAutoregSuggestions(p, ws, date);
  assert.deepEqual(suggestions.map(x => [x.lift, x.needsConfirmation]), [["bench", true]]);
  assert.equal(LaidDupPlan.autoMaxes(p, ws, date, opts), null);
  const accepted = LaidDupPlan.autoMaxes(p, ws, date)!;
  assert.equal(accepted.maxes.bench, 109.5);
  const saved = validRoutine({ ...r, periodization: LaidDupPlan.applyAutoMaxes(p, accepted) }, new Map());
  assert.equal(LaidDupPlan.autoMaxes(saved.periodization!, ws, date, opts), null);
  assert.equal(LaidDupPlan.maxesFor(saved.periodization!, 3).bench, 109.5);
  assert.equal(LaidDupPlan.autoMaxes(p, [prescribedTop(r, "2026-12-01", 4), ws[0]], ws[0].date, opts)?.maxes.bench, 109.5);
});

test("DUP v2: accepted TM evidence survives reload, but includes neither later results nor facts persisted in the stage", () => {
  const r = newCycle()[1], p = r.periodization!;
  const logs = [top(r,"2026-12-01",{reps: 3, rir: 5}, 400), top(r,"2026-12-08",{reps: 5, rir: 4})];
  const today = "2026-12-08";
  const proposed = LaidDupPlan.v2TmChanges(p, [...logs, top(r,"2026-12-15")], today, {});
  assert.equal(proposed.scheduled.length, 0);
  assert.equal(proposed.updates.length, 1);
  const { pair, improvedOver } = proposed.updates[0].evidence;
  assert.equal(improvedOver, undefined);
  assert.deepEqual(pair.map(s => [s.date,s.reps,s.rir,s.restSeconds,s.normalRest]), [
    ["2026-12-01",3,5,400,false],[today,5,4,210,true],
  ]);
  assert.deepEqual(Object.keys(proposed.stages[0]).sort(), ["evidence","fromWeek","kg","lift"]);
  assert.deepEqual(proposed.stages[0].evidence, ["push1:2026-12-01","push1:2026-12-08"]);
  const applied = { ...p, v2TmStages: structuredClone(proposed.stages) };
  const saved = LaidDupPlan.v2TmChanges(applied, [...logs].reverse(), today, {});
  assert.equal(saved.changed, false);
  assert.deepEqual(saved.updates, []);
  assert.deepEqual(saved.scheduled, proposed.updates);
  const edited = { ...logs[1], revision: 9, exercises: [] };
  assert.deepEqual(LaidDupPlan.v2TmChanges(applied, [...logs,edited], today, {}).scheduled, []);
});

test("DUP v2: compare actual results only against two distinct prior same-stimulus visits, not against planned RIR", () => {
  const r = newCycle()[1], p = r.periodization!;
  const log = ["2026-12-01", "2026-12-08", "2026-12-22", "2026-12-29"].map((date, i) =>
    top(r, date, { rir: i < 2 ? 2 : 4, reps: i % 2 ? 5 : 3 }));
  const signals = LaidDupPlan.v2LiftSignals(p, log, "2026-12-29", "bench", 4);
  assert.equal(signals.length, 4);
  const [s,m,a,b] = signals;
  const result = LaidV2Progression.evidence(signals,[a,b]);
  assert.deepEqual(result.improvedOver, [s,m]);
  // No improvement via RIR alone, a poorer reserve, two days on one date, or a distant low when a newer baseline exists.
  for (const prior of [[s], [s,{...m,date:s.date}], [{...s,weight:a.weight},m], [{...s,rir:5},m],
    [{...s,normalRest:false},m], [{...s,context:"different"},m], [s,m,{...s,date:"2026-12-15",weight:a.weight+1}],
    [{...s,date:"2026-12-18"},m]]) {
    assert.equal(LaidV2Progression.evidence([...prior,a,b],[a,b]).improvedOver, undefined);
  }
});

test("DUP v2: preview compares the same future week on both paths and matches the actual first and back-off sets", () => {
  const cycle = newCycle(), r = cycle[1];
  const p = { ...r.periodization!, deloadWeeks: [3] };
  const change = { lift: "bench" as const, fromMax: 108, toMax: 109.5 };
  const rawWeek = LaidDupPlan.rawWeekStart(p,3);
  assert.equal(rawWeek,4);
  assert.deepEqual(LaidDupPlan.v2TmPreview(p,3,change), []);
  assert.deepEqual(LaidDupPlan.v2TmPreview({ ...p, painFlags:["bench"] },rawWeek,change), []);
  assert.deepEqual(LaidDupPlan.v2TmPreview(p,rawWeek,{ ...change,lift:"squat" }).map(d => d.slot),["legs1","legs2"]);
  const [{before,after}] = LaidDupPlan.v2TmPreview(p,rawWeek,change);
  assert.deepEqual([before.heavy.weightKg,after.heavy.weightKg,before.work.weightKg,after.work.weightKg],[105,107.5,95,95]);
  const logs = [top(r,"2026-12-08",{reps:5,rir:4}),top(r,"2026-12-15",{reps:6,rir:4})];
  const next = { ...p, v2TmStages: LaidDupPlan.v2TmChanges(p,logs,"2026-12-15",{}).stages };
  assert.equal(LaidDupPlan.maxesFor(next,3).bench,change.toMax);
  const sets = at({...r,periodization:next},"2026-12-29").exercises[0].sets;
  assert.deepEqual(sets.map(s => [s.weight,s.reps]), [after.heavy,...Array(after.work.sets).fill(after.work)].map(s => [s.weightKg,s.reps]));
});

test("DUP v2: LaidV2Log.effectiveRir and AnalyticsFacts ignore unconfirmed v2 RIR", () => {
  const r = newCycle()[1];
  const w = at(r, "2026-12-08");
  const baseSet = w.exercises[0].sets[0];
  const unconfirmed: SetEntry = {
    ...baseSet,
    done: true,
    rir: 1,
    laidV2: { ...baseSet.laidV2 },
  };
  const confirmed: SetEntry = {
    ...baseSet,
    id: `${baseSet.id}-confirmed`,
    done: true,
    rir: 1,
    laidV2: { ...baseSet.laidV2, rirSource: "explicit" },
  };
  const legacy: SetEntry = {
    id: "legacy-1",
    weight: 80,
    reps: 5,
    rir: 1,
    warmup: false,
    done: true,
  };
  assert.equal(LaidV2Log.effectiveRir(unconfirmed), null);
  assert.equal(LaidV2Log.effectiveRir(confirmed), 1);
  assert.equal(LaidV2Log.effectiveRir(legacy), 1);
  assert.equal(AnalyticsFacts.isHard(unconfirmed), false);
  assert.equal(AnalyticsFacts.isHard(confirmed), true);
  assert.equal(AnalyticsFacts.isHard(legacy), true);

  const workout: Workout = {
    ...w,
    exercises: [{ ...w.exercises[0], sets: [unconfirmed, confirmed] }],
  };
  const filtered = new AnalyticsFacts([workout], {
    maxRir: 3,
    timeZone: "UTC",
    now: new Date("2026-12-09T12:00Z"),
  }).sets();
  assert.deepEqual(filtered.map((f) => f.set.id), [confirmed.id]);
});
