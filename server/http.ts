export class BodyTooLargeError extends Error {
  readonly status = 413;
  constructor(message = "Слишком большой запрос") {
    super(message);
  }
}

export const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });

/** Never send storage details to the client or log potentially private JSON fragments. */
export function storageUnavailable(error: unknown): Response {
  console.error("Workout storage request failed", error instanceof Error ? error.name : "unknown");
  return json({
    error: "Не удалось обратиться к хранилищу. Форма остаётся открытой — попробуйте ещё раз.",
  }, 503);
}

const HEX64 = /^[a-f0-9]{64}$/;
const NON_TRANSIENT_SQL_ERROR = /UNIQUE|CONSTRAINT|FOREIGN KEY|CHECK|NOT NULL|SYNTAX|NO SUCH|READONLY|NotSupportedError/i;

/**
 * Retries transient Cloudflare D1 / SQLite hiccups once after a short pause without
 * retrying schema, constraint, validation, or crypto capability errors.
 */
export async function withD1Retry<T>(operation: () => Promise<T>, delayMs = 35): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
    if (NON_TRANSIENT_SQL_ERROR.test(message)) throw error;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return await operation();
  }
}

export type SessionTokenMatch = {
  token: string;
  bearer: boolean;
  /** True when the strict 1st-party cookie matches while the partitioned embedded cookie differs. */
  embeddedMismatch: boolean;
};

/**
 * Parses Bearer (when explicitly enabled for the cloud gateway) and session cookies consistently.
 * Rejects duplicate same-name cookies with differing values (cookie tossing), while preferring
 * the strict 1st-party session cookie over a stale partitioned embedded cookie.
 */
export function extractSessionToken(
  request: Request,
  options: { url?: URL; allowBearer?: boolean } = {},
): SessionTokenMatch | null {
  const url = options.url ?? new URL(request.url);
  if (options.allowBearer) {
    const bearer = request.headers.get("Authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    if (bearer) return { token: bearer, bearer: true, embeddedMismatch: false };
  }

  const primaryNames =
    url.protocol === "https:" ? ["__Host-tyaga_session"] : ["__Host-tyaga_session", "tyaga_session"];
  const embeddedName = url.protocol === "https:" ? "__Host-tyaga_embedded" : null;
  const watched = new Set(embeddedName ? [...primaryNames, embeddedName] : primaryNames);
  const byName = new Map<string, string[]>();

  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    if (!watched.has(name)) continue;
    const value = trimmed.slice(eq + 1).trim();
    const list = byName.get(name);
    if (list) list.push(value);
    else byName.set(name, [value]);
  }

  for (const values of byName.values()) {
    if (new Set(values).size > 1) return null;
  }

  let primaryToken: string | null = null;
  for (const name of primaryNames) {
    const val = byName.get(name)?.[0];
    if (val) {
      primaryToken = HEX64.test(val) ? val : null;
      if (!primaryToken) return null;
      break;
    }
  }

  const embeddedRaw = embeddedName ? byName.get(embeddedName)?.[0] : undefined;
  const embeddedToken = embeddedRaw && HEX64.test(embeddedRaw) ? embeddedRaw : null;

  if (primaryToken) {
    const embeddedMismatch = embeddedRaw !== undefined && embeddedRaw !== primaryToken;
    return { token: primaryToken, bearer: false, embeddedMismatch };
  }
  if (embeddedToken) {
    return { token: embeddedToken, bearer: false, embeddedMismatch: false };
  }
  return null;
}

/**
 * Читает тело запроса с жёстким лимитом байт до полной буферизации в память.
 * Сначала проверяет Content-Length, затем потоково считает байты (chunked-передача без Content-Length).
 */
export async function readTextLimited(request: Request, maxBytes: number): Promise<string> {
  const lengthHeader = request.headers.get("Content-Length");
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new BodyTooLargeError();
    }
  }
  const stream = request.body;
  if (!stream || typeof stream.getReader !== "function") {
    const text = await request.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new BodyTooLargeError();
    }
    return text;
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new BodyTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}
