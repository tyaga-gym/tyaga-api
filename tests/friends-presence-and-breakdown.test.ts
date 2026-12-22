import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  FriendsService,
  type FriendAthleteWorkouts,
  type FriendWorkoutBreakdown,
  type FriendsData,
} from "@tyaga-app/core/domain/FriendsService";
import { entrySpec, makeWorkout, type Workout } from "@tyaga-app/core/lib/model";

test("FriendsService.isOnline and liveFocusLabel handle workout activity cleanly", () => {
  const now = 1_750_000_000_000;
  assert.equal(FriendsService.isOnline({ activeUntil: now + 1 }, now), true);
  assert.equal(FriendsService.isOnline({ activeUntil: now }, now), false);
  assert.equal(FriendsService.isOnline({ activeUntil: 0 }, now), false);

  const w = makeWorkout(["bench", "incline-db"], [], "UTC");
  w.name = "   ";
  w.exercises[0].sets[0].done = true;
  w.exercises[0].sets[1].done = true;
  w.exercises[1].sets[0].warmup = true;
  w.exercises[1].sets[0].done = true;
  // bench has 3 working sets (2 done), row has 1 warmup + 2 working sets (0 done) => 2/5 подх.
  assert.equal(FriendsService.liveFocusLabel(w), "Тренировка · 2/5 подх.");

  w.name = "Приватное название незавершённой тренировки";
  assert.equal(FriendsService.liveFocusLabel(w), "Тренировка · 2/5 подх.");
  w.exercises[0].displayNameSnapshot = "Личное название";
  assert.match(FriendsService.liveMovement(w), /Жим.*2\/5 подх/);
  assert.doesNotMatch(FriendsService.liveMovement(w), /Личное/);
  assert.equal(FriendsService.liveFocusLabel({ ...w, exercises: [] }), "Тренируется сейчас");
});

test("FriendsService.workoutBreakdown extracts completed exercises/sets and strips private fields", () => {
  const bench = entrySpec("bench");
  const inclineDb = entrySpec("incline-db");
  const w: Workout = {
    ...makeWorkout([], [], "UTC"),
    name: "Жим и грудь",
    date: "2026-12-01",
    duration: 54,
    notes: "Секретная заметка про самочувствие",
    exercises: [
      {
        ...bench,
        equipmentNote: "Личная пометка грифа",
        progressionNote: "Добавить 2.5",
        bodyMassKg: 88.5,
        machineInstanceId: "m-1",
        machineSnapshot: {
          id: "m-1",
          model: {
            id: "mm-1",
            manufacturer: "Hammer",
            model: "Plate Bench",
            mechanism: "plate_loaded",
            loadSemantics: "plates_added",
          },
          gym: "Тайный зал",
          nickname: "Личный станок",
          aliases: [],
          revision: 1,
        },
        sets: [
          { id: "s0", weight: 40, reps: 10, rir: null, warmup: true, done: true },
          { id: "s1", weight: 100, reps: 5, rir: 2, warmup: false, done: true },
          { id: "s2", weight: 105, reps: 5, rir: 1, warmup: false, done: false },
        ],
      },
      {
        ...inclineDb,
        sets: [
          { id: "q1", weight: 32, reps: 8, rir: 2, warmup: false, done: false },
        ],
      },
    ],
  };

  const breakdown = FriendsService.workoutBreakdown(w, {
    id: w.id,
    athleteId: "a-1",
    displayName: "Костя",
    kudosCount: 2,
    hasGivenKudos: false,
  });

  assert.equal(breakdown.workout.setsCount, 1);
  assert.equal(breakdown.workout.volumeKg, 500);
  assert.equal(breakdown.movements.length, 1);

  const [m] = breakdown.movements;
  assert.equal(m.exerciseId, "bench");
  assert.equal(m.workingSets, 1);
  assert.equal(m.warmupSets, 1);
  assert.equal(m.tonnageKg, 500);
  assert.ok(m.bestE1rmKg !== null && m.bestE1rmKg > 110);
  assert.deepEqual(
    m.sets.map((s) => ({ weightKg: s.weightKg, reps: s.reps, warmup: s.warmup, rir: s.rir })),
    [
      { weightKg: 40, reps: 10, warmup: true, rir: null },
      { weightKg: 100, reps: 5, warmup: false, rir: 2 },
    ],
  );

  const serialized = JSON.stringify(breakdown);
  assert.ok(!serialized.includes("Секретная заметка"));
  assert.ok(!serialized.includes("Личная пометка"));
  assert.ok(!serialized.includes("Добавить 2.5"));
  assert.ok(!serialized.includes("88.5"));
  assert.ok(!serialized.includes("Тайный зал"));
});

test("friends API: live online workout status, athlete workouts list and authorized breakdown", async () => {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          modules: true,
          scriptPath: "dist/server/index.js",
          compatibilityDate: "2025-09-27",
          d1Databases: ["DB"],
        },
      ],
      cf: false,
    }),
  );
  const db = await mf.getD1Database("DB");
  const cookies = new Map<string, string>();
  const base = "https://tyaga.test";
  const call = (who: string, path = "/api/friends", method = "GET", body?: unknown) =>
    mf.dispatchFetch(base + path, {
      method,
      headers: {
        "oai-authenticated-user-id": who,
        Cookie: cookies.get(who) ?? "",
        Origin: base,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  try {
    for (const file of (await readdir("node_modules/@tyaga-app/core/drizzle")).filter((p) => p.endsWith(".sql")).sort()) {
      for (const statement of (await readFile("node_modules/@tyaga-app/core/drizzle/" + file, "utf8"))
        .split("--> statement-breakpoint")
        .filter((s) => s.trim())) {
        await db.prepare(statement.trim()).run();
      }
    }

    for (const who of ["alice", "bob", "outsider"]) {
      const reg = await call(who, "/api/auth/register", "POST", {
        email: `${who}@example.test`,
        password: "friends test passphrase",
        displayName: who,
        timeZone: "UTC",
      });
      assert.equal(reg.status, 201);
      cookies.set(who, reg.headers.get("Set-Cookie")!.split(";")[0]);
    }

    const aliceInit = (await (await call("alice")).json()) as FriendsData;
    const bobInit = (await (await call("bob")).json()) as FriendsData;
    assert.equal((await call("alice", "/api/friends/requests", "POST", { code: bobInit.me.inviteCode })).status, 200);
    const historyPath = `/api/friends/athletes/${encodeURIComponent(bobInit.me.id)}/workouts`;
    assert.equal((await call("alice", historyPath)).status, 404, "an invitation does not grant access");
    assert.equal((await call("bob", `/api/friends/connections/${aliceInit.me.id}`, "PUT", {})).status, 200);

    // Bob starts an active workout -> marked online with live focus
    assert.equal(
      (
        await call("bob", "/api/friends/status", "PUT", {
          source: "workout",
          inGym: true,
          gym: "Не раскрывать зал",
          focus: "Тренировка · 2/6 подх.",
        })
      ).status,
      200,
    );
    const aliceWhileLive = (await (await call("alice")).json()) as FriendsData;
    assert.equal(aliceWhileLive.friends.length, 1);
    assert.equal(
      FriendsService.isOnline(aliceWhileLive.friends[0], aliceWhileLive.serverTime),
      true,
    );
    assert.equal(aliceWhileLive.friends[0].focus, "Тренировка · 2/6 подх.");
    assert.equal(aliceWhileLive.friends[0].gym, "");
    assert.ok(aliceWhileLive.friends[0].activeUntil <= aliceWhileLive.serverTime + FriendsService.workoutPresenceMs);
    assert.deepEqual(((await (await call("outsider")).json()) as FriendsData).friends, []);

    // Bob saves a completed workout and goes offline
    const bobWorkout = {
      ...makeWorkout(["bench", "pushup"], [], "UTC"),
      name: "Силовой жим",
      duration: 45,
      notes: "private buddy notes",
    };
    bobWorkout.exercises[0].equipmentNote = "private grip note";
    bobWorkout.exercises[0].sets[0].weight = 90;
    bobWorkout.exercises[0].sets[0].reps = 5;
    bobWorkout.exercises[0].sets[0].done = true;
    bobWorkout.exercises[1].bodyMassKg = 92.75;
    bobWorkout.exercises[1].sets[0].reps = 15;
    bobWorkout.exercises[1].sets[0].done = true;

    assert.equal((await call("bob", "/api/workouts", "PUT", bobWorkout)).status, 200);
    assert.equal(
      (await call("bob", "/api/friends/status", "PUT", { inGym: false, source: "workout" })).status,
      200,
    );

    const aliceAfter = (await (await call("alice")).json()) as FriendsData;
    assert.equal(
      FriendsService.isOnline(aliceAfter.friends[0], aliceAfter.serverTime),
      false,
    );

    // Alice can inspect Bob's workouts list and single workout breakdown
    const listRes = await call(
      "alice",
      `/api/friends/athletes/${encodeURIComponent(bobInit.me.id)}/workouts`,
    );
    assert.equal(listRes.status, 200);
    const athleteWorkouts = (await listRes.json()) as FriendAthleteWorkouts;
    assert.equal(athleteWorkouts.athlete.id, bobInit.me.id);
    assert.equal(athleteWorkouts.workouts.length, 1);
    assert.equal(athleteWorkouts.workouts[0].id, bobWorkout.id);

    const detailRes = await call(
      "alice",
      `/api/friends/workouts/${encodeURIComponent(bobWorkout.id)}`,
    );
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.headers.get("Cache-Control"), "no-store");
    const detail = (await detailRes.json()) as FriendWorkoutBreakdown;
    assert.equal(detail.workout.id, bobWorkout.id);
    assert.equal(detail.movements.length, 2);
    assert.equal(detail.movements[0].exerciseId, "bench");
    assert.equal(detail.movements[0].sets.length, 1);
    assert.equal(detail.movements[0].sets[0].weightKg, 90);
    assert.equal(detail.movements[1].exerciseId, "pushup");
    assert.equal(detail.movements[1].sets[0].reps, 15);
    const rawDetail = JSON.stringify(detail);
    assert.ok(!rawDetail.includes("private buddy notes"));
    assert.ok(!rawDetail.includes("private grip note"));
    assert.ok(!rawDetail.includes("bodyMassKg"));
    assert.ok(!rawDetail.includes("92.75"));
    assert.ok(!rawDetail.includes("@example.test"));

    // Outsider is blocked from viewing Bob's workout list or breakdown
    assert.equal(
      (
        await call(
          "outsider",
          `/api/friends/athletes/${encodeURIComponent(bobInit.me.id)}/workouts`,
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await call(
          "outsider",
          `/api/friends/workouts/${encodeURIComponent(bobWorkout.id)}`,
        )
      ).status,
      404,
    );

    // After unfriending, Alice is also blocked
    assert.equal(
      (
        await call(
          "alice",
          `/api/friends/connections/${encodeURIComponent(bobInit.me.id)}`,
          "DELETE",
          {},
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await call(
          "alice",
          `/api/friends/athletes/${encodeURIComponent(bobInit.me.id)}/workouts`,
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await call(
          "alice",
          `/api/friends/workouts/${encodeURIComponent(bobWorkout.id)}`,
        )
      ).status,
      404,
    );
  } finally {
    await mf.dispose();
  }
});
