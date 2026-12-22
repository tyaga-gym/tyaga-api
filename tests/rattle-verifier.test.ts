import assert from "node:assert/strict";
import test from "node:test";
import { RattleVerifierClient } from "../server/rattleVerifier";
import { handleApi, type Env } from "../server/index";
import { resolveVerifierMode } from "../server/env";
import { KinematicMuscleSolver } from "@tyaga-app/core/domain/KinematicMuscleSolver";
import { BiomechanicalVerifier } from "@tyaga-app/core/domain/BiomechanicalVerifier";
import { SEED_KINEMATICS_74 } from "@tyaga-app/core/domain/KinematicSeed74";

test("resolveVerifierMode defaults to off without sidecar URL", () => {
  assert.equal(resolveVerifierMode({ VERIFIER_MODE: "shadow" }), "off");
  assert.equal(resolveVerifierMode({ RATTLE_VERIFIER_URL: "http://127.0.0.1:8788", VERIFIER_MODE: "shadow" }), "shadow");
  assert.equal(
    resolveVerifierMode({ RATTLE_VERIFIER_URL: "http://127.0.0.1:8788", VERIFIER_MODE: "primary-with-fallback" }),
    "primary-with-fallback",
  );
});

test("RattleVerifierClient gracefully falls back on HTTP 503 and network errors", async () => {
  const client503 = new RattleVerifierClient(
    "http://verifier.local",
    "shadow",
    200,
    async () => new Response("unavailable", { status: 503 }),
  );
  const desc = SEED_KINEMATICS_74.bench;
  const raw = new KinematicMuscleSolver().solveKinematics(desc);
  const ver = new BiomechanicalVerifier().verifyAndCorrect(desc, raw);
  assert.equal(await client503.verify({
    benchAngleDeg: 0, shoulderPlaneDeg: 50, torsoAngleDeg: 0,
    rawSfrBase10: 70, rawSfrLong10: 80, axialLoadPm: 500,
    isSupported: false, isFreeHeavyLegs: false, isHighDrive: false,
    antagonistAPm: 0, antagonistBPm: 600, muscleScorePm: 1000, muscleRoleCode: 0,
  }), null);
  await client503.compareShadow(desc, raw, ver.correctedResult);

  const clientErr = new RattleVerifierClient(
    "http://verifier.local",
    "primary-with-fallback",
    200,
    async () => { throw new Error("network down"); },
  );
  assert.equal(await clientErr.verify({
    benchAngleDeg: 0, shoulderPlaneDeg: 50, torsoAngleDeg: 0,
    rawSfrBase10: 70, rawSfrLong10: 60, axialLoadPm: 500,
    isSupported: false, isFreeHeavyLegs: false, isHighDrive: false,
    antagonistAPm: 0, antagonistBPm: 600, muscleScorePm: 1000, muscleRoleCode: 0,
  }), null);
});

test("health and health/deps expose X-Request-Id without leaking DB internals", async () => {
  const env = {
    DB: { prepare: () => ({ first: async () => ({ ok: 1 }) }) },
    APP_ENV: "test",
    RATTLE_VERIFIER_URL: "http://127.0.0.1:8788",
    VERIFIER_MODE: "shadow",
  } as unknown as Env;

  const h1 = await handleApi(new Request("https://tyaga.test/api/health"), env);
  assert.equal(h1.status, 200);
  assert.ok(h1.headers.get("X-Request-Id"));
  assert.deepEqual(await h1.json(), { ok: true, env: "test" });

  const h2 = await handleApi(new Request("https://tyaga.test/api/health/deps"), env);
  assert.equal(h2.status, 200);
  assert.deepEqual(await h2.json(), { ok: true, db: "ok", verifierMode: "shadow" });

  const failingEnv = {
    DB: { prepare: () => ({ first: async () => { throw new Error("secret db string"); } }) },
  } as unknown as Env;
  const h3 = await handleApi(new Request("https://tyaga.test/api/health/deps"), failingEnv);
  assert.equal(h3.status, 503);
  const body = await h3.text();
  assert.equal(body.includes("secret db string"), false);
});
