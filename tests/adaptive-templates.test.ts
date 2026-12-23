import assert from "node:assert/strict";
import test from "node:test";
import { validRoutine, validWorkout } from "../server/validation";
import { adaptiveDays, adaptiveRoutine, type AdaptiveVariant } from "@tyaga-app/core/domain/AdaptiveTemplates";
import { LaidDupPlan } from "@tyaga-app/core/domain/LaidDupPlan";
import { TrainingCalendar } from "@tyaga-app/core/domain/TrainingCalendar";
import { TrainingProgram } from "@tyaga-app/core/domain/TrainingProgram";
import { addCalendarDays } from "@tyaga-app/core/lib/calendar";
import type { Routine } from "@tyaga-app/core/lib/types";

const start = "2025-12-29";
const create = (variant: AdaptiveVariant, extras = true, schedule = true) => adaptiveDays(variant, extras)
  .flatMap(day => day ? [validRoutine(adaptiveRoutine(variant, day, schedule, start), new Map())] : []);
const sessions = (routines: Routine[]) => routines.map(r => new TrainingProgram(r).start([], "UTC", addCalendarDays(start, r.days[0] ?? 0)));
const counts = (routines: Routine[]) => sessions(routines).map(w => w.exercises.reduce((n, e) => n + e.sets.filter(s => !s.warmup).length, 0));

for (const [variant, expected] of [
  ["Balanced", [19, 19, 16, 16, 19]], ["Classic", [17, 16, 16, 17, 16, 16]], ["Express", [19, 19, 19, 18]],
] as const) {
  test(`${variant}: preview, API validation and launched sessions agree with and without extras`, () => {
    assert.deepEqual(counts(create(variant)), expected);
    for (const extras of [true, false]) {
      const days = create(variant, extras);
      assert.deepEqual(counts(days), adaptiveDays(variant, extras).flatMap(d => d ? [d.sets] : []));
      assert.equal(counts(days).reduce((a,b) => a+b), expected.reduce<number>((a,b) => a+b, 0) - (extras ? 0 : 13));
      for (const w of sessions(days)) {
        assert.ok(w.exercises.every(e => e.sets.every(s => !s.done && !s.weight && !s.reps && s.rir === null)));
        assert.ok(w.exercises.every(e => e.repMin && e.repMax && e.repMin < e.repMax));
        const pairs = w.exercises.flatMap(e => e.supersetId ? [e.supersetId] : []);
        for (const id of pairs) assert.equal(pairs.filter(x => x === id).length, 2);
        if (variant !== "Express") assert.equal(pairs.length, 0);
      }
    }
    assert.equal(TrainingCalendar.next(create(variant, true, false), start), undefined);
  });
}

test("Balanced (5d) and DUP v2 (6d): full weekly plans differ in volume and bench frequency", () => {
  const balanced = create("Balanced");
  const v2 = LaidDupPlan.routines({ startMonday: start, version: "v2", extras: true, light: true,
    maxes: { bench: 90, squat: 110, deadlift: 130, ohp: 40 } });
  assert.deepEqual(counts(v2), [21, 19, 19, 21, 23, 21]);
  const exposures = (r: Routine[]) => sessions(r).filter(w => w.exercises.some(e => e.exerciseId === "bench")).length;
  assert.deepEqual([exposures(v2), exposures(balanced)], [1, 2]);
  assert.deepEqual(balanced.map(r => r.days), [[0],[1],[3],[4],[5]]);
  const rows = balanced.flatMap(r => r.exercises.filter(e => e.exerciseId === "row-chest-supported"));
  assert.match(rows[0].execution!.grip!, /ближе/);
  assert.match(rows[1].execution!.grip!, /стороны/);
});

test("Balanced: no transfer between heavy and volume bench, double progression still works on the same day", () => {
  const [a,,b] = create("Balanced");
  const heavy = new TrainingProgram(a), volume = new TrainingProgram(b);
  const w = heavy.start([], "UTC", start, start);
  w.exercises = [w.exercises[0]];
  w.exercises[0].sets = w.exercises[0].sets.map(s => ({ ...s, weight: 80, reps: 6, rir: 2, done: true }));
  const history = [validWorkout(w, { now: new Date("2025-12-30T12:00Z") })];
  assert.equal(heavy.start(history, "UTC", "2026-01-05").exercises[0].sets[0].weight, 82.5);
  assert.equal(volume.start(history, "UTC", "2026-01-01").exercises[0].sets[0].weight, 0);
  assert.equal(volume.weightHints(history, "UTC", "2026-01-01")[0].source, "none");
  assert.equal(volume.weightSources(history, "UTC", "2026-01-01")[0], "plan");
});

test("Classic: rolling rest days, move, completion, skip and reset across year and DST boundaries", () => {
  const classic = create("Classic");
  const date = (n: number) => addCalendarDays(start,n);
  assert.deepEqual(TrainingCalendar.onDate(classic, date(-6)), []);
  assert.equal(TrainingCalendar.next(classic, date(-35))?.date, start);
  for (let i = 0; i < 165; i++) {
    const slots = TrainingCalendar.onDate(classic, date(i));
    const off = i % 4 === 3;
    assert.equal(slots.length, off ? 0 : 1);
    if (!off) assert.equal(slots[0].routine.eightDayCycle?.day, i % 8 + 1);
    assert.equal(TrainingCalendar.next(classic,date(i - 1))?.date, date(off ? i+1 : i));
  }
  const first = classic[0];
  const moved = TrainingCalendar.withOverride(first, date(8), date(7), []);
  const skipped = TrainingCalendar.withOverride(moved, date(16), null, []);
  const slot = TrainingCalendar.next([skipped], start)!;
  assert.deepEqual([slot.date,slot.originalDate],[date(7),date(8)]);
  const w = new TrainingProgram(skipped).start([], "UTC", slot.date, slot.originalDate);
  assert.equal(TrainingCalendar.next([skipped], start, [w])?.date, date(24));
  const restored = TrainingCalendar.withOverride(skipped, date(8), undefined, []);
  assert.equal(TrainingCalendar.next([restored], start)?.date, date(8));
  assert.throws(() => TrainingCalendar.withOverride(first, date(7), null, []));
  for (const patch of [{ days: [1] }, { eightDayCycle: { start, day: 9 } }, { eightDayCycle: { start: "2026-02-31", day: 5 } }, { historyScope: "global" }])
    assert.throws(() => validRoutine({ ...first, ...patch }, new Map()));
});

test("dated muscle audit: eight-day schedule, moved slots, no warm-ups or unscheduled templates", async () => {
  const { HypertrophyAuditEngine } = await import("@tyaga-app/core/domain/HypertrophyAuditEngine");
  const engine = new HypertrophyAuditEngine();
  const bench = create("Balanced")[0];
  const r = { ...bench, days: [], eightDayCycle: { start, day: 1 }, exercises: [bench.exercises[0]] };
  const volume = (routine: Routine, weekFrom = start) => engine.auditRoutines([routine], { weekFrom }).totalSets;
  assert.equal(volume(r), 4);
  assert.equal(volume(r, addCalendarDays(start, 1)), 0);
  const moved = TrainingCalendar.withOverride(r, start, addCalendarDays(start, 7), []);
  assert.equal(volume(moved), 0);
  assert.equal(volume(moved, addCalendarDays(start, 7)), 8);
  assert.equal(volume({ ...r, eightDayCycle: undefined }), 0);
  assert.equal(volume({ ...r, exercises: r.exercises.map(e => ({ ...e, sets: e.sets.map(s => ({ ...s, warmup: true })) })) }), 0);
});
