import type {
  AnatomicalMuscleIdV4,
  KinematicDescriptor,
  SolverOutput,
} from "@tyaga-app/core/domain/KinematicTypesV4";
import { errorName, logEvent } from "./logger";

export type VerifierMode = "off" | "shadow";

export const VERIFIER_ENGINE = "rust-v1";
export const VERIFIER_ENGINE_HEADER = "X-Verifier-Engine";
export const VERIFIER_BINARY_SHA256_HEADER = "X-Verifier-Binary-Sha256";
export const SHADOW_PROJECTION_LABEL = "3-angles-1-antagonist-pair-1-muscle";

const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface VerifyPayload {
  benchAngleDeg: number;
  shoulderPlaneDeg: number;
  torsoAngleDeg: number;
  rawSfrBase10: number;
  rawSfrLong10: number;
  axialLoadPm: number;
  isSupported: boolean;
  isFreeHeavyLegs: boolean;
  isHighDrive: boolean;
  antagonistAPm: number;
  antagonistBPm: number;
  muscleScorePm: number;
  muscleRoleCode: 0 | 1 | 2;
}

export interface VerifyResult {
  anglesValid: boolean;
  antagonistConflict: boolean;
  sfrBase10: number;
  sfrLong10: number;
  axialLoadPm: number;
  quantizedWeightPm: number;
  expectedRoleWeight: number;
  wireProtocolVersion: "v1";
  engine: string;
  binarySha256?: string;
}

function roundInRange(value: number, min: number, max: number): number | null {
  if (!Number.isFinite(value) || value < min || value > max) return null;
  const rounded = Math.round(value);
  if (!Number.isInteger(rounded) || rounded < min || rounded > max) return null;
  return rounded === 0 ? 0 : rounded;
}

function isQuantizedWeight(value: unknown): value is 0 | 500 | 1000 {
  return value === 0 || value === 500 || value === 1000;
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function firstDefinedMuscle(muscles: SolverOutput["muscles"]): [AnatomicalMuscleIdV4, NonNullable<SolverOutput["muscles"][AnatomicalMuscleIdV4]>] | null {
  for (const [id, assignment] of Object.entries(muscles)) {
    if (assignment !== undefined) {
      return [id as AnatomicalMuscleIdV4, assignment];
    }
  }
  return null;
}

function roleToCode(role: string): 0 | 1 | 2 | null {
  if (role === "primary") return 0;
  if (role === "assistant") return 1;
  if (role === "stabilizer") return 2;
  return null;
}

/**
 * Projects a fixed-point subset of KinematicDescriptor + SolverOutput onto wire-v1:
 * 3 angles (bench, shoulder plane, torso), 1 antagonist pair (elbow flexion/extension),
 * and 1 muscle (first defined entry of rawOutput.muscles).
 *
 * This does NOT represent all 15 BiomechanicalVerifier invariants and is NOT a formal proof.
 * Returns null for unrepresentable/non-finite inputs so callers skip observation safely
 * instead of silently clamping values to success.
 */
export function toVerifyPayload(
  descriptor: KinematicDescriptor,
  rawOutput: SolverOutput,
): VerifyPayload | null {
  const g = descriptor.geometry;
  const p = descriptor.profile;
  const a = descriptor.actions;

  const first = firstDefinedMuscle(rawOutput.muscles);
  if (!first) return null;
  const [, firstMuscle] = first;
  const muscleRoleCode = roleToCode(firstMuscle.role);
  if (muscleRoleCode === null) return null;

  const kneeExt = a.knee_extension ?? 0;
  const hipExt = a.hip_extension ?? 0;
  if (!Number.isFinite(kneeExt) || !Number.isFinite(hipExt)) return null;

  const benchAngleDeg = roundInRange(g.benchAngleDeg, -180, 180);
  const shoulderPlaneDeg = roundInRange(g.shoulderPlaneDeg, 0, 180);
  const torsoAngleDeg = roundInRange(g.torsoAngleDeg, 0, 180);
  const rawSfrBase10 = roundInRange(rawOutput.sfrBase * 10, 0, 255);
  const rawSfrLong10 = roundInRange(rawOutput.sfrLongLevers * 10, 0, 255);
  const axialLoadPm = roundInRange(rawOutput.axialLoadMultiplier * 1000, 0, 2000);
  const antagonistAPm = roundInRange((a.elbow_flexion ?? 0) * 1000, 0, 1000);
  const antagonistBPm = roundInRange((a.elbow_extension ?? 0) * 1000, 0, 1000);
  const muscleScorePm = roundInRange(firstMuscle.score * 1000, 0, 1000);

  if (
    benchAngleDeg === null ||
    shoulderPlaneDeg === null ||
    torsoAngleDeg === null ||
    rawSfrBase10 === null ||
    rawSfrLong10 === null ||
    axialLoadPm === null ||
    antagonistAPm === null ||
    antagonistBPm === null ||
    muscleScorePm === null
  ) {
    return null;
  }

  const isFreeHeavyLegs =
    p.supportType === "free_standing" &&
    (p.implement === "barbell" || p.implement === "trap_bar") &&
    (kneeExt >= 0.6 || hipExt >= 0.6);

  return {
    benchAngleDeg,
    shoulderPlaneDeg,
    torsoAngleDeg,
    rawSfrBase10,
    rawSfrLong10,
    axialLoadPm,
    isSupported: p.supportType === "chest_or_back_supported" || p.supportType === "machine_guided",
    isFreeHeavyLegs,
    isHighDrive: kneeExt >= 0.8 || hipExt >= 0.8,
    antagonistAPm,
    antagonistBPm,
    muscleScorePm,
    muscleRoleCode,
  };
}

export function parseVerifyResult(raw: unknown, response: Response): VerifyResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;

  if (
    typeof data.anglesValid !== "boolean" ||
    typeof data.antagonistConflict !== "boolean" ||
    !isIntInRange(data.sfrBase10, 10, 100) ||
    !isIntInRange(data.sfrLong10, 10, data.sfrBase10) ||
    !isIntInRange(data.axialLoadPm, 0, 2000) ||
    !isQuantizedWeight(data.quantizedWeightPm) ||
    !isQuantizedWeight(data.expectedRoleWeight) ||
    data.wireProtocolVersion !== "v1" ||
    data.engine !== VERIFIER_ENGINE
  ) {
    return null;
  }

  const headerEngine = response.headers.get(VERIFIER_ENGINE_HEADER);
  if (headerEngine !== VERIFIER_ENGINE) return null;

  const sha = response.headers.get(VERIFIER_BINARY_SHA256_HEADER);
  if (sha !== null && !SHA256_HEX.test(sha)) return null;

  return {
    anglesValid: data.anglesValid,
    antagonistConflict: data.antagonistConflict,
    sfrBase10: data.sfrBase10,
    sfrLong10: data.sfrLong10,
    axialLoadPm: data.axialLoadPm,
    quantizedWeightPm: data.quantizedWeightPm,
    expectedRoleWeight: data.expectedRoleWeight,
    wireProtocolVersion: "v1",
    engine: data.engine,
    ...(sha ? { binarySha256: sha } : {}),
  };
}

type FieldDiff = { expected: boolean | number; observed: boolean | number };

/**
 * Optional shadow observer against the Rust wire-v1 HTTP sidecar.
 * TypeScript BiomechanicalVerifier remains authoritative; sidecar errors or
 * mismatches are logged only and never modify domain responses.
 */
export class VerifierClient {
  constructor(
    private readonly baseUrl: string,
    private readonly mode: VerifierMode,
    private readonly timeoutMs = 200,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async verify(payload: VerifyPayload): Promise<VerifyResult | null> {
    if (this.mode !== "shadow" || !this.baseUrl.trim()) return null;
    const t0 = Date.now();
    let response: Response;
    try {
      const url = `${this.baseUrl.trim().replace(/\/+$/, "")}/v1/verify`;
      response = await this.fetcher(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      logEvent({
        level: "warn",
        event: "verifier_unavailable",
        errName: errorName(error),
        durationMs: Date.now() - t0,
        meta: { mode: this.mode },
      });
      return null;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      logEvent({
        level: "warn",
        event: "verifier_unavailable",
        durationMs: Date.now() - t0,
        meta: { status: response.status, mode: this.mode },
      });
      return null;
    }

    let parsedJson: unknown;
    try {
      parsedJson = await response.json();
    } catch (error) {
      const errName = errorName(error);
      const isTimeout = errName === "TimeoutError" || errName === "AbortError";
      logEvent({
        level: "warn",
        event: isTimeout ? "verifier_unavailable" : "verifier_invalid_response",
        errName,
        durationMs: Date.now() - t0,
        meta: { mode: this.mode },
      });
      return null;
    }

    const result = parseVerifyResult(parsedJson, response);
    if (!result) {
      logEvent({
        level: "warn",
        event: "verifier_invalid_response",
        durationMs: Date.now() - t0,
        meta: { mode: this.mode },
      });
      return null;
    }
    return result;
  }

  async compareShadow(
    descriptor: KinematicDescriptor,
    rawOutput: SolverOutput,
    correctedOutput: SolverOutput,
  ): Promise<void> {
    if (this.mode !== "shadow" || !this.baseUrl.trim()) return;
    const first = firstDefinedMuscle(rawOutput.muscles);
    const payload = first ? toVerifyPayload(descriptor, rawOutput) : null;
    if (!payload || !first) {
      logEvent({
        level: "info",
        event: "verifier_shadow_skipped",
        meta: { reason: "unrepresentable_input", projection: SHADOW_PROJECTION_LABEL },
      });
      return;
    }

    const expectedSfrBase10 = roundInRange(correctedOutput.sfrBase * 10, 0, 255);
    const expectedSfrLong10 = roundInRange(correctedOutput.sfrLongLevers * 10, 0, 255);
    const expectedAxialLoadPm = roundInRange(correctedOutput.axialLoadMultiplier * 1000, 0, 2000);
    if (expectedSfrBase10 === null || expectedSfrLong10 === null || expectedAxialLoadPm === null) {
      logEvent({
        level: "info",
        event: "verifier_shadow_skipped",
        meta: { reason: "unrepresentable_corrected_output", projection: SHADOW_PROJECTION_LABEL },
      });
      return;
    }

    const res = await this.verify(payload);
    if (!res) return;

    const [firstMuscleId, firstMuscle] = first;
    const g = descriptor.geometry;
    const a = descriptor.actions;
    const correctedMuscle = correctedOutput.muscles[firstMuscleId];
    const expectedAnglesValid =
      g.benchAngleDeg >= -30 &&
      g.benchAngleDeg <= 90 &&
      g.shoulderPlaneDeg >= 0 &&
      g.shoulderPlaneDeg <= 90 &&
      g.torsoAngleDeg >= 0 &&
      g.torsoAngleDeg <= 90;
    const expectedAntagonistConflict = (a.elbow_flexion ?? 0) >= 0.7 && (a.elbow_extension ?? 0) >= 0.7;
    const expectedQuantizedWeightPm =
      firstMuscle.score >= 0.75 ? 1000 : firstMuscle.score >= 0.42 ? 500 : 0;
    const expectedRoleWeight = correctedMuscle
      ? Math.round(correctedMuscle.weight * 1000)
      : payload.muscleRoleCode === 0
        ? 1000
        : payload.muscleRoleCode === 1
          ? 500
          : 0;

    const expected = {
      anglesValid: expectedAnglesValid,
      antagonistConflict: expectedAntagonistConflict,
      sfrBase10: expectedSfrBase10,
      sfrLong10: expectedSfrLong10,
      axialLoadPm: expectedAxialLoadPm,
      quantizedWeightPm: expectedQuantizedWeightPm,
      expectedRoleWeight,
    };

    const diffs: Partial<Record<keyof typeof expected, FieldDiff>> = {};
    for (const key of Object.keys(expected) as Array<keyof typeof expected>) {
      if (res[key] !== expected[key]) {
        diffs[key] = { expected: expected[key], observed: res[key] };
      }
    }

    if (Object.keys(diffs).length > 0) {
      logEvent({
        level: "warn",
        event: "ts_vs_verifier_diff",
        meta: {
          engine: res.engine,
          ...(res.binarySha256 ? { binarySha256: res.binarySha256 } : {}),
          projection: SHADOW_PROJECTION_LABEL,
          diffFields: Object.keys(diffs).join(","),
          diffs: JSON.stringify(diffs),
        },
      });
    }
  }
}
