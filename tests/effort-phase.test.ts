import assert from "node:assert/strict";
import test from "node:test";
import { makeWorkout, type Exercise, type SetEntry, type Workout } from "@tyaga-app/core/lib/model";
import type { SyncDoc } from "../server/SyncService";
import { setup } from "./fixtures/api";

const phases = ["start", "early", "middle", "finish", "even"] as const;
const noPhase = (value: unknown) => assert.doesNotMatch(JSON.stringify(value), /hardestPhase/);
const observed = (w: Workout) => w.exercises[0].sets.map(s => s.hardestPhase);
function session() {
  const w = makeWorkout(["bench"], [], "UTC");
  w.exercises[0].sets = phases.map((hardestPhase, i) => ({
    id: `s${i}`, weight: 65, reps: 6, done: true, warmup: false, rir: i ? 2 : null, hardestPhase,
    ...(i ? { kind: "normal" as const } : {}),
  }));
  return w;
}

const routine = (w: Workout) => ({ id: "routine", name: "Верх", revision: 0, notes: "", days: [1],
  progression: "repeat", repMin: 6, repMax: 10, restSeconds: 90, incrementKg: 2.5, exercises: w.exercises });

function doc(kind: "workout" | "routine", payload: { id: string; date?: string }): SyncDoc {
  const versionAt = new Date().toISOString();
  return { kind, id: payload.id, versionAt, deleted: false, row: { id: payload.id, revision: 1,
    updated_at: versionAt, payload: JSON.stringify(payload), ...(payload.date ? { date: payload.date } : {}) } };
}

test("Отметка фазы переживает запись и повторное чтение, удаляется без подстановки из истории", async () => {
  const { call, db } = await setup();
  try {
    const w = session();
    const saved = await call<{ workout: Workout }>("a", "/api/workouts", "PUT", w);
    assert.equal(saved.status, 200);
    assert.deepEqual(observed(saved.data.workout), phases);
    const read = async () => (await call<{ workouts: Workout[] }>("a", "/api/data")).data.workouts[0];
    const current = await read();
    assert.deepEqual(observed(current), phases);
    assert.equal(current.exercises[0].sets[0].rir, null);
    const next = makeWorkout(["bench"], [current], "UTC");
    assert.equal(next.exercises[0].sets[0].weight, 65);
    noPhase(next);

    delete current.exercises[0].sets[0].hardestPhase;
    current.exercises[0].sets[1].hardestPhase = "finish";
    assert.equal((await call("a", "/api/workouts", "PUT", current)).status, 200);
    const edited = await read();
    assert.deepEqual(observed(edited), [undefined, "finish", ...phases.slice(2)]);
    assert.equal((await call("a", "/api/workouts", "PUT", w)).status, 409);
    const invalid = structuredClone(edited);
    Object.assign(invalid.exercises[0].sets[1], { hardestPhase: "late" });
    assert.equal((await call("a", "/api/workouts", "PUT", invalid)).status, 400);
    assert.deepEqual(await read(), edited);
    for (const s of edited.exercises[0].sets) delete s.hardestPhase;
    assert.equal((await call("a", "/api/workouts", "PUT", edited)).status, 200);
    noPhase(await read());
  } finally { db.close(); }
});

test("Неизвестная фаза не заменяет запись ни при сохранении, ни при синхронизации, ни при восстановлении", async () => {
  const { call, db } = await setup();
  try {
    const w = session();
    const backup = () => ({ format: "tyaga", workouts: [{ ...w, nativeId: w.id, sourceKey: `tyaga|${w.id}` }] });
    for (const hardestPhase of ["", "top", " even ", "toString", 0, true, null, ["middle"], { phase: "early" }]) {
      Object.assign(w.exercises[0].sets[0], { hardestPhase });
      assert.equal((await call("a", "/api/workouts", "PUT", w)).status, 400);
      assert.equal((await call("a", "/api/sync/apply", "POST", { docs: [doc("workout", w)] })).status, 400);
    }
    assert.equal((await call("a", "/api/import", "POST", backup())).status, 400);
    assert.equal((await call("a", "/api/routines", "PUT", routine(w))).status, 400);
    assert.equal((await call("a", "/api/sync/apply", "POST", { docs: [doc("routine", routine(w))] })).status, 400);
    assert.deepEqual((await call("a", "/api/data")).data.workouts, []);
    w.exercises[0].sets[0].hardestPhase = "start";
    assert.equal((await call("a", "/api/import", "POST", backup())).status, 200);
    const snapshot = await call<{ workouts: Workout[] }>("a", "/api/data");
    assert.deepEqual(observed(snapshot.data.workouts[0]), phases);
  } finally { db.close(); }
});

test("В рабочей записи и синхронизации остаются только фазы выполненных обычных повторов, в плане — ни одной", async () => {
  const { call, db } = await setup();
  try {
    const w = session();
    const stale: Partial<SetEntry>[] = [
      { done: false }, { warmup: true }, { warmup: true, kind: "reactivation" }, { kind: "dropset" },
      { kind: "myorep" }, { done: false, droppedBy: "stop_set", reps: 0 }, { laidV2: { suppressed: true } },
    ];
    const sets = w.exercises[0].sets;
    stale.forEach((s, i) => sets.push({ ...sets[0], ...s, id: `stale-${i}` }));
    const matches = await call<{ matches: { Plank: Exercise[] } }>("a", "/api/exercises/resolve", "POST", { names: ["Plank"] });
    const plank = matches.data.matches.Plank.find(e => e.source && e.recording.type === "duration")!;
    w.exercises.push({ exerciseId: plank.id, displayNameSnapshot: plank.name, catalogRevision: 3,
      recordingSpecRevision: 3, muscleMappingRevision: 3, sets: [{ ...sets[0], id: "hold", reps: 1, weight: 0, durationSeconds: 40 }] });
    const check = (v: Workout) => {
      assert.deepEqual(observed(v), [...phases, ...stale.map(() => undefined)]);
      assert.equal(v.exercises[1].sets[0].durationSeconds, 40);
      noPhase(v.exercises[1]);
    };
    const saved = await call<{ workout: Workout }>("a", "/api/workouts", "PUT", w);
    assert.equal(saved.status, 200);
    check(saved.data.workout);
    const plan = await call("a", "/api/routines", "PUT", routine(w));
    assert.equal(plan.status, 200);
    noPhase(plan.data);
    const docs = [doc("workout", { ...w, id: "synced" }), doc("routine", { ...routine(w), id: "plan" })];
    assert.equal((await call("a", "/api/sync/apply", "POST", { docs })).data.applied, 2);
    const feed = await call<{ docs: SyncDoc[] }>("a", "/api/sync/changes?since=0");
    const payload = (id: string) => JSON.parse(String(feed.data.docs.find(d => d.id === id)?.row?.payload));
    check(payload("synced"));
    noPhase(payload("plan"));
    noPhase((await call("a", "/api/product")).data.routines);
  } finally { db.close(); }
});

test("Личные отметки не попадают в карточку, ленту, разбор напарника, общую программу или чужой журнал", async () => {
  const { call, ids, db } = await setup();
  try {
    const ownerId = ids.get("a")!;
    const w = session();
    assert.equal((await call("a", "/api/workouts", "PUT", w)).status, 200);
    assert.equal((await call("b", "/api/friends/requests", "POST", { profileId: ownerId })).status, 200);
    assert.equal((await call("a", `/api/friends/connections/${ids.get("b")}`, "PUT", {})).status, 200);
    const detail = `/api/friends/workouts/${w.id}`;
    assert.equal((await call("outsider", detail)).status, 404);
    const peerDraft = structuredClone(w);
    for (const set of peerDraft.exercises[0].sets) delete set.hardestPhase;
    const denied = await call("b", "/api/workouts", "PUT", peerDraft);
    assert.equal(denied.status, 403);
    noPhase(denied.data);
    for (const [user, path] of [["guest", `/api/profiles/${ownerId}`], ["b", "/api/data"], ["b", "/api/sync/changes?since=0"],
      ["b", `/api/friends/athletes/${ownerId}/workouts?profile=1`], ["b", detail], ["b", "/api/friends"]]) {
      const view = await call(user, path);
      assert.equal(view.status, 200);
      noPhase(view.data);
    }
    const payload = { routines: [routine(w)] };
    const share = await call<{ id: string }>("a", "/api/friends/programs", "POST", {
      kind: "routine", title: "Верх", friendIds: [ids.get("b")], payload,
    });
    assert.equal(share.status, 200);
    noPhase(db.exec("SELECT payload FROM shared_programs"));
    // Legacy clients could previously store arbitrary nested properties in a shared program.
    db.run("UPDATE shared_programs SET payload=? WHERE id=?", [JSON.stringify(payload), share.data.id]);
    const friends = await call<{ sharedPrograms: { payload: typeof payload }[] }>("b", "/api/friends");
    assert.equal(friends.data.sharedPrograms[0].payload.routines[0].name, "Верх");
    noPhase(friends.data);
  } finally { db.close(); }
});
