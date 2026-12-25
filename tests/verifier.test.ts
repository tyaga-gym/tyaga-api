import assert from "node:assert/strict";
import test from "node:test";
import {
  SHADOW_PROJECTION_V2_LABEL,
  VERIFIER_BINARY_SHA256_HEADER,
  VERIFIER_ENGINE_HEADER,
  VERIFIER_ENGINE_V2,
  VerifierClient,
  toVerifyPayload,
  toVerifyV2Payload,
  type VerifyPayload,
  type VerifyResult,
  type VerifyV2Payload,
  type VerifyV2Result,
} from "../server/verifier";
import { resolveVerifierMode } from "../server/env";
import worker, { handleApi, type Env } from "../server/index";
import cloudWorker from "../server/cloud";
import { BiomechanicsAgentService } from "../server/BiomechanicsAgentService";
import { BiomechanicalVerifier } from "@tyaga-app/core/domain/BiomechanicalVerifier";
import { KinematicMuscleSolver } from "@tyaga-app/core/domain/KinematicMuscleSolver";
import { SEED_KINEMATICS_74 } from "@tyaga-app/core/domain/KinematicSeed74";
import type { KinematicDescriptor, SolverOutput } from "@tyaga-app/core/domain/KinematicTypesV4";

const VALID_SHA = "8db2f0cf564bb02cd32ebd3063e84c69038054fa0fe90a8c8fa0b15644f880c6";

function samplePayload(): VerifyPayload {
  return {
    benchAngleDeg: 0,
    shoulderPlaneDeg: 50,
    torsoAngleDeg: 0,
    rawSfrBase10: 70,
    rawSfrLong10: 80,
    axialLoadPm: 500,
    isSupported: false,
    isFreeHeavyLegs: false,
    isHighDrive: false,
    antagonistAPm: 0,
    antagonistBPm: 600,
    muscleScorePm: 1000,
    muscleRoleCode: 0,
  };
}

function makeWireResult(overrides: Partial<Omit<VerifyResult, "binarySha256">> = {}) {
  return {
    anglesValid: true,
    antagonistConflict: false,
    sfrBase10: 70,
    sfrLong10: 70,
    axialLoadPm: 500,
    quantizedWeightPm: 1000,
    expectedRoleWeight: 1000,
    wireProtocolVersion: "v1",
    engine: "rust-v1",
    ...overrides,
  };
}

function sampleV2Payload(): VerifyV2Payload {
  const actionsPm = Array.from({ length: 20 }, () => 0);
  actionsPm[9] = 800; // elbow_flexion
  return {
    benchAngleDeg: 0,
    shoulderPlaneDeg: 45,
    torsoAngleDeg: 45,
    shoulderFlexionDeg: 0,
    hipFlexionDeg: 0,
    kneeFlexionDeg: 0,
    supportTypeCode: 3,
    implementCode: 2,
    romCode: 0,
    axialLoadPm: 500,
    stretchScore: 2,
    rawSfrBase10: 70,
    rawSfrLong10: 60,
    hasRectusFemorisRegion: false,
    hasGastrocRegion: false,
    hasSoleusRegion: false,
    tricepsLongHeadRegionPm: 0,
    actionsPm,
    muscles: [{ id: "biceps-brachii", roleCode: 0, weightPm: 1000, scorePm: 850 }],
  };
}

function makeWireV2Result(overrides: Partial<Omit<VerifyV2Result, "binarySha256">> = {}): Omit<VerifyV2Result, "binarySha256"> {
  return {
    passed: true,
    status: "valid",
    axialLoadPm: 500,
    stretchScore: 2,
    sfrBase10: 70,
    sfrLong10: 60,
    hasRectusFemorisRegion: false,
    hasGastrocRegion: false,
    hasSoleusRegion: false,
    tricepsLongHeadRegionPm: 0,
    primaryCount: 1,
    violationCodes: [],
    correctedMuscles: [{ id: "biceps-brachii", roleCode: 0, weightPm: 1000 }],
    wireProtocolVersion: "v2",
    engine: VERIFIER_ENGINE_V2,
    ...overrides,
  };
}

function captureLogs(fn: () => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const entries: Array<Record<string, unknown>> = [];
  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  const origError = console.error;
  const record = (...args: unknown[]) => {
    const first = args[0];
    if (typeof first === "string") {
      try {
        entries.push(JSON.parse(first) as Record<string, unknown>);
      } catch {
        // ignore non-JSON test output
      }
    }
  };
  console.log = record;
  console.info = record;
  console.warn = record;
  console.error = record;
  return fn()
    .finally(() => {
      console.log = origLog;
      console.info = origInfo;
      console.warn = origWarn;
      console.error = origError;
    })
    .then(() => entries);
}

function makeMockCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  return { ctx, pending };
}

function makeMockD1(options: { cached?: { slug: string; name: string; desc: KinematicDescriptor } } = {}) {
  const future = Date.now() + 86_400_000;
  const accountRow = {
    id: "acc-1",
    platform: "user-1",
    platform_id: "user-1",
    email: "user@example.com",
    display_name: "Test User",
    time_zone: "UTC",
    body_mass_kg: null,
    revision: 1,
    created_at: "2026-01-01T00:00:00Z",
    expires: future,
    session_last_seen_at: Date.now(),
    session_expires_at: future,
  };
  const db = {
    prepare(sql: string) {
      return {
        bind(..._args: unknown[]) {
          return this;
        },
        async first<T>() {
          if (sql.includes("SELECT 1 AS ok")) return { ok: 1 } as T;
          if (sql.includes("exercise_aliases") && options.cached) {
            return {
              canonical_slug: options.cached.slug,
              display_name_ru: options.cached.name,
              descriptor_json: JSON.stringify(options.cached.desc),
              confidence: 0.95,
            } as T;
          }
          if (sql.includes("FROM sessions") || sql.includes("FROM accounts")) {
            return accountRow as T;
          }
          return null;
        },
        async run() {
          return { success: true, meta: { changes: 1 } };
        },
        async all<T>() {
          return { results: [] as T[] };
        },
      };
    },
    async batch() {
      return [];
    },
  };
  return db as unknown as D1Database;
}

function makeLlmPayload(desc: KinematicDescriptor, slug = "bench-llm") {
  return {
    canonicalSlug: slug,
    displayNameRu: "Жим LLM",
    displayNameEn: "Bench LLM",
    confidence: 0.95,
    missingParams: [],
    rationale: "ok",
    actions: Object.entries(desc.actions).map(([action, weight]) => ({ action, weight })),
    geometry: desc.geometry,
    profile: desc.profile,
  };
}

function makeShadowFixture() {
  const descriptor: KinematicDescriptor = {
    actions: { elbow_flexion: 0.8 },
    geometry: {
      benchAngleDeg: 0,
      shoulderPlaneDeg: 45,
      torsoAngleDeg: 45,
      shoulderFlexionDeg: 0,
      hipFlexionDeg: 0,
      kneeFlexionDeg: 0,
      forearmRotation: "supinated",
      stanceFootHeight: "mid",
      stanceWidth: "shoulder",
    },
    profile: {
      supportType: "seated_unsupported",
      loadVector: "gravity_vertical",
      peakTorqueZone: "mid",
      laterality: "bilateral",
      implement: "dumbbell",
      rom: "full",
    },
  };
  const baseRaw = new KinematicMuscleSolver().solveKinematics(descriptor);
  const raw: SolverOutput = {
    ...baseRaw,
    muscles: {
      "biceps-brachii": { role: "primary", weight: 1.0, score: 0.85 },
    },
    primaryMuscles: ["biceps-brachii"],
    assistantMuscles: [],
    stabilizerMuscles: [],
    zones10: { biceps: 1.0 },
    regions: {},
    axialLoadMultiplier: 0.5,
    stretchScore: 2,
    sfrBase: 7.0,
    sfrLongLevers: 6.0,
  };
  const verification = new BiomechanicalVerifier().verifyAndCorrect(descriptor, raw);
  return { descriptor, raw, corrected: verification.correctedResult, verification };
}

test("resolveVerifierMode accepts only VERIFIER_URL with off|shadow", () => {
  assert.equal(resolveVerifierMode({ VERIFIER_MODE: "shadow" }), "off");
  assert.equal(resolveVerifierMode({ VERIFIER_URL: "   ", VERIFIER_MODE: "shadow" }), "off");
  assert.equal(
    resolveVerifierMode({ VERIFIER_URL: "http://127.0.0.1:8788", VERIFIER_MODE: "shadow" }),
    "shadow",
  );
  assert.equal(
    resolveVerifierMode({ VERIFIER_URL: "http://127.0.0.1:8788", VERIFIER_MODE: "off" }),
    "off",
  );
  assert.equal(
    resolveVerifierMode({
      VERIFIER_URL: "http://127.0.0.1:8788",
      VERIFIER_MODE: "primary-with-fallback" as never,
    }),
    "off",
  );
  assert.equal(
    resolveVerifierMode({
      RATTLE_VERIFIER_URL: "http://127.0.0.1:8788",
      VERIFIER_MODE: "shadow",
    } as never),
    "off",
  );
});

test("toVerifyPayload skips unrepresentable inputs instead of clamping", () => {
  const { descriptor, raw } = makeShadowFixture();
  const valid = toVerifyPayload(descriptor, raw);
  assert.ok(valid);
  assert.equal(valid.muscleRoleCode, 0);
  assert.equal(valid.muscleScorePm, 850);

  // Negative bench angle down to -180 is representable (wire uses sentinel 255).
  assert.ok(
    toVerifyPayload({ ...descriptor, geometry: { ...descriptor.geometry, benchAngleDeg: -35 } }, raw),
  );
  // Out-of-range or non-finite values must skip safely.
  assert.equal(
    toVerifyPayload({ ...descriptor, geometry: { ...descriptor.geometry, benchAngleDeg: -181 } }, raw),
    null,
  );
  assert.equal(
    toVerifyPayload({ ...descriptor, geometry: { ...descriptor.geometry, shoulderPlaneDeg: 181 } }, raw),
    null,
  );
  assert.equal(
    toVerifyPayload({ ...descriptor, geometry: { ...descriptor.geometry, benchAngleDeg: -180.4 } }, raw),
    null,
  );
  assert.equal(
    toVerifyPayload({ ...descriptor, geometry: { ...descriptor.geometry, shoulderPlaneDeg: 180.4 } }, raw),
    null,
  );
  assert.equal(toVerifyPayload(descriptor, { ...raw, sfrBase: 25.54 }), null);
  assert.equal(toVerifyPayload(descriptor, { ...raw, sfrBase: Number.NaN }), null);
  assert.equal(toVerifyPayload(descriptor, { ...raw, sfrLongLevers: 26 }), null);
  assert.equal(
    toVerifyPayload(descriptor, { ...raw, axialLoadMultiplier: 2.0004 as unknown as SolverOutput["axialLoadMultiplier"] }),
    null,
  );
  assert.equal(
    toVerifyPayload(descriptor, { ...raw, axialLoadMultiplier: 2.5 as unknown as SolverOutput["axialLoadMultiplier"] }),
    null,
  );
  assert.equal(
    toVerifyPayload(descriptor, {
      ...raw,
      muscles: { "biceps-brachii": { role: "primary", weight: 1.0, score: 1.0004 } },
    }),
    null,
  );
  assert.equal(toVerifyPayload(descriptor, { ...raw, muscles: {} }), null);
  assert.equal(
    toVerifyPayload(descriptor, {
      ...raw,
      muscles: { "biceps-brachii": { role: "primary", weight: 1.0, score: Number.POSITIVE_INFINITY } },
    }),
    null,
  );
  assert.equal(
    toVerifyPayload(descriptor, {
      ...raw,
      muscles: { "biceps-brachii": { role: "primary", weight: 1.0, score: 1.2 } },
    }),
    null,
  );
});

test("toVerifyV2Payload maps all 15-invariant fields and skips unrepresentable inputs", () => {
  const { descriptor, raw } = makeShadowFixture();
  const valid = toVerifyV2Payload(descriptor, raw);
  assert.ok(valid);
  assert.equal(valid.actionsPm.length, 20);
  assert.equal(valid.actionsPm[9], 800); // elbow_flexion
  assert.equal(valid.supportTypeCode, 3); // seated_unsupported
  assert.equal(valid.implementCode, 2); // dumbbell
  assert.equal(valid.romCode, 0); // full
  assert.deepEqual(valid.muscles, [{ id: "biceps-brachii", roleCode: 0, weightPm: 1000, scorePm: 850 }]);

  // Unknown ASCII muscle IDs are allowed in v2 so Rust exercises INV-01!
  const withUnknown = toVerifyV2Payload(descriptor, {
    ...raw,
    muscles: {
      ...raw.muscles,
      ...({ "bogus-muscle-1": { role: "assistant", weight: 0.5, score: 0.6 } } as unknown as SolverOutput["muscles"]),
    },
  });
  assert.ok(withUnknown);
  assert.equal(withUnknown.muscles.length, 2);

  // Empty muscles list is representable in v2 (exercises INV-15).
  assert.ok(toVerifyV2Payload(descriptor, { ...raw, muscles: {} }));

  // Invalid muscle ID characters, out-of-range angles, NaN values must skip safely.
  assert.equal(
    toVerifyV2Payload(descriptor, {
      ...raw,
      muscles: { "Invalid Muscle!": { role: "primary", weight: 1.0, score: 0.9 } } as unknown as SolverOutput["muscles"],
    }),
    null,
  );
  assert.equal(
    toVerifyV2Payload({ ...descriptor, geometry: { ...descriptor.geometry, benchAngleDeg: 361 } }, raw),
    null,
  );
  assert.equal(
    toVerifyV2Payload({ ...descriptor, actions: { elbow_flexion: 1.1 } }, raw),
    null,
  );
  assert.equal(toVerifyV2Payload(descriptor, { ...raw, sfrBase: Number.NaN }), null);
  assert.equal(
    toVerifyV2Payload(descriptor, { ...raw, regions: { triceps_long_head: 0.3 as unknown as 0.5 } }),
    null,
  );
});

test("VerifierClient handles off mode, success headers, unavailability and invalid JSON (v1)", async () => {
  let calls = 0;
  const offClient = new VerifierClient("http://verifier.local", "off", 200, async () => {
    calls++;
    return new Response(JSON.stringify(makeWireResult()), { status: 200 });
  });
  assert.equal(await offClient.verify(samplePayload()), null);
  assert.equal(calls, 0);

  const okClient = new VerifierClient("http://verifier.local/", "shadow", 200, async (url) => {
    assert.equal(url, "http://verifier.local/v1/verify");
    return new Response(JSON.stringify(makeWireResult()), {
      status: 200,
      headers: {
        [VERIFIER_ENGINE_HEADER]: "rust-v1",
        [VERIFIER_BINARY_SHA256_HEADER]: VALID_SHA,
      },
    });
  });
  const okRes = await okClient.verify(samplePayload());
  assert.deepEqual(okRes, { ...makeWireResult(), binarySha256: VALID_SHA });

  let canceled503 = false;
  const logs = await captureLogs(async () => {
    const c503 = new VerifierClient("http://verifier.local", "shadow", 200, async () =>
      new Response(
        new ReadableStream({
          cancel() {
            canceled503 = true;
          },
        }),
        { status: 503 },
      ),
    );
    assert.equal(await c503.verify(samplePayload()), null);

    const cNet = new VerifierClient("http://verifier.local", "shadow", 200, async () => {
      throw new Error("network down");
    });
    assert.equal(await cNet.verify(samplePayload()), null);

    const cTimeout = new VerifierClient("http://verifier.local", "shadow", 20, async (_url, init) => {
      return await new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("missing abort signal"));
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    assert.equal(await cTimeout.verify(samplePayload()), null);

    const badPayloads: Array<Response> = [
      new Response("not-json", { status: 200 }),
      new Response("null", { status: 200 }),
      new Response(JSON.stringify({ ...makeWireResult(), wireProtocolVersion: "v2" }), {
        status: 200,
        headers: { [VERIFIER_ENGINE_HEADER]: "rust-v1" },
      }),
      new Response(JSON.stringify(makeWireResult({ engine: "rattle-v1" })), {
        status: 200,
        headers: { [VERIFIER_ENGINE_HEADER]: "rust-v1" },
      }),
      new Response(JSON.stringify(makeWireResult({ sfrBase10: 50, sfrLong10: 51 })), {
        status: 200,
        headers: { [VERIFIER_ENGINE_HEADER]: "rust-v1" },
      }),
      new Response(JSON.stringify(makeWireResult({ quantizedWeightPm: 420 })), {
        status: 200,
        headers: { [VERIFIER_ENGINE_HEADER]: "rust-v1" },
      }),
      new Response(JSON.stringify(makeWireResult({ expectedRoleWeight: 250 })), {
        status: 200,
        headers: { [VERIFIER_ENGINE_HEADER]: "rust-v1" },
      }),
      new Response(JSON.stringify(makeWireResult({ axialLoadPm: 2001 })), {
        status: 200,
        headers: { [VERIFIER_ENGINE_HEADER]: "rust-v1" },
      }),
      new Response(JSON.stringify(makeWireResult()), { status: 200 }),
      new Response(JSON.stringify(makeWireResult()), {
        status: 200,
        headers: { [VERIFIER_ENGINE_HEADER]: "go-reference-fallback" },
      }),
      new Response(JSON.stringify(makeWireResult()), {
        status: 200,
        headers: {
          [VERIFIER_ENGINE_HEADER]: "rust-v1",
          [VERIFIER_BINARY_SHA256_HEADER]: "not-a-sha",
        },
      }),
    ];
    for (const resp of badPayloads) {
      const cBad = new VerifierClient("http://verifier.local", "shadow", 200, async () => resp);
      assert.equal(await cBad.verify(samplePayload()), null);
    }
  });

  assert.equal(canceled503, true, "non-2xx response body must be canceled");
  const events = logs.map((e) => e.event);
  assert.equal(events.filter((e) => e === "verifier_unavailable").length, 3);
  assert.equal(events.filter((e) => e === "verifier_invalid_response").length, 11);
  assert.equal(events.includes("verifier_fallback"), false);
});

test("VerifierClient.verifyV2 validates headers, invariants, and rejects malformed responses", async () => {
  const okClient = new VerifierClient("http://verifier.local/", "shadow", 200, async (url) => {
    assert.equal(url, "http://verifier.local/v2/verify");
    return new Response(JSON.stringify(makeWireV2Result()), {
      status: 200,
      headers: {
        [VERIFIER_ENGINE_HEADER]: VERIFIER_ENGINE_V2,
        [VERIFIER_BINARY_SHA256_HEADER]: VALID_SHA,
      },
    });
  });
  const okRes = await okClient.verifyV2(sampleV2Payload());
  assert.deepEqual(okRes, { ...makeWireV2Result(), binarySha256: VALID_SHA });

  const badResponses: Response[] = [
    // wrong header engine
    new Response(JSON.stringify(makeWireV2Result()), {
      status: 200,
      headers: { [VERIFIER_ENGINE_HEADER]: "rust-v1" },
    }),
    // inconsistent passed vs status
    new Response(JSON.stringify(makeWireV2Result({ passed: true, status: "hard_reject_retry", violationCodes: ["INV-11_IMPOSSIBLE_ANGLES"] })), {
      status: 200,
      headers: { [VERIFIER_ENGINE_HEADER]: VERIFIER_ENGINE_V2 },
    }),
    // unknown violation code
    new Response(JSON.stringify(makeWireV2Result({ status: "auto_corrected", violationCodes: ["INV-99_BOGUS"] })), {
      status: 200,
      headers: { [VERIFIER_ENGINE_HEADER]: VERIFIER_ENGINE_V2 },
    }),
    // unsorted muscles
    new Response(
      JSON.stringify(
        makeWireV2Result({
          primaryCount: 2,
          correctedMuscles: [
            { id: "soleus", roleCode: 0, weightPm: 1000 },
            { id: "biceps-brachii", roleCode: 0, weightPm: 1000 },
          ],
        }),
      ),
      { status: 200, headers: { [VERIFIER_ENGINE_HEADER]: VERIFIER_ENGINE_V2 } },
    ),
    // mismatched primaryCount
    new Response(JSON.stringify(makeWireV2Result({ primaryCount: 2 })), {
      status: 200,
      headers: { [VERIFIER_ENGINE_HEADER]: VERIFIER_ENGINE_V2 },
    }),
  ];
  const logs = await captureLogs(async () => {
    for (const resp of badResponses) {
      const cBad = new VerifierClient("http://verifier.local", "shadow", 200, async () => resp);
      assert.equal(await cBad.verifyV2(sampleV2Payload()), null);
    }
  });
  assert.equal(logs.filter((e) => e.event === "verifier_invalid_response").length, badResponses.length);
});

test("compareShadow stays silent on parity and reports diffs across all v2 fields", async () => {
  const { descriptor, raw, corrected } = makeShadowFixture();
  const matchingWire = makeWireV2Result();

  const silentLogs = await captureLogs(async () => {
    const client = new VerifierClient("http://verifier.local", "shadow", 200, async (url) => {
      assert.equal(url, "http://verifier.local/v2/verify");
      return new Response(JSON.stringify(matchingWire), {
        status: 200,
        headers: {
          [VERIFIER_ENGINE_HEADER]: VERIFIER_ENGINE_V2,
          [VERIFIER_BINARY_SHA256_HEADER]: VALID_SHA,
        },
      });
    });
    await client.compareShadow(descriptor, raw, corrected);
  });
  assert.equal(silentLogs.length, 0);

  const fieldCases: Array<{
    field: string;
    wire: Omit<VerifyV2Result, "binarySha256">;
  }> = [
    {
      field: "passed",
      wire: makeWireV2Result({
        passed: false,
        status: "hard_reject_retry",
        violationCodes: ["INV-11_IMPOSSIBLE_ANGLES"],
      }),
    },
    {
      field: "status",
      wire: makeWireV2Result({
        status: "auto_corrected",
        violationCodes: ["INV-14_SFR_BOUNDS"],
      }),
    },
    { field: "axialLoadPm", wire: makeWireV2Result({ axialLoadPm: 150 }) },
    { field: "stretchScore", wire: makeWireV2Result({ stretchScore: 3 }) },
    { field: "sfrBase10", wire: makeWireV2Result({ sfrBase10: 80 }) },
    { field: "sfrLong10", wire: makeWireV2Result({ sfrLong10: 55 }) },
    { field: "hasRectusFemorisRegion", wire: makeWireV2Result({ hasRectusFemorisRegion: true }) },
    { field: "hasGastrocRegion", wire: makeWireV2Result({ hasGastrocRegion: true }) },
    { field: "hasSoleusRegion", wire: makeWireV2Result({ hasSoleusRegion: true }) },
    { field: "tricepsLongHeadRegionPm", wire: makeWireV2Result({ tricepsLongHeadRegionPm: 1000 }) },
    {
      field: "primaryCount",
      wire: makeWireV2Result({
        primaryCount: 2,
        correctedMuscles: [
          { id: "biceps-brachii", roleCode: 0, weightPm: 1000 },
          { id: "brachialis", roleCode: 0, weightPm: 1000 },
        ],
      }),
    },
    {
      field: "correctedMuscles",
      wire: makeWireV2Result({
        correctedMuscles: [
          { id: "biceps-brachii", roleCode: 0, weightPm: 1000 },
          { id: "brachialis", roleCode: 1, weightPm: 500 },
        ],
      }),
    },
  ];
  for (const tc of fieldCases) {
    const diffLogs = await captureLogs(async () => {
      const client = new VerifierClient("http://verifier.local", "shadow", 200, async () =>
        new Response(JSON.stringify(tc.wire), {
          status: 200,
          headers: {
            [VERIFIER_ENGINE_HEADER]: VERIFIER_ENGINE_V2,
            [VERIFIER_BINARY_SHA256_HEADER]: VALID_SHA,
          },
        }),
      );
      await client.compareShadow(descriptor, raw, corrected);
    });
    assert.equal(diffLogs.length, 1, `expected 1 diff log for ${tc.field}`);
    assert.equal(diffLogs[0].event, "ts_vs_verifier_diff");
    const meta = diffLogs[0].meta as Record<string, unknown>;
    assert.equal(meta.engine, VERIFIER_ENGINE_V2);
    assert.equal(meta.binarySha256, VALID_SHA);
    assert.equal(meta.projection, SHADOW_PROJECTION_V2_LABEL);
    const diffs = JSON.parse(String(meta.diffs)) as Record<string, unknown>;
    assert.ok(Object.hasOwn(diffs, tc.field), `expected diff key ${tc.field} in ${JSON.stringify(diffs)}`);
  }

  let fetchCalled = false;
  const skipLogs = await captureLogs(async () => {
    const client = new VerifierClient("http://verifier.local", "shadow", 200, async () => {
      fetchCalled = true;
      return new Response(JSON.stringify(matchingWire), { status: 200 });
    });
    await client.compareShadow(descriptor, { ...raw, sfrBase: Number.NaN }, corrected);
    await client.compareShadow(descriptor, raw, { ...corrected, sfrBase: Number.NaN });
  });
  assert.equal(fetchCalled, false);
  assert.equal(skipLogs.filter((e) => e.event === "verifier_shadow_skipped").length, 2);

  // Borderline raw floats must compare against unrounded TS thresholds, not rounded wire fields.
  const borderlineLogs = await captureLogs(async () => {
    const client = new VerifierClient("http://verifier.local", "shadow", 200, async () =>
      new Response(
        JSON.stringify(
          makeWireV2Result({
            passed: false,
            status: "hard_reject_retry",
            violationCodes: ["INV-02_ANTAGONIST_CONFLICT"],
          }),
        ),
        {
          status: 200,
          headers: { [VERIFIER_ENGINE_HEADER]: VERIFIER_ENGINE_V2 },
        },
      ),
    );
    await client.compareShadow(
      {
        ...descriptor,
        geometry: { ...descriptor.geometry, benchAngleDeg: -30.4 },
        actions: { elbow_flexion: 0.6996, elbow_extension: 0.6996 },
      },
      raw,
      corrected,
    );
  });
  assert.equal(borderlineLogs.length, 1);
  const borderlineDiffs = JSON.parse(
    String((borderlineLogs[0].meta as Record<string, unknown>).diffs),
  ) as Record<string, { expected: unknown; observed: unknown }>;
  assert.ok(Object.hasOwn(borderlineDiffs, "violationCodes"));
  assert.equal(borderlineDiffs.violationCodes.expected, "INV-11_IMPOSSIBLE_ANGLES");
  assert.equal(borderlineDiffs.violationCodes.observed, "INV-02_ANTAGONIST_CONFLICT");
});

test("health and health/deps use VERIFIER_URL and only off|shadow", async () => {
  const env = {
    DB: { prepare: () => ({ first: async () => ({ ok: 1 }) }) },
    APP_ENV: "test",
    VERIFIER_URL: "http://127.0.0.1:8788",
    VERIFIER_MODE: "shadow",
  } as unknown as Env;

  const h1 = await handleApi(new Request("https://tyaga.test/api/health"), env);
  assert.equal(h1.status, 200);
  assert.ok(h1.headers.get("X-Request-Id"));
  assert.deepEqual(await h1.json(), { ok: true, env: "test" });

  const h2 = await handleApi(new Request("https://tyaga.test/api/health/deps"), env);
  assert.equal(h2.status, 200);
  assert.deepEqual(await h2.json(), { ok: true, db: "ok", verifierMode: "shadow" });

  const legacyEnv = {
    DB: { prepare: () => ({ first: async () => ({ ok: 1 }) }) },
    VERIFIER_URL: "http://127.0.0.1:8788",
    VERIFIER_MODE: "primary-with-fallback",
  } as unknown as Env;
  const hLegacy = await handleApi(new Request("https://tyaga.test/api/health/deps"), legacyEnv);
  assert.deepEqual(await hLegacy.json(), { ok: true, db: "ok", verifierMode: "off" });

  const failingEnv = {
    DB: { prepare: () => ({ first: async () => { throw new Error("secret db string"); } }) },
  } as unknown as Env;
  const h3 = await handleApi(new Request("https://tyaga.test/api/health/deps"), failingEnv);
  assert.equal(h3.status, 503);
  assert.equal((await h3.text()).includes("secret db string"), false);
});

test("BiomechanicsAgentService schedules shadow via waitUntil on cache, LLM, Workers AI, offline, and clarify", async () => {
  const desc = SEED_KINEMATICS_74.bench;
  const origFetch = globalThis.fetch;
  let verifierCalls: string[] = [];
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((r) => {
    releaseSlow = r;
  });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/v2/verify")) {
      verifierCalls.push(url);
      await slowGate;
      return new Response("down", { status: 503 });
    }
    if (url.includes("/chat/completions")) {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify(makeLlmPayload(desc)) } }] }),
        {
          status: 200,
          headers: { [VERIFIER_ENGINE_HEADER]: VERIFIER_ENGINE_V2 },
        },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  const allPending: Promise<unknown>[] = [];
  try {
    const baseEnv = { VERIFIER_URL: "http://verifier.local", VERIFIER_MODE: "shadow" as const };

    // 1. D1 cache hit (does not wait on slow sidecar before returning)
    {
      verifierCalls = [];
      const { ctx, pending } = makeMockCtx();
      const svc = new BiomechanicsAgentService(
        makeMockD1({ cached: { slug: "bench", name: "Жим", desc } }),
        "u1",
        baseEnv,
        ctx,
      );
      const res = await svc.resolve({ queryText: "bench", locale: "ru" });
      assert.equal(res.source, "d1_cache");
      assert.equal(pending.length, 1);
      assert.equal(verifierCalls.length, 1);
      allPending.push(...pending);
    }

    // 2. OpenAI LLM extraction
    {
      verifierCalls = [];
      const { ctx, pending } = makeMockCtx();
      const svc = new BiomechanicsAgentService(
        makeMockD1(),
        "u1",
        { ...baseEnv, OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: "https://llm.local/v1" },
        ctx,
      );
      const res = await svc.resolve({ queryText: "custom press", locale: "ru" });
      assert.equal(res.source, "llm_v4");
      assert.equal(pending.length, 1);
      assert.equal(verifierCalls.length, 1);
      allPending.push(...pending);
    }

    // 3. Workers AI extraction
    {
      verifierCalls = [];
      const { ctx, pending } = makeMockCtx();
      const svc = new BiomechanicsAgentService(
        makeMockD1(),
        "u1",
        {
          ...baseEnv,
          AI: { run: async () => ({ response: JSON.stringify(makeLlmPayload(desc, "bench-cf")) }) },
        },
        ctx,
      );
      const res = await svc.resolve({ queryText: "custom press", locale: "ru" });
      assert.equal(res.source, "llm_v4");
      assert.equal(pending.length, 1);
      assert.equal(verifierCalls.length, 1);
      allPending.push(...pending);
    }

    // 4. Offline resolution
    {
      verifierCalls = [];
      const { ctx, pending } = makeMockCtx();
      const svc = new BiomechanicsAgentService(makeMockD1(), "u1", baseEnv, ctx);
      const res = await svc.resolve({ queryText: "bench", locale: "ru" });
      assert.equal(res.source, "seed_v3");
      assert.equal(pending.length, 1);
      assert.equal(verifierCalls.length, 1);
      allPending.push(...pending);
    }

    // 5. Successful clarify schedules; rejected clarify skips
    {
      verifierCalls = [];
      const { ctx, pending } = makeMockCtx();
      const svc = new BiomechanicsAgentService(makeMockD1(), "u1", baseEnv, ctx);
      const okClarify = await svc.clarify({ canonicalSlug: "bench", updatedDescriptor: desc });
      assert.equal(okClarify.ok, true);
      assert.equal(pending.length, 1);
      assert.equal(verifierCalls.length, 1);

      const badDesc: KinematicDescriptor = {
        ...desc,
        actions: { elbow_flexion: 0.9, elbow_extension: 0.9 },
      };
      const badClarify = await svc.clarify({ canonicalSlug: "bench", updatedDescriptor: badDesc });
      assert.equal(badClarify.ok, false);
      assert.equal(pending.length, 1);
      assert.equal(verifierCalls.length, 1);
      allPending.push(...pending);
    }

    // 6. Context-less direct call skips scheduling
    {
      verifierCalls = [];
      const svc = new BiomechanicsAgentService(
        makeMockD1({ cached: { slug: "bench", name: "Жим", desc } }),
        "u1",
        baseEnv,
      );
      const res = await svc.resolve({ queryText: "bench", locale: "ru" });
      assert.equal(res.source, "d1_cache");
      assert.equal(verifierCalls.length, 0);
    }

    // Release slow sidecar and await every scheduled waitUntil promise.
    releaseSlow();
    await Promise.all(allPending);
  } finally {
    releaseSlow();
    globalThis.fetch = origFetch;
  }
});

test("worker.fetch and cloud.fetch thread ExecutionContext; context-less handleApi skips shadow", async () => {
  const origFetch = globalThis.fetch;
  let verifierCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/v2/verify")) {
      verifierCalls++;
      return new Response("down", { status: 503 });
    }
    throw new Error(`unexpected fetch: ${String(input)}`);
  }) as typeof fetch;

  try {
    const desc = SEED_KINEMATICS_74.bench;
    const env = {
      DB: makeMockD1(),
      ASSETS: { fetch: async () => new Response("ok") },
      VERIFIER_URL: "http://verifier.local",
      VERIFIER_MODE: "shadow",
    } as unknown as Env;

    const token = "a".repeat(64);
    const req = () =>
      new Request("https://tyaga.test/api/v4/biomechanics/clarify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://tyaga.test",
          "oai-authenticated-user-id": "user-1",
          Cookie: `__Host-tyaga_session=${token}`,
        },
        body: JSON.stringify({ canonicalSlug: "bench", updatedDescriptor: desc }),
      });

    // Context-less direct handleApi skips scheduling.
    verifierCalls = 0;
    const directRes = await handleApi(req(), env);
    assert.equal(directRes.status, 200);
    assert.equal(verifierCalls, 0);

    // worker.fetch threads ctx.
    verifierCalls = 0;
    const wCtx = makeMockCtx();
    const wRes = await worker.fetch(req(), env, wCtx.ctx);
    assert.equal(wRes.status, 200);
    assert.equal(wCtx.pending.length, 1);
    await Promise.all(wCtx.pending);
    assert.equal(verifierCalls, 1);

    // cloud.fetch threads ctx.
    verifierCalls = 0;
    const cCtx = makeMockCtx();
    const cReq = new Request("https://tyaga.test/api/v4/biomechanics/clarify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tyaga.test",
        Cookie: `__Host-tyaga_session=${token}`,
      },
      body: JSON.stringify({ canonicalSlug: "bench", updatedDescriptor: desc }),
    });
    const cRes = await cloudWorker.fetch(cReq, env, cCtx.ctx);
    assert.equal(cRes.status, 200);
    assert.equal(cCtx.pending.length, 1);
    await Promise.all(cCtx.pending);
    assert.equal(verifierCalls, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});
