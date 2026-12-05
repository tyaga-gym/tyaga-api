const encoder = new TextEncoder();
const MAX_PAYLOAD_BYTES = 3993; // RFC 8291: a 4096-byte body minus 86-byte header and 17-byte record overhead.
const VAPID_TOKEN_SECONDS = 12 * 3600;
const vapidHeaderCache = new Map<string, { issuedAt: number; header: Promise<string> }>();

function reusableVapidHeader(endpoint: URL, subject: string, publicKey: string, privateJwk: JsonWebKey) {
  const key = JSON.stringify([endpoint.origin, subject, publicKey]);
  const now = Math.floor(Date.now() / 1000);
  const cached = vapidHeaderCache.get(key);
  if (cached && now >= cached.issuedAt && now - cached.issuedAt < VAPID_TOKEN_SECONDS - 300) return cached.header;
  if (vapidHeaderCache.size >= 24) vapidHeaderCache.delete(vapidHeaderCache.keys().next().value!);
  const entry = { issuedAt: now, header: createVapidAuthHeader(endpoint.href, subject, publicKey, privateJwk, now) };
  vapidHeaderCache.set(key, entry);
  void entry.header.catch(() => {
    if (vapidHeaderCache.get(key) === entry) vapidHeaderCache.delete(key);
  });
  return entry.header;
}

export function pushEndpoint(value: string): URL | null {
  try {
    const url = new URL(value);
    const host = url.hostname;
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash || url.pathname === "/") return null;
    // The URL comes from an authenticated but untrusted client. Only send to browser push services.
    if (host === "fcm.googleapis.com" || host === "updates.push.services.mozilla.com" ||
      host.endsWith(".push.services.mozilla.com") || host.endsWith(".push.apple.com") ||
      host.endsWith(".notify.windows.com")) return url;
  } catch {
    // Invalid endpoint URL.
  }
  return null;
}

export interface PushSubscriptionData {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface WebPushSendResult {
  ok: boolean;
  status: number;
  gone: boolean;
}

function toArrayBuffer(view: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

export function base64UrlEncode(data: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < data.length; i++) {
    binary += String.fromCharCode(data[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlDecode(text: string): Uint8Array {
  const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Генерирует пару ключей ECDSA P-256 для VAPID (RFC 8292).
 */
export async function generateVapidKeys(): Promise<{
  publicKey: string;
  privateJwk: JsonWebKey;
}> {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  const privateJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
  return {
    publicKey: base64UrlEncode(publicRaw),
    privateJwk,
  };
}

/**
 * Формирует заголовок VAPID Authorization (RFC 8292) с подписью ES256.
 */
export async function createVapidAuthHeader(
  endpoint: string,
  subject: string,
  publicKeyB64: string,
  privateJwk: JsonWebKey,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const aud = new URL(endpoint).origin;
  const headerB64 = base64UrlEncode(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payloadB64 = base64UrlEncode(
    encoder.encode(JSON.stringify({ aud, exp: nowSec + VAPID_TOKEN_SECONDS, sub: subject })),
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = await crypto.subtle.importKey(
    "jwk",
    privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      toArrayBuffer(encoder.encode(signingInput)),
    ),
  );
  const token = `${signingInput}.${base64UrlEncode(signature)}`;
  return `vapid t=${token}, k=${publicKeyB64}`;
}

/**
 * Шифрует полезную нагрузку Web Push по RFC 8291 (aes128gcm) на чистом Web Crypto API.
 */
export async function encryptWebPushPayload(
  plaintext: Uint8Array,
  p256dhB64: string,
  authB64: string,
): Promise<Uint8Array> {
  if (plaintext.byteLength > MAX_PAYLOAD_BYTES) throw new Error("Web Push payload слишком большой");
  const uaPublicBytes = base64UrlDecode(p256dhB64);
  const authSecret = base64UrlDecode(authB64);
  if (uaPublicBytes.byteLength !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new Error("Некорректный ключ подписки p256dh");
  }
  if (authSecret.byteLength !== 16) {
    throw new Error("Некорректный секрет подписки auth");
  }

  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(uaPublicBytes),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ephemeral = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaPublicKey },
      ephemeral.privateKey,
      256,
    ),
  );

  const sharedKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(sharedSecret),
    "HKDF",
    false,
    ["deriveBits"],
  );
  const keyInfo = concatBytes(
    encoder.encode("WebPush: info\0"),
    uaPublicBytes,
    asPublicBytes,
  );
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: toArrayBuffer(authSecret),
        info: toArrayBuffer(keyInfo),
      },
      sharedKey,
      256,
    ),
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const ikmKey = await crypto.subtle.importKey("raw", toArrayBuffer(ikm), "HKDF", false, ["deriveBits"]);
  const cekBytes = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: toArrayBuffer(salt),
        info: toArrayBuffer(encoder.encode("Content-Encoding: aes128gcm\0")),
      },
      ikmKey,
      128,
    ),
  );
  const nonceBytes = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: toArrayBuffer(salt),
        info: toArrayBuffer(encoder.encode("Content-Encoding: nonce\0")),
      },
      ikmKey,
      96,
    ),
  );

  const aesKey = await crypto.subtle.importKey("raw", toArrayBuffer(cekBytes), "AES-GCM", false, ["encrypt"]);
  const paddedPlaintext = concatBytes(plaintext, new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(nonceBytes) },
      aesKey,
      toArrayBuffer(paddedPlaintext),
    ),
  );

  const rsBytes = new Uint8Array(4);
  new DataView(rsBytes.buffer).setUint32(0, 4096, false);
  const idLenBytes = new Uint8Array([asPublicBytes.byteLength]);

  return concatBytes(salt, rsBytes, idLenBytes, asPublicBytes, ciphertext);
}

export async function sendWebPushMessage(options: {
  subscription: PushSubscriptionData;
  payload: Record<string, unknown>;
  publicKey: string;
  privateJwk: JsonWebKey;
  subject?: string;
  ttlSeconds?: number;
  urgency?: "very-low" | "low" | "normal" | "high";
  topic?: "tyaga-rest";
  fetcher?: typeof fetch;
}): Promise<WebPushSendResult> {
  const {
    subscription,
    payload,
    publicKey,
    privateJwk,
    subject = "mailto:notifications@tyaga.app",
    ttlSeconds = 120,
    urgency = "high",
    topic,
    fetcher = fetch,
  } = options;
  const endpoint = pushEndpoint(subscription.endpoint);
  if (!endpoint) throw new Error("Push-провайдер не поддерживается");
  const rawPayload = encoder.encode(JSON.stringify(payload));
  const encrypted = await encryptWebPushPayload(
    rawPayload,
    subscription.keys.p256dh,
    subscription.keys.auth,
  );
  const authorization = await reusableVapidHeader(endpoint, subject, publicKey, privateJwk);
  const response = await fetcher(endpoint.href, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
    headers: {
      Authorization: authorization,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(Math.max(0, Math.round(ttlSeconds))),
      Urgency: urgency,
      ...(topic ? { Topic: topic } : {}),
    },
    body: toArrayBuffer(encrypted),
  });
  await response.body?.cancel().catch(() => undefined);
  return {
    ok: response.ok,
    status: response.status,
    gone: response.status === 404 || response.status === 410,
  };
}
