import assert from "node:assert/strict";
import test from "node:test";
import { validRoutine, validWorkout } from "../server/validation";
import { SyncService } from "../server/SyncService";
import { AnalyticsFacts } from "@tyaga-app/core/domain/AnalyticsFacts";
import { SessionTelemetry } from "@tyaga-app/core/domain/SessionTelemetry";
import { WorkoutFlow } from "@tyaga-app/core/domain/WorkoutFlow";
import { WorkoutSession } from "@tyaga-app/core/domain/WorkoutSession";
import { makeWorkout } from "@tyaga-app/core/lib/model";
import type { Routine, SetEntry, SetTiming } from "@tyaga-app/core/lib/types";

function seedTiming(completedAtMs: number): SetTiming {
  return {
    startedAtMs: null,
    completedAtMs,
    estimatedWorkSec: 28,
    plannedRestSec: 135,
    localRestSec: null,
    systemicRestSec: null,
    effectiveRestSec: null,
    overtimeSec: 0,
    restRatio: null,
    restClass: "normal",
    reliability: "passive_reliable",
    restConfidence: 1.0,
    idleGapTrimmedSec: 0,
    userOverrodeIdleAsRest: false,
  };
}

test("v3 API validation preserves set.timing, workout.sessionTiming and kind='reactivation' while keeping reactivation out of working volume", () => {
  const t0 = Date.parse("2026-11-09T10:00:00.000Z");
  const w = makeWorkout(["bench"], [], "UTC");
  w.date = "2026-11-09";
  const [ex] = w.exercises;

  const s1: SetEntry = {
    ...ex.sets[0],
    id: "s1",
    weight: 100,
    reps: 5,
    rir: 2,
    done: true,
    warmup: false,
    timing: seedTiming(t0 + 120_000),
  };
  const react: SetEntry = {
    ...ex.sets[0],
    id: "s-react",
    weight: 65,
    reps: 3,
    rir: null,
    done: true,
    warmup: true,
    kind: "reactivation",
    timing: seedTiming(t0 + 1_200_000),
  };
  const s2: SetEntry = {
    ...ex.sets[0],
    id: "s2",
    weight: 100,
    reps: 5,
    rir: 2,
    done: true,
    warmup: false,
    timing: seedTiming(t0 + 1_320_000),
  };
  ex.sets = [s1, react, s2];

  const computed = SessionTelemetry.computeSessionTiming(w, {
    sessionStartedAtMs: t0,
    sessionFinishedAtMs: t0 + 1_380_000,
    bodyweightTrendKg: 80,
  });
  const enriched = {
    ...w,
    exercises: computed.exercises,
    sessionTiming: computed.summary ?? undefined,
  };

  // WorkoutFlow treats reactivation as non-working (warmup: true)
  const flow = new WorkoutFlow(enriched.exercises);
  assert.equal(flow.workingTotal, 2);
  assert.equal(flow.workingDone, 2);

  // validWorkout accepts reactivation + timing + sessionTiming and preserves them verbatim
  const validated = validWorkout(enriched, { now: new Date("2026-11-10T12:00Z"), timeZone: "UTC" });
  assert.equal(validated.exercises[0].sets[1].kind, "reactivation");
  assert.equal(validated.exercises[0].sets[1].warmup, true);
  assert.equal(validated.exercises[0].sets[0].timing?.completedAtMs, t0 + 120_000);
  assert.equal(validated.exercises[0].sets[2].timing?.restClass, "normal");
  assert.ok(validated.sessionTiming);
  assert.equal(
    validated.sessionTiming.wallClockSec,
    validated.sessionTiming.workSec +
      validated.sessionTiming.restSec +
      validated.sessionTiming.idlePauseSec +
      validated.sessionTiming.tailIdleSec,
  );

  // AnalyticsFacts excludes reactivation from working sets
  const workingFacts = new AnalyticsFacts([validated], {
    now: new Date("2026-11-10T12:00Z"),
    timeZone: "UTC",
  }).sets();
  assert.deepEqual(
    workingFacts.map((f) => f.set.id),
    ["s1", "s2"],
  );

  // Rejects malformed kind='reactivation' with warmup=false
  assert.throws(() =>
    validWorkout(
      {
        ...enriched,
        exercises: [{ ...enriched.exercises[0], sets: [{ ...react, warmup: false }] }],
      },
      { now: new Date("2026-11-10T12:00Z"), timeZone: "UTC" },
    ),
  );

  // WorkoutSession.separateCopy strips transient timing telemetry
  const copied = new WorkoutSession(validated).separateCopy();
  assert.equal(copied.sessionTiming, undefined);
  assert.equal(copied.exercises[0].sets[0].timing, undefined);

  // Routine templates strip per-set timing telemetry
  const routineInput: Routine = {
    id: "r-1",
    name: "Жим",
    notes: "",
    days: [1],
    exercises: validated.exercises,
    restSeconds: 120,
    progression: "double",
    repMin: 6,
    repMax: 10,
    incrementKg: 2.5,
    revision: 0,
    updatedAt: "2026-11-09T10:00:00.000Z",
  };
  const cleanedRoutine = validRoutine(routineInput, new Map());
  assert.equal(cleanedRoutine.exercises[0].sets[0].timing, undefined);
});

test("v3 SyncService validates kind='reactivation' and normalizes set.timing + workout.sessionTiming", async () => {
  const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
  const { readdir, readFile } = await import("node:fs/promises");
  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: [{ modules: true, scriptPath: "dist/server/index.js", compatibilityDate: "2025-09-27", d1Databases: ["DB"] }],
    cf: false,
  }));
  try {
    const db = await mf.getD1Database("DB");
    for (const file of (await readdir("node_modules/@tyaga-app/core/drizzle")).filter((p) => p.endsWith(".sql")).sort()) {
      for (const st of (await readFile(`node_modules/@tyaga-app/core/drizzle/${file}`, "utf8")).split("--> statement-breakpoint").filter((s) => s.trim())) {
        await db.prepare(st.trim()).run();
      }
    }
    const reg = await mf.dispatchFetch("http://localhost/api/auth/register", {
      method: "POST",
      headers: { "oai-authenticated-user-id": "acc-1", Origin: "http://localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ email: "sync@test.example", password: "test account passphrase", displayName: "Sync", timeZone: "UTC" }),
    });
    assert.equal(reg.status, 201);
    const { profile } = (await reg.json()) as { profile: { id: string } };
    const svc = new SyncService(db, profile.id);

    const t0 = Date.parse("2026-11-09T10:00:00.000Z");
    const w = makeWorkout(["bench"], [], "UTC");
    w.date = "2026-11-09";
    w.exercises[0].sets = [
      { ...w.exercises[0].sets[0], id: "s1", weight: 100, reps: 5, done: true, warmup: false, timing: seedTiming(t0 + 60_000) },
      { ...w.exercises[0].sets[0], id: "s-react", weight: 65, reps: 3, done: true, warmup: true, kind: "reactivation", timing: seedTiming(t0 + 180_000) },
    ];
    const computed = SessionTelemetry.computeSessionTiming(w, { sessionStartedAtMs: t0, sessionFinishedAtMs: t0 + 200_000 });
    const payload = { ...w, exercises: computed.exercises, sessionTiming: computed.summary! };

    const applied = await svc.apply({
      docs: [{
        kind: "workout",
        id: w.id,
        versionAt: "2026-11-09T10:05:00.000Z",
        deleted: false,
        row: { id: w.id, date: w.date, payload: JSON.stringify(payload), updated_at: "2026-11-09T10:05:00.000Z", revision: 1 },
      }],
    });
    assert.equal(applied.applied, 1);

    // Rejects reactivation with warmup: false in sync payload
    const badPayload = structuredClone(payload);
    badPayload.exercises[0].sets[1].warmup = false;
    await assert.rejects(() =>
      svc.apply({
        docs: [{
          kind: "workout",
          id: "w-bad-react",
          versionAt: "2026-11-09T10:06:00.000Z",
          deleted: false,
          row: { id: "w-bad-react", date: w.date, payload: JSON.stringify({ ...badPayload, id: "w-bad-react" }), updated_at: "2026-11-09T10:06:00.000Z", revision: 1 },
        }],
      }),
    );
  } finally {
    await mf.dispose();
  }
});
