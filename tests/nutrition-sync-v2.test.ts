import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import initSqlJs, { type Database } from "sql.js";
import { NutritionRepository } from "../server/NutritionRepository";
import { NutritionSyncV2Repository } from "../server/NutritionSyncV2Repository";
import { FoodCatalogService } from "../server/FoodCatalogService";
import { TelegramLinkService } from "../server/TelegramLinkService";
import type { FoodEntry } from "@tyaga-app/core/domain/NutritionVerifier";

function wrapSqlJsAsD1(sqlDb: Database): D1Database {
  const makeStmt = (query: string, params: unknown[] = []) => {
    const execAll = <T>() => {
      const stmt = sqlDb.prepare(query);
      stmt.bind(params as never[]);
      const results: T[] = [];
      while (stmt.step()) results.push(stmt.getAsObject() as T);
      stmt.free();
      return results;
    };
    const api = {
      bind: (...args: unknown[]) => makeStmt(query, args),
      first: async <T>() => {
        const rows = execAll<T>();
        return (rows[0] ?? null) as T | null;
      },
      all: async <T>() => ({ results: execAll<T>(), success: true, meta: {} }),
      run: async () => {
        const q = query.trim();
        const isReturning = /\bRETURNING\b/i.test(q);
        if (isReturning) {
          const rows = execAll();
          return { results: rows, success: true, meta: { changes: rows.length } };
        }
        sqlDb.run(query, params as never[]);
        const changes = sqlDb.getRowsModified();
        return { results: [], success: true, meta: { changes } };
      },
    };
    return api;
  };
  return {
    prepare: (q: string) => makeStmt(q),
    batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    exec: async (sql: string) => {
      sqlDb.exec(sql);
      return { count: 0, duration: 0 };
    },
  } as unknown as D1Database;
}

async function createTestDb() {
  const SQL = await initSqlJs();
  const raw = new SQL.Database();
  raw.exec("PRAGMA foreign_keys = ON");
  const files = (await readdir("node_modules/@tyaga-app/core/drizzle"))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const text = await readFile(`node_modules/@tyaga-app/core/drizzle/${file}`, "utf8");
    for (const stmt of text.split("--> statement-breakpoint").filter((s) => s.trim())) {
      raw.exec(stmt);
    }
  }
  const db = wrapSqlJsAsD1(raw);
  await db
    .prepare(
      `INSERT INTO accounts (id, platform_id, email, display_name, password_hash, salt, recovery_hash, time_zone, body_mass_kg, revision, created_at)
       VALUES ('u1', 'p1', 'u1@example.com', 'User 1', 'hash', 'salt', 'rec', 'Europe/Moscow', 82, 1, '2027-01-01T00:00:00Z')`,
    )
    .run();
  return { raw, db };
}

function makeFoodEntry(overrides: Partial<FoodEntry> & { id: string; logDate: string; kcal: number }): FoodEntry {
  return {
    id: overrides.id,
    userId: overrides.userId ?? "u1",
    logDate: overrides.logDate,
    mealSlot: overrides.mealSlot ?? "lunch",
    localTimeHhmm: "13:00",
    tzOffsetMin: 180,
    foodRefType: "catalog",
    foodRefId: "usda_buckwheat_cooked",
    displayName: overrides.displayName ?? "Гречка варёная",
    grams: overrides.grams ?? 200,
    weightState: overrides.weightState ?? "cooked_boiled",
    yieldFactorApplied: overrides.yieldFactorApplied ?? 3.0,
    macros: {
      kcal: overrides.kcal,
      proteinG: 10,
      fatG: 3,
      carbsG: 40,
      fiberG: 3,
      polyolsG: 0,
      alcoholG: 0,
    },
    sourceType: overrides.sourceType ?? "weighed_db",
    confidence: 0.93,
    sigmaKcal: overrides.kcal * 0.05,
    rhoIntra: 0.25,
    inputChannel: overrides.inputChannel ?? "telegram_text",
    entryKind: overrides.entryKind ?? "item",
    telegramChatId: 100,
    telegramMessageId: 10,
    botCardMessageId: 20,
    clientMutationId: overrides.clientMutationId ?? `mut:${overrides.id}`,
    revision: 1,
    updatedAtMs: overrides.updatedAtMs ?? 1000,
    deletedAtMs: overrides.deletedAtMs ?? null,
  };
}

test("safe v1 adapter never wipes granular Telegram entries when stale PWA saves full snapshot", async () => {
  const { raw, db } = await createTestDb();
  try {
    const v2 = new NutritionSyncV2Repository(db, "u1");
    await v2.insertEntries([
      makeFoodEntry({ id: "tg-1", logDate: "2027-01-01", kcal: 650, updatedAtMs: 5000 }),
    ]);

    // Stale offline PWA calls v1 save with old total 1900 kcal on the same date + new date 2027-01-02
    const v1 = new NutritionRepository(db, "u1");
    await v1.save({
      accountId: "u1",
      state: {
        profile: { sex: "male", ageYears: 28, heightCm: 180, weightKg: 82 },
        goalMode: "maintenance",
        phaseStartedDate: "2027-01-01",
        carbCyclingEnabled: true,
        currentTargetKcal: 2500,
        lastEnergyStatus: "maintenance",
        logs: [
          { date: "2027-01-01", caloriesKcal: 1900, dayType: "push" },
          { date: "2027-01-02", caloriesKcal: 2400, dayType: "rest" },
        ],
      },
    });

    const day1 = await v2.getDailyAggregate("2027-01-01");
    assert.ok(day1);
    assert.equal(day1.entriesCount, 1);
    assert.equal(day1.totals.kcal, 650); // protected from stale v1 wipe!

    const day2 = await v2.getDailyAggregate("2027-01-02");
    assert.ok(day2);
    assert.equal(day2.totals.kcal, 2400); // new manual date saved safely
  } finally {
    raw.close();
  }
});

test("Sync v2 incremental pull/push handles offline conflict and merge ambiguity cleanly", async () => {
  const { raw, db } = await createTestDb();
  try {
    const v2 = new NutritionSyncV2Repository(db, "u1");
    // Telegram writes snack for yesterday
    await v2.insertEntries([
      makeFoodEntry({ id: "tg-snack", logDate: "2027-01-01", kcal: 350, updatedAtMs: 2000 }),
    ]);

    // Offline PWA pulls cursor
    const pulled = await v2.pull(0, 50);
    assert.equal(pulled.entries.length, 1);
    assert.equal(pulled.entries[0].id, "tg-snack");
    assert.ok(pulled.cursor > 0);

    // Offline PWA pushes manual total for yesterday (2400 kcal)
    const pushed = await v2.push({
      entries: [
        makeFoodEntry({
          id: "manual_total:u1:2027-01-01",
          logDate: "2027-01-01",
          kcal: 2400,
          entryKind: "legacy_manual_total",
          inputChannel: "app",
          updatedAtMs: 3000,
        }),
      ],
    });
    assert.equal(pushed.appliedEntries, 1);
    assert.equal(pushed.mergePrompts.length, 1);
    assert.equal(pushed.mergePrompts[0].hasMergeAmbiguity, true);
    assert.equal(pushed.mergePrompts[0].totals.kcal, 2400); // no silent double-count

    // User resolves by adding Telegram snack
    const resolved = await v2.resolveMergeAmbiguity("2027-01-01", "add_items");
    assert.equal(resolved.hasMergeAmbiguity, false);
    assert.equal(resolved.totals.kcal, 2750);
  } finally {
    raw.close();
  }
});

test("TelegramLinkService enforces single-use token and merges shadow account history", async () => {
  const { raw, db } = await createTestDb();
  try {
    const links = new TelegramLinkService(db);
    // Standalone Telegram user logs a meal before signing up in PWA
    const shadow = await links.ensureShadowAccount(777, 777, "Атлет", "athlete777");
    const shadowRepo = new NutritionSyncV2Repository(db, shadow.user_id);
    await shadowRepo.insertEntries([
      makeFoodEntry({ id: "shadow-e1", userId: shadow.user_id, logDate: "2027-01-01", kcal: 500 }),
    ]);

    const tok = await links.createLinkToken("u1", "tyaga_bot");
    const linked = await links.consumeLinkToken(tok.token, 777, 777, "athlete777");
    assert.equal(linked.ok, true);
    if (linked.ok) {
      assert.equal(linked.userId, "u1");
      assert.equal(linked.mergedFromShadow, true);
    }

    // Replay must fail
    const replay = await links.consumeLinkToken(tok.token, 777, 777, "athlete777");
    assert.equal(replay.ok, false);

    // Shadow entry now belongs to u1
    const u1Entries = await new NutritionSyncV2Repository(db, "u1").listDayEntries("2027-01-01");
    assert.equal(u1Entries.length, 1);
    assert.equal(u1Entries[0].macros.kcal, 500);
  } finally {
    raw.close();
  }
});

test("FoodCatalogService rejects local weight barcodes 20..29 and broken OFF L3 records", async () => {
  const catalog = new FoodCatalogService(undefined, async () => {
    return new Response(
      JSON.stringify({
        status: 1,
        product: {
          product_name_ru: "Мусорный продукт",
          nutriments: { "energy-kcal_100g": 500, proteins_100g: 5, fat_100g: 2, carbohydrates_100g: 10 },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });

  const localWeight = await catalog.lookupBarcode("2200000000019");
  assert.equal(localWeight.match, null);
  assert.equal(localWeight.rejectedReason, "local_weight_barcode");

  const offRejected = await catalog.lookupBarcode("4006381333931");
  assert.equal(offRejected.match, null);
  assert.equal(offRejected.rejectedReason, "NUT-07");
});
