export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
  level: LogLevel;
  event: string;
  reqId?: string;
  errName?: string;
  durationMs?: number;
  meta?: Record<string, string | number | boolean | null>;
}

/** Structured JSON logger. Never pass request bodies, tokens, emails, or workout payloads. */
export function logEvent(entry: LogEntry): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level: entry.level,
    event: entry.event,
    ...(entry.reqId ? { reqId: entry.reqId } : {}),
    ...(entry.errName ? { errName: entry.errName } : {}),
    ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    ...(entry.meta ? { meta: entry.meta } : {}),
  });
  if (entry.level === "error") console.error(line);
  else if (entry.level === "warn") console.warn(line);
  else console.info(line);
}

export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}
