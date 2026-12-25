import { BiomechanicalVerifier } from "@tyaga-app/core/domain/BiomechanicalVerifier";
import {
  ANATOMICAL_MUSCLE_SET_V4,
  type AnatomicalMuscleIdV4,
  type JointActionKey,
  type KinematicDescriptor,
  type SolverOutput,
  type VerificationResult,
} from "@tyaga-app/core/domain/KinematicTypesV4";
import { errorName, logEvent } from "./logger";

export type VerifierMode = "off" | "shadow";

export const VERIFIER_ENGINE = "rust-v1";
export const VERIFIER_ENGINE_V2 = "rust-v2";
export const VERIFIER_ENGINE_HEADER = "X-Verifier-Engine";
export const VERIFIER_BINARY_SHA256_HEADER = "X-Verifier-Binary-Sha256";
export const SHADOW_PROJECTION_LABEL = "3-angles-1-antagonist-pair-1-muscle";
export const SHADOW_PROJECTION_V2_LABEL = "full-15-invariants-v2";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const MUSCLE_ID_ASCII_RE = /^[a-z0-9_-]{1,64}$/;
const MAX_MUSCLES_V2 = 64;

export const JOINT_ACTION_KEYS_V2: readonly JointActionKey[] = [
  "shoulder_horizontal_adduction",
  "shoulder_flexion",
  "shoulder_extension_sagittal",
  "shoulder_adduction_frontal",
  "shoulder_abduction",
  "shoulder_horizontal_abduction",
  "shoulder_external_rotation",
  "scapular_retraction",
  "scapular_elevation",
  "elbow_flexion",
  "elbow_extension",
  "hip_extension",
  "hip_abduction",
  "knee_extension",
  "knee_flexion",
  "ankle_plantarflexion",
  "trunk_flexion",
  "trunk_anti_extension",
  "trunk_rotation",
  "spinal_isometric_extension",
] as const;

const SUPPORT_TYPE_TO_CODE: Readonly<Record<string, 0 | 1 | 2 | 3 | 4>> = {
  machine_guided: 0,
  chest_or_back_supported: 1,
  lying: 2,
  seated_unsupported: 3,
  free_standing: 4,
};

const IMPLEMENT_TO_CODE: Readonly<Record<string, 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7>> = {
  barbell: 0,
  ez_bar: 1,
  dumbbell: 2,
  cable: 3,
  machine: 4,
  bodyweight: 5,
  trap_bar: 6,
  belt: 7,
};

const ROM_TO_CODE: Readonly<Record<string, 0 | 1 | 2>> = {
  full: 0,
  lengthened_partial: 1,
  shortened_partial: 2,
};

const KNOWN_VIOLATION_HARD_REJECT: Readonly<Record<string, boolean>> = {
  "INV-01_UNKNOWN_MUSCLE_ID": false,
  "INV-02_ANTAGONIST_CONFLICT": true,
  "INV-03_EMPTY_KINEMATICS": true,
  "INV-04_BIARTICULAR_RF_INHIBITION": false,
  "INV-05_GASTROC_ACTIVE_INSUFFICIENCY": false,
  "INV-06_SEATED_HAM_STRETCH": false,
  "INV-07_TRICEPS_OVERHEAD_LONG_HEAD": false,
  "INV-08_SPINAL_STABILIZATION_REQUIRED": false,
  "INV-09_FREE_AXIAL_FLOOR": false,
  "INV-10_SUPPORTED_AXIAL_CAP": false,
  "INV-11_IMPOSSIBLE_ANGLES": true,
  "INV-12_WEIGHT_QUANTIZATION": false,
  "INV-13_ROLE_WEIGHT_MISMATCH": false,
  "INV-14_SFR_BOUNDS": false,
  "INV-15_NO_PRIMARY_MUSCLE": true,
};

const shadowTsVerifier = new BiomechanicalVerifier();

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

export interface VerifyV2MuscleInput {
  id: string;
  roleCode: 0 | 1 | 2;
  weightPm: number;
  scorePm: number;
}

export interface VerifyV2Payload {
  benchAngleDeg: number;
  shoulderPlaneDeg: number;
  torsoAngleDeg: number;
  shoulderFlexionDeg: number;
  hipFlexionDeg: number;
  kneeFlexionDeg: number;
  supportTypeCode: 0 | 1 | 2 | 3 | 4;
  implementCode: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
  romCode: 0 | 1 | 2;
  axialLoadPm: number;
  stretchScore: 1 | 2 | 3;
  rawSfrBase10: number;
  rawSfrLong10: number;
  hasRectusFemorisRegion: boolean;
  hasGastrocRegion: boolean;
  hasSoleusRegion: boolean;
  tricepsLongHeadRegionPm: 0 | 500 | 1000;
  actionsPm: number[];
  muscles: VerifyV2MuscleInput[];
}

export interface VerifyV2CorrectedMuscle {
  id: AnatomicalMuscleIdV4;
  roleCode: 0 | 1 | 2;
  weightPm: 0 | 500 | 1000;
}

export interface VerifyV2Result {
  passed: boolean;
  status: VerificationResult["status"];
  axialLoadPm: number;
  stretchScore: 1 | 2 | 3;
  sfrBase10: number;
  sfrLong10: number;
  hasRectusFemorisRegion: boolean;
  hasGastrocRegion: boolean;
  hasSoleusRegion: boolean;
  tricepsLongHeadRegionPm: 0 | 500 | 1000;
  primaryCount: number;
  violationCodes: string[];
  correctedMuscles: VerifyV2CorrectedMuscle[];
  wireProtocolVersion: "v2";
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

function firstDefinedMuscle(
  muscles: SolverOutput["muscles"],
): [AnatomicalMuscleIdV4, NonNullable<SolverOutput["muscles"][AnatomicalMuscleIdV4]>] | null {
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

function expectedRoleWeightForCode(roleCode: 0 | 1 | 2): 0 | 500 | 1000 {
  if (roleCode === 0) return 1000;
  if (roleCode === 1) return 500;
  return 0;
}

function formatCorrectedMuscles(muscles: ReadonlyArray<{ id: string; roleCode: number; weightPm: number }>): string {
  return muscles.map((m) => `${m.id}:${m.roleCode}:${m.weightPm}`).join(",");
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

/**
 * Projects the complete KinematicDescriptor + SolverOutput onto wire-v2, covering
 * all 15 BiomechanicalVerifier invariants (INV-01..INV-15) across all 6 angles,
 * all 20 joint actions, profile enums, regions, and all muscles (including unknown IDs).
 *
 * Returns null for non-finite or out-of-range inputs so callers skip safely without clamping.
 */
export function toVerifyV2Payload(
  descriptor: KinematicDescriptor,
  rawOutput: SolverOutput,
): VerifyV2Payload | null {
  const g = descriptor.geometry;
  const p = descriptor.profile;
  const a = descriptor.actions;

  const benchAngleDeg = roundInRange(g.benchAngleDeg, -360, 360);
  const shoulderPlaneDeg = roundInRange(g.shoulderPlaneDeg, -360, 360);
  const torsoAngleDeg = roundInRange(g.torsoAngleDeg, -360, 360);
  const shoulderFlexionDeg = roundInRange(g.shoulderFlexionDeg, -360, 360);
  const hipFlexionDeg = roundInRange(g.hipFlexionDeg, -360, 360);
  const kneeFlexionDeg = roundInRange(g.kneeFlexionDeg, -360, 360);

  const supportTypeCode = Object.hasOwn(SUPPORT_TYPE_TO_CODE, p.supportType)
    ? SUPPORT_TYPE_TO_CODE[p.supportType]
    : undefined;
  const implementCode = Object.hasOwn(IMPLEMENT_TO_CODE, p.implement)
    ? IMPLEMENT_TO_CODE[p.implement]
    : undefined;
  const romCode = Object.hasOwn(ROM_TO_CODE, p.rom) ? ROM_TO_CODE[p.rom] : undefined;

  const axialLoadPm = roundInRange(rawOutput.axialLoadMultiplier * 1000, 0, 2000);
  const stretchScore = isIntInRange(rawOutput.stretchScore, 1, 3)
    ? (rawOutput.stretchScore as 1 | 2 | 3)
    : null;
  const rawSfrBase10 = roundInRange(rawOutput.sfrBase * 10, 0, 255);
  const rawSfrLong10 = roundInRange(rawOutput.sfrLongLevers * 10, 0, 255);
  const tricepsLongHeadRegionPm = roundInRange((rawOutput.regions.triceps_long_head ?? 0) * 1000, 0, 1000);

  if (
    benchAngleDeg === null ||
    shoulderPlaneDeg === null ||
    torsoAngleDeg === null ||
    shoulderFlexionDeg === null ||
    hipFlexionDeg === null ||
    kneeFlexionDeg === null ||
    supportTypeCode === undefined ||
    implementCode === undefined ||
    romCode === undefined ||
    axialLoadPm === null ||
    stretchScore === null ||
    rawSfrBase10 === null ||
    rawSfrLong10 === null ||
    !isQuantizedWeight(tricepsLongHeadRegionPm)
  ) {
    return null;
  }

  for (const val of Object.values(a)) {
    if (val !== undefined && (!Number.isFinite(val) || val < 0 || val > 1)) {
      return null;
    }
  }

  const actionsPm: number[] = [];
  for (const key of JOINT_ACTION_KEYS_V2) {
    const pm = roundInRange((a[key] ?? 0) * 1000, 0, 1000);
    if (pm === null) return null;
    actionsPm.push(pm);
  }

  const muscles: VerifyV2MuscleInput[] = [];
  for (const [id, assignment] of Object.entries(rawOutput.muscles)) {
    if (assignment === undefined) continue;
    if (!MUSCLE_ID_ASCII_RE.test(id)) return null;
    const roleCode = roleToCode(assignment.role);
    const weightPm = roundInRange(assignment.weight * 1000, 0, 2000);
    const scorePm = roundInRange(assignment.score * 1000, 0, 1000);
    if (roleCode === null || weightPm === null || scorePm === null) return null;
    muscles.push({ id, roleCode, weightPm, scorePm });
    if (muscles.length > MAX_MUSCLES_V2) return null;
  }
  muscles.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));

  return {
    benchAngleDeg,
    shoulderPlaneDeg,
    torsoAngleDeg,
    shoulderFlexionDeg,
    hipFlexionDeg,
    kneeFlexionDeg,
    supportTypeCode,
    implementCode,
    romCode,
    axialLoadPm,
    stretchScore,
    rawSfrBase10,
    rawSfrLong10,
    hasRectusFemorisRegion: rawOutput.regions.quads_rectus_femoris !== undefined,
    hasGastrocRegion: rawOutput.regions.calves_gastroc !== undefined,
    hasSoleusRegion: rawOutput.regions.calves_soleus !== undefined,
    tricepsLongHeadRegionPm,
    actionsPm,
    muscles,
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

export function parseVerifyV2Result(raw: unknown, response: Response): VerifyV2Result | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;

  const status = data.status;
  if (status !== "valid" && status !== "auto_corrected" && status !== "hard_reject_retry") {
    return null;
  }
  if (
    typeof data.passed !== "boolean" ||
    data.passed !== (status !== "hard_reject_retry") ||
    !isIntInRange(data.axialLoadPm, 0, 2000) ||
    !isIntInRange(data.stretchScore, 1, 3) ||
    !isIntInRange(data.sfrBase10, 10, 100) ||
    !isIntInRange(data.sfrLong10, 10, data.sfrBase10) ||
    typeof data.hasRectusFemorisRegion !== "boolean" ||
    typeof data.hasGastrocRegion !== "boolean" ||
    typeof data.hasSoleusRegion !== "boolean" ||
    !isQuantizedWeight(data.tricepsLongHeadRegionPm) ||
    !isIntInRange(data.primaryCount, 0, ANATOMICAL_MUSCLE_SET_V4.size) ||
    !Array.isArray(data.violationCodes) ||
    !Array.isArray(data.correctedMuscles) ||
    data.wireProtocolVersion !== "v2" ||
    data.engine !== VERIFIER_ENGINE_V2
  ) {
    return null;
  }

  const headerEngine = response.headers.get(VERIFIER_ENGINE_HEADER);
  if (headerEngine !== VERIFIER_ENGINE_V2) return null;

  const sha = response.headers.get(VERIFIER_BINARY_SHA256_HEADER);
  if (sha !== null && !SHA256_HEX.test(sha)) return null;

  const violationCodes: string[] = [];
  const seenViolations = new Set<string>();
  let hasHardViolation = false;
  let hasNoPrimaryViolation = false;
  for (const item of data.violationCodes) {
    if (typeof item !== "string" || !Object.hasOwn(KNOWN_VIOLATION_HARD_REJECT, item)) return null;
    if (seenViolations.has(item)) return null;
    seenViolations.add(item);
    if (KNOWN_VIOLATION_HARD_REJECT[item]) hasHardViolation = true;
    if (item === "INV-15_NO_PRIMARY_MUSCLE") hasNoPrimaryViolation = true;
    violationCodes.push(item);
  }
  if (status === "valid" && violationCodes.length > 0) return null;
  if (status === "auto_corrected" && (violationCodes.length === 0 || hasHardViolation)) return null;
  if (status === "hard_reject_retry" && !hasHardViolation) return null;

  const correctedMuscles: VerifyV2CorrectedMuscle[] = [];
  let prevId = "";
  let countedPrimary = 0;
  for (const entry of data.correctedMuscles) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const m = entry as Record<string, unknown>;
    if (typeof m.id !== "string" || !ANATOMICAL_MUSCLE_SET_V4.has(m.id)) return null;
    if (prevId !== "" && m.id <= prevId) return null;
    prevId = m.id;
    if (m.roleCode !== 0 && m.roleCode !== 1 && m.roleCode !== 2) return null;
    if (!isQuantizedWeight(m.weightPm)) return null;
    if (m.weightPm !== expectedRoleWeightForCode(m.roleCode)) return null;
    if (m.roleCode === 0) countedPrimary++;
    correctedMuscles.push({
      id: m.id as AnatomicalMuscleIdV4,
      roleCode: m.roleCode,
      weightPm: m.weightPm,
    });
  }
  if (countedPrimary !== data.primaryCount) return null;
  if (data.primaryCount === 0 && !hasNoPrimaryViolation) return null;

  return {
    passed: data.passed,
    status,
    axialLoadPm: data.axialLoadPm,
    stretchScore: data.stretchScore as 1 | 2 | 3,
    sfrBase10: data.sfrBase10,
    sfrLong10: data.sfrLong10,
    hasRectusFemorisRegion: data.hasRectusFemorisRegion,
    hasGastrocRegion: data.hasGastrocRegion,
    hasSoleusRegion: data.hasSoleusRegion,
    tricepsLongHeadRegionPm: data.tricepsLongHeadRegionPm,
    primaryCount: data.primaryCount,
    violationCodes,
    correctedMuscles,
    wireProtocolVersion: "v2",
    engine: data.engine,
    ...(sha ? { binarySha256: sha } : {}),
  };
}

type FieldDiff = { expected: boolean | number | string; observed: boolean | number | string };

/**
 * Optional shadow observer against the Rust wire-v1/wire-v2 HTTP sidecar.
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

  private async postAndParse<TPayload, TResult>(
    path: string,
    payload: TPayload,
    parser: (raw: unknown, response: Response) => TResult | null,
  ): Promise<TResult | null> {
    if (this.mode !== "shadow" || !this.baseUrl.trim()) return null;
    const t0 = Date.now();
    let response: Response;
    try {
      const url = `${this.baseUrl.trim().replace(/\/+$/, "")}${path}`;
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

    const result = parser(parsedJson, response);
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

  async verify(payload: VerifyPayload): Promise<VerifyResult | null> {
    return await this.postAndParse("/v1/verify", payload, parseVerifyResult);
  }

  async verifyV2(payload: VerifyV2Payload): Promise<VerifyV2Result | null> {
    return await this.postAndParse("/v2/verify", payload, parseVerifyV2Result);
  }

  async compareShadow(
    descriptor: KinematicDescriptor,
    rawOutput: SolverOutput,
    correctedOutput: SolverOutput,
    verification?: Pick<VerificationResult, "passed" | "status" | "violations">,
  ): Promise<void> {
    if (this.mode !== "shadow" || !this.baseUrl.trim()) return;
    const payload = toVerifyV2Payload(descriptor, rawOutput);
    if (!payload) {
      logEvent({
        level: "info",
        event: "verifier_shadow_skipped",
        meta: { reason: "unrepresentable_input", projection: SHADOW_PROJECTION_V2_LABEL },
      });
      return;
    }

    const expectedSfrBase10 = roundInRange(correctedOutput.sfrBase * 10, 0, 255);
    const expectedSfrLong10 = roundInRange(correctedOutput.sfrLongLevers * 10, 0, 255);
    const expectedAxialLoadPm = roundInRange(correctedOutput.axialLoadMultiplier * 1000, 0, 2000);
    const expectedStretchScore = isIntInRange(correctedOutput.stretchScore, 1, 3)
      ? correctedOutput.stretchScore
      : null;
    const expectedTricepsLongHeadRegionPm = roundInRange(
      (correctedOutput.regions.triceps_long_head ?? 0) * 1000,
      0,
      1000,
    );

    const expectedMuscles: Array<{ id: string; roleCode: 0 | 1 | 2; weightPm: number }> = [];
    let expectedPrimaryCount = 0;
    let musclesValid = true;
    for (const [id, assignment] of Object.entries(correctedOutput.muscles)) {
      if (assignment === undefined) continue;
      const roleCode = roleToCode(assignment.role);
      const weightPm = roundInRange(assignment.weight * 1000, 0, 2000);
      if (roleCode === null || weightPm === null) {
        musclesValid = false;
        break;
      }
      if (roleCode === 0) expectedPrimaryCount++;
      expectedMuscles.push({ id, roleCode, weightPm });
    }
    expectedMuscles.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    if (
      expectedSfrBase10 === null ||
      expectedSfrLong10 === null ||
      expectedAxialLoadPm === null ||
      expectedStretchScore === null ||
      !isQuantizedWeight(expectedTricepsLongHeadRegionPm) ||
      !musclesValid
    ) {
      logEvent({
        level: "info",
        event: "verifier_shadow_skipped",
        meta: { reason: "unrepresentable_corrected_output", projection: SHADOW_PROJECTION_V2_LABEL },
      });
      return;
    }

    const res = await this.verifyV2(payload);
    if (!res) return;

    const tsVer = verification ?? shadowTsVerifier.verifyAndCorrect(descriptor, rawOutput);
    const expectedViolationSet = Array.from(new Set(tsVer.violations.map((v) => v.code))).sort().join(",");
    const observedViolationSet = [...res.violationCodes].sort().join(",");

    const expected = {
      passed: tsVer.passed,
      status: tsVer.status,
      axialLoadPm: expectedAxialLoadPm,
      stretchScore: expectedStretchScore,
      sfrBase10: expectedSfrBase10,
      sfrLong10: expectedSfrLong10,
      hasRectusFemorisRegion: correctedOutput.regions.quads_rectus_femoris !== undefined,
      hasGastrocRegion: correctedOutput.regions.calves_gastroc !== undefined,
      hasSoleusRegion: correctedOutput.regions.calves_soleus !== undefined,
      tricepsLongHeadRegionPm: expectedTricepsLongHeadRegionPm,
      primaryCount: expectedPrimaryCount,
      violationCodes: expectedViolationSet,
      correctedMuscles: formatCorrectedMuscles(expectedMuscles),
    };

    const observed = {
      passed: res.passed,
      status: res.status,
      axialLoadPm: res.axialLoadPm,
      stretchScore: res.stretchScore,
      sfrBase10: res.sfrBase10,
      sfrLong10: res.sfrLong10,
      hasRectusFemorisRegion: res.hasRectusFemorisRegion,
      hasGastrocRegion: res.hasGastrocRegion,
      hasSoleusRegion: res.hasSoleusRegion,
      tricepsLongHeadRegionPm: res.tricepsLongHeadRegionPm,
      primaryCount: res.primaryCount,
      violationCodes: observedViolationSet,
      correctedMuscles: formatCorrectedMuscles(res.correctedMuscles),
    };

    const diffs: Partial<Record<keyof typeof expected, FieldDiff>> = {};
    for (const key of Object.keys(expected) as Array<keyof typeof expected>) {
      if (observed[key] !== expected[key]) {
        diffs[key] = { expected: expected[key], observed: observed[key] };
      }
    }

    if (Object.keys(diffs).length > 0) {
      logEvent({
        level: "warn",
        event: "ts_vs_verifier_diff",
        meta: {
          engine: res.engine,
          ...(res.binarySha256 ? { binarySha256: res.binarySha256 } : {}),
          projection: SHADOW_PROJECTION_V2_LABEL,
          diffFields: Object.keys(diffs).join(","),
          diffs: JSON.stringify(diffs),
        },
      });
    }
  }
}
