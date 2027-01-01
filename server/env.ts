import type { VerifierMode } from "./verifier";

export interface Env {
  DB: D1Database;
  CATALOG_DB?: D1Database;
  NUTRITION_TG_QUEUE?: Queue<unknown>;
  ASSETS: Fetcher;
  AI?: Ai;
  REST_TIMER_DO?: DurableObjectNamespace;
  USER_SYNC_DO?: DurableObjectNamespace;
  VAPID_SUBJECT?: string;
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_MODEL?: string;
  NUTRITION_LLM_MODEL?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  LIQUID_API_KEY?: string;
  LIQUID_DECISION_MODEL?: string;
  LIQUID_CHAT_MODEL?: string;
  TINYASR_URL?: string;
  ASSEMBLYAI_API_KEY?: string;
  NEUROSLOP_API_KEY?: string;
  TOKENROUTER_API_KEY?: string;
  AETHER_API_KEY?: string;
  MANULL_API_KEY?: string;
  GROQ_API_KEY?: string;
  THESYS_API_KEY?: string;
  OPENUI_MODEL?: string;
  THESYS_BASE_URL?: string;
  TG_BOT_TOKEN?: string;
  TG_BOT_USERNAME?: string;
  TG_WEBHOOK_SECRET?: string;
  TG_MINI_APP_URL?: string;
  TG_OIDC_CLIENT_ID?: string;
  TG_OIDC_CLIENT_SECRET?: string;
  AUTH_PEPPER?: string;
  VERIFIER_MODE?: VerifierMode;
  VERIFIER_URL?: string;
  APP_ENV?: string;
  onSessionToken?: (token: string) => void;
}

export function resolveVerifierMode(env: Pick<Env, "VERIFIER_MODE" | "VERIFIER_URL">): VerifierMode {
  if (!env.VERIFIER_URL?.trim()) return "off";
  return env.VERIFIER_MODE === "shadow" ? "shadow" : "off";
}
