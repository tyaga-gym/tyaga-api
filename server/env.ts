import type { VerifierMode } from "./rattleVerifier";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  AI?: Ai;
  REST_TIMER_DO?: DurableObjectNamespace;
  VAPID_SUBJECT?: string;
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_MODEL?: string;
  VERIFIER_MODE?: VerifierMode;
  RATTLE_VERIFIER_URL?: string;
  APP_ENV?: string;
  onSessionToken?: (token: string) => void;
}

export function resolveVerifierMode(env: Pick<Env, "VERIFIER_MODE" | "RATTLE_VERIFIER_URL">): VerifierMode {
  if (!env.RATTLE_VERIFIER_URL) return "off";
  if (env.VERIFIER_MODE === "primary-with-fallback" || env.VERIFIER_MODE === "shadow") {
    return env.VERIFIER_MODE;
  }
  return "off";
}
