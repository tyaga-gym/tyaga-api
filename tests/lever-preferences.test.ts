import test from "node:test";
import assert from "node:assert/strict";
import type { UserPreferencesPayload } from "@tyaga-app/core/domain/UserPreferences";
import { setup } from "./fixtures/api";

type Result = { accountId: string; preferences: UserPreferencesPayload | null };
const values = { femurCm: 45.5, tibiaCm: 15, armCm: 100, torsoCm: 55, ankleLeftCm: 0, ankleRightCm: 30,
  upperArmCm: 34.5, forearmCm: 27.1 };
const path = "/api/preferences";

test("API настроек: старый клиент сохраняет новый блок и последующее удаление, не мешая другим настройкам", async () => {
  const { call, db, ids } = await setup();
  try {
    const accountId = ids.get("a")!;
    const put = (preferences: unknown) => call<Result>("a", path, "PUT", { accountId, preferences });
    const profile = { leverMeasurements: values, longLevers: true, biacromialCm: 41.5 };
    assert.equal((await put(profile)).status, 200);
    const old = await put({ exerciseNotes: { squat: "новая запись" }, biacromialCm: 42 });
    assert.equal(old.status, 200);
    assert.deepEqual(old.data.preferences?.leverMeasurements, values);
    const saved = await call<Result>("a", path);
    assert.deepEqual(saved.data.preferences, old.data.preferences);
    assert.equal(saved.data.preferences?.biacromialCm, 42);
    assert.equal(saved.data.preferences?.exerciseNotes.squat, "новая запись");
    assert.deepEqual((await put({ leverMeasurements: { armCm: 60 } })).data.preferences?.leverMeasurements, { armCm: 60 });
    assert.equal((await put({ leverMeasurements: null })).data.preferences?.leverMeasurements, null);
    assert.equal((await call<Result>("a", path, "PUT", { longLevers: true })).data.preferences?.leverMeasurements, null);
    assert.equal((await call<Result>("a", path)).data.preferences?.leverMeasurements, null);
    const legacy = await call<Result>("b", path, "PUT", { longLevers: true });
    assert.equal(Object.hasOwn(legacy.data.preferences!, "leverMeasurements"), false);
  } finally { db.close(); }
});

test("API настроек: длины плеча и предплечья не заполняют длину до хвата или ширину плеч и не переключают режим", async () => {
  const { call, db, ids } = await setup();
  try {
    const accountId = ids.get("a")!;
    const saveAndRead = async (leverMeasurements: unknown, biacromialCm: number | null) => {
      const saved = await call<Result>("a", path, "PUT", { accountId, preferences: { leverMeasurements, biacromialCm, longLevers: false } });
      assert.equal(saved.status, 200);
      const { preferences } = (await call<Result>("a", path)).data;
      assert.deepEqual(preferences?.leverMeasurements, leverMeasurements);
      assert.equal(preferences?.biacromialCm, biacromialCm);
      assert.equal(preferences?.longLevers, false);
    };
    await saveAndRead({ armCm: 69.5 }, 40.5);
    await saveAndRead({ upperArmCm: 10, forearmCm: 65 }, null);
    await saveAndRead({ upperArmCm: 65, forearmCm: 10, armCm: 69.5 }, 30);
    await saveAndRead({ upperArmCm: 34.5, forearmCm: 27.1 }, 60);
    await saveAndRead({ forearmCm: 27.1 }, 40.5);
    await saveAndRead(null, 40.5);
  } finally { db.close(); }
});

test("API настроек: повреждённые или неизвестные замеры не переписывают ни профиль, ни заметки", async () => {
  const { call, db, ids } = await setup();
  try {
    const accountId = ids.get("a")!;
    const put = (leverMeasurements: unknown, note = "исходное") => call<Result>("a", path, "PUT", {
      accountId, preferences: { leverMeasurements, exerciseNotes: { squat: note } },
    });
    const saved = await put(values);
    assert.equal(saved.status, 200);
    for (const raw of [false, "", [], {}, { secret: 1 }, { armCm: "44" }, { femurCm: 14.9 }, { tibiaCm: 100.1 },
      { ...values, upperArmCm: 9.9 }, { ...values, forearmCm: 65.1 }, { ...values, upperArmCm: "32.5" },
      { ...values, upperArmCm: 33.25 }, { ...values, forearmCm: 26.75 }, { ...values, biacromialCm: 40.5 },
      { ankleLeftCm: -1 }, { ankleRightCm: 30.1 }, { torsoCm: 55.55 }, { armCm: 55, femurCm: 0 }, { ...values, extra: 0 }]) {
      assert.equal((await put(raw, "не должно сохраниться")).status, 400, JSON.stringify(raw));
    }
    assert.deepEqual((await call<Result>("a", path)).data, saved.data);
  } finally { db.close(); }
});

test("API настроек: замеры доступны только своему аккаунту, не попадают в карточку по ссылке или историю напарника", async () => {
  const { call, db, ids } = await setup();
  try {
    const accountId = ids.get("a")!;
    const input = { accountId, preferences: { leverMeasurements: values } };
    assert.equal((await call("a", path, "PUT", input)).status, 200);
    assert.equal((await call("guest", path)).status, 401);
    assert.equal((await call("b", path, "PUT", input)).status, 401);
    assert.equal((await call("b", path, "PUT", { preferences: input.preferences })).status, 401);
    assert.equal((await call<Result>("b", `${path}?accountId=${accountId}`)).data.preferences, null);
    const read = await call<Result>("a", path);
    assert.equal(read.response.headers.get("Cache-Control"), "no-store");
    assert.equal(read.data.accountId, accountId);
    assert.deepEqual(read.data.preferences?.leverMeasurements, values);
    const guest = await call("guest", `/api/profiles/${accountId}`);
    assert.deepEqual(guest.data, { id: accountId, displayName: "a", canRequest: true });
    const friend = await call("b", `/api/friends/athletes/${accountId}/workouts?profile=1`);
    assert.equal(friend.status, 200);
    assert.doesNotMatch(JSON.stringify(friend.data), /leverMeasurements|femurCm|ankleLeftCm|upperArmCm|forearmCm/);
  } finally { db.close(); }
});
