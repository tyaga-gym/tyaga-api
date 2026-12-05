import {
  base64UrlDecode,
  generateVapidKeys,
  pushEndpoint,
  sendWebPushMessage,
  type PushSubscriptionData,
} from "./WebPushCrypto";
import { InputError, object, str } from "./validation";

const MAX_SUBSCRIPTIONS_PER_OWNER = 12;

type VapidRow = { public_key: string; private_jwk: string };
type SubRow = { id: string; endpoint: string; p256dh: string; auth: string };
export type PushDelivery = "sent" | "removed" | "missing" | "failed" | "retry";

/** Подписки и постоянный VAPID-ключ приложения. Схема создаётся миграцией D1. */
export class WebPushService {
  constructor(private readonly db: D1Database) {}

  async vapidKeys(): Promise<{ publicKey: string; privateJwk: JsonWebKey }> {
    const select = () => this.db
      .prepare("SELECT public_key, private_jwk FROM push_vapid_keys WHERE id = 1")
      .first<VapidRow>();
    let persisted = await select();
    if (!persisted) {
      const generated = await generateVapidKeys();
      await this.db
        .prepare("INSERT OR IGNORE INTO push_vapid_keys (id, public_key, private_jwk, created_at) VALUES (1, ?, ?, ?)")
        .bind(generated.publicKey, JSON.stringify(generated.privateJwk), new Date().toISOString())
        .run();
      persisted = await select();
    }
    if (!persisted) throw new Error("Не удалось сохранить VAPID-ключ");
    return { publicKey: persisted.public_key, privateJwk: JSON.parse(persisted.private_jwk) as JsonWebKey };
  }

  static endpoint(value: unknown): string {
    const url = pushEndpoint(str(value, 2048, 8));
    if (!url) throw new InputError("Этот адрес провайдера Web Push не поддерживается");
    return url.href;
  }

  private static async parseSubscription(value: unknown): Promise<PushSubscriptionData> {
    const raw = object(value);
    const endpoint = this.endpoint(raw.endpoint);
    const keys = object(raw.keys);
    const p256dh = str(keys.p256dh, 256, 20);
    const auth = str(keys.auth, 128, 10);
    try {
      const pub = base64UrlDecode(p256dh);
      if (pub.byteLength !== 65 || pub[0] !== 0x04 || base64UrlDecode(auth).byteLength !== 16) {
        throw new Error("bad key length");
      }
      // Reject malformed/off-curve points now, not after arming a timer.
      await crypto.subtle.importKey("raw", new Uint8Array(pub), { name: "ECDH", namedCurve: "P-256" }, false, []);
    } catch {
      throw new InputError("Некорректные ключи push-подписки");
    }
    return { endpoint, keys: { p256dh, auth } };
  }

  async subscribe(ownerId: string, rawSubscription: unknown, userAgent?: string): Promise<void> {
    const sub = await WebPushService.parseSubscription(rawSubscription);
    const now = new Date().toISOString();
    // When this browser switches accounts, rotate its internal subscription id as well.
    // An in-flight alarm for the old owner can never look up the new owner's endpoint.
    await this.db.batch([
      this.db.prepare(
        `INSERT INTO push_subscriptions (id, owner_id, endpoint, p256dh, auth, user_agent, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET
           id = CASE WHEN push_subscriptions.owner_id = excluded.owner_id THEN push_subscriptions.id ELSE excluded.id END,
           owner_id = excluded.owner_id,
           p256dh = excluded.p256dh,
           auth = excluded.auth,
           user_agent = excluded.user_agent,
           updated_at = excluded.updated_at`,
      ).bind(crypto.randomUUID(), ownerId, sub.endpoint, sub.keys.p256dh, sub.keys.auth, userAgent?.slice(0, 200) ?? null, now, now),
      this.db.prepare(
        `DELETE FROM push_subscriptions WHERE owner_id = ? AND id IN (
          SELECT id FROM push_subscriptions WHERE owner_id = ?
          ORDER BY updated_at DESC, (endpoint = ?) DESC, id LIMIT -1 OFFSET ?
        )`,
      ).bind(ownerId, ownerId, sub.endpoint, MAX_SUBSCRIPTIONS_PER_OWNER),
    ]);
  }

  async unsubscribe(ownerId: string, endpoint: string): Promise<void> {
    await this.db.prepare("DELETE FROM push_subscriptions WHERE owner_id = ? AND endpoint = ?")
      .bind(ownerId, endpoint).run();
  }

  async countForOwner(ownerId: string): Promise<number> {
    const row = await this.db.prepare("SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE owner_id = ?")
      .bind(ownerId).first<{ cnt: number }>();
    return row?.cnt ?? 0;
  }

  async subscriptionId(ownerId: string, endpoint: string): Promise<string | undefined> {
    const row = await this.db.prepare("SELECT id FROM push_subscriptions WHERE owner_id = ? AND endpoint = ?")
      .bind(ownerId, endpoint).first<{ id: string }>();
    return row?.id;
  }

  async sendToSubscription(
    ownerId: string,
    subscriptionId: string,
    payload: Record<string, unknown>,
    options: { fetcher?: typeof fetch; subject?: string; ttlSeconds?: number; topic?: "tyaga-rest" } = {},
  ): Promise<PushDelivery> {
    const row = await this.db.prepare("SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE id = ? AND owner_id = ?")
      .bind(subscriptionId, ownerId).first<SubRow>();
    if (!row) return "missing";
    if (!pushEndpoint(row.endpoint)) return "failed";
    const { publicKey, privateJwk } = await this.vapidKeys();
    const result = await sendWebPushMessage({
      subscription: { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
      payload,
      publicKey,
      privateJwk,
      ...options,
    });
    if (result.ok) return "sent";
    if (result.gone) {
      await this.db.prepare("DELETE FROM push_subscriptions WHERE id = ? AND owner_id = ? AND p256dh = ? AND auth = ?")
        .bind(row.id, ownerId, row.p256dh, row.auth).run();
      return "removed";
    }
    return result.status === 408 || result.status === 429 || result.status >= 500 ? "retry" : "failed";
  }
}
