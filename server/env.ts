import type { VerifierMode } from "./verifier";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  AI?: Ai;
  REST_TIMER_DO?: DurableObjectNamespace;
  VAPID_SUBJECT?: string;
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_MODEL?: string;
  THESYS_API_KEY?: string;
  OPENUI_MODEL?: string;
  THESYS_BASE_URL?: string;
  VERIFIER_MODE?: VerifierMode;
  VERIFIER_URL?: string;
  APP_ENV?: string;
  onSessionToken?: (token: string) => void;
}

export function resolveVerifierMode(env: Pick<Env, "VERIFIER_MODE" | "VERIFIER_URL">): VerifierMode {
  if (!env.VERIFIER_URL?.trim()) return "off";
  return env.VERIFIER_MODE === "shadow" ? "shadow" : "off";
}
