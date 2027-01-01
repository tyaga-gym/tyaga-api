// Leaf notification helper so repositories/services can signal UserSyncCoordinator
// without creating circular imports.

import type { Env } from "./env";

export function notifyUserSync(
  env: Pick<Env, "USER_SYNC_DO">,
  executionCtx: Pick<ExecutionContext, "waitUntil"> | undefined,
  userId: string,
  seq = 0,
  domain = "nutrition",
): void {
  const ns = env.USER_SYNC_DO;
  if (!ns || !userId) return;
  const run = async () => {
    try {
      const stub = ns.get(ns.idFromName(userId));
      await stub.fetch("https://user-sync.internal/notify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seq, domain }),
      });
    } catch {
      // Best-effort push; client falls back to incremental pull on focus.
    }
  };
  if (executionCtx?.waitUntil) executionCtx.waitUntil(run());
  else void run();
}

export async function revokeUserSyncSockets(
  env: Pick<Env, "USER_SYNC_DO">,
  userId: string,
): Promise<void> {
  const ns = env.USER_SYNC_DO;
  if (!ns || !userId) return;
  try {
    const stub = ns.get(ns.idFromName(userId));
    await stub.fetch("https://user-sync.internal/revoke", { method: "POST" });
  } catch {
    // non-fatal
  }
}

export async function checkUserRateLimit(
  env: Pick<Env, "USER_SYNC_DO">,
  scope: string,
  key: string,
  limit: number,
  windowMs: number,
): Promise<{ allowed: boolean; count: number; retryAfterMs: number }> {
  const ns = env.USER_SYNC_DO;
  if (!ns) return { allowed: true, count: 0, retryAfterMs: 0 };
  try {
    const stub = ns.get(ns.idFromName(`rl:${scope}`));
    const res = await stub.fetch("https://user-sync.internal/rate-limit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, limit, windowMs, increment: true }),
    });
    return (await res.json()) as { allowed: boolean; count: number; retryAfterMs: number };
  } catch {
    return { allowed: true, count: 0, retryAfterMs: 0 };
  }
}
