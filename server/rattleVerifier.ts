import type { KinematicDescriptor, SolverOutput } from "@tyaga-app/core/domain/KinematicTypesV4";
import { errorName, logEvent } from "./logger";

export type VerifierMode = "off" | "shadow" | "primary-with-fallback";

export interface RattleVerifyPayload {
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

export interface RattleVerifyResult {
  anglesValid: boolean;
  antagonistConflict: boolean;
  sfrBase10: number;
  sfrLong10: number;
  axialLoadPm: number;
  quantizedWeightPm: number;
  expectedRoleWeight: number;
  wireProtocolVersion: string;
  engine: string;
  binarySha256?: string;
}

export function toRattlePayload(descriptor: KinematicDescriptor, rawOutput: SolverOutput): RattleVerifyPayload {
  const g = descriptor.geometry;
  const p = descriptor.profile;
  const a = descriptor.actions;
  const firstMuscle = Object.values(rawOutput.muscles)[0];
  const muscleRoleCode: 0 | 1 | 2 =
    firstMuscle?.role === "primary" ? 0 : firstMuscle?.role === "assistant" ? 1 : 2;
  const isFreeHeavyLegs =
    p.supportType === "free_standing" &&
    (p.implement === "barbell" || p.implement === "trap_bar") &&
    ((a.knee_extension ?? 0) >= 0.6 || (a.hip_extension ?? 0) >= 0.6);
  return {
    benchAngleDeg: Math.round(g.benchAngleDeg),
    shoulderPlaneDeg: Math.round(g.shoulderPlaneDeg),
    torsoAngleDeg: Math.round(g.torsoAngleDeg),
    rawSfrBase10: Math.round((Number.isFinite(rawOutput.sfrBase) ? rawOutput.sfrBase : 5) * 10),
    rawSfrLong10: Math.round((Number.isFinite(rawOutput.sfrLongLevers) ? rawOutput.sfrLongLevers : 5) * 10),
    axialLoadPm: Math.round(rawOutput.axialLoadMultiplier * 1000),
    isSupported: p.supportType === "chest_or_back_supported" || p.supportType === "machine_guided",
    isFreeHeavyLegs,
    isHighDrive: (a.knee_extension ?? 0) >= 0.8 || (a.hip_extension ?? 0) >= 0.8,
    antagonistAPm: Math.round((a.elbow_flexion ?? 0) * 1000),
    antagonistBPm: Math.round((a.elbow_extension ?? 0) * 1000),
    muscleScorePm: Math.round((firstMuscle?.score ?? 0) * 1000),
    muscleRoleCode,
  };
}

export class RattleVerifierClient {
  constructor(
    private readonly baseUrl: string,
    private readonly mode: VerifierMode,
    private readonly timeoutMs = 200,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async verify(payload: RattleVerifyPayload): Promise<RattleVerifyResult | null> {
    if (this.mode === "off" || !this.baseUrl) return null;
    const t0 = Date.now();
    try {
      const url = `${this.baseUrl.replace(/\/+$/, "")}/v1/verify`;
      const response = await this.fetcher(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        logEvent({
          level: "warn",
          event: "verifier_fallback",
          durationMs: Date.now() - t0,
          meta: { status: response.status, mode: this.mode },
        });
        return null;
      }
      const data = (await response.json()) as RattleVerifyResult;
      const sha = response.headers.get("X-Rattle-Binary-Sha256") ?? undefined;
      return { ...data, ...(sha ? { binarySha256: sha } : {}) };
    } catch (error) {
      logEvent({
        level: "warn",
        event: "verifier_fallback",
        errName: errorName(error),
        durationMs: Date.now() - t0,
        meta: { mode: this.mode },
      });
      return null;
    }
  }

  compareShadow(
    descriptor: KinematicDescriptor,
    rawOutput: SolverOutput,
    correctedOutput: SolverOutput,
  ): Promise<void> {
    if (this.mode !== "shadow") return Promise.resolve();
    const payload = toRattlePayload(descriptor, rawOutput);
    return this.verify(payload).then((res) => {
      if (!res) return;
      const tsBase10 = Math.round(correctedOutput.sfrBase * 10);
      const tsLong10 = Math.round(correctedOutput.sfrLongLevers * 10);
      if (res.sfrBase10 !== tsBase10 || res.sfrLong10 !== tsLong10) {
        logEvent({
          level: "warn",
          event: "ts_vs_rattle_diff",
          meta: {
            engine: res.engine,
            tsBase10,
            tsLong10,
            rattleBase10: res.sfrBase10,
            rattleLong10: res.sfrLong10,
          },
        });
      }
    });
  }
}
