import { json } from "./http";
import type { Env } from "./index";
import { num, object, str } from "./validation";
import { WebPushService } from "./WebPushService";

const ROUTE = "/api/push/";
const supported = (path: string) => ["vapid-key", "subscribe", "unsubscribe", "test", "rest-timer"].includes(path);

/** Authenticated by the worker before dispatch; only this browser's subscription is scheduled. */
export async function handleRestPush(
  request: Request,
  env: Pick<Env, "DB" | "REST_TIMER_DO" | "VAPID_SUBJECT">,
  ownerId: string,
  readJson: () => Promise<unknown>,
): Promise<Response> {
  const path = new URL(request.url).pathname.slice(ROUTE.length);
  const push = new WebPushService(env.DB);
  const namespace = env.REST_TIMER_DO;
  if (path === "vapid-key" && request.method === "GET") {
    if (!namespace) return json({ publicKey: null, subscribed: false, serverPushSupported: false });
    const [{ publicKey }, count] = await Promise.all([push.vapidKeys(), push.countForOwner(ownerId)]);
    return json({ publicKey, subscribed: count > 0, serverPushSupported: true });
  }
  if (path === "unsubscribe" && request.method === "POST") {
    const body = object(await readJson());
    await push.unsubscribe(ownerId, WebPushService.endpoint(body.endpoint));
    const count = await push.countForOwner(ownerId);
    return json({ subscribed: count > 0, count });
  }

  const notFound = () => json({ error: "Не найдено" }, 404);
  if (!supported(path)) return notFound();
  if (!namespace) return json({ error: "Серверные уведомления отдыха пока недоступны" }, 503);
  if (path === "subscribe" && request.method === "PUT") {
    const body = object(await readJson());
    await push.subscribe(ownerId, body.subscription,
      typeof body.userAgent === "string" ? body.userAgent : request.headers.get("User-Agent") ?? undefined);
    return json({ subscribed: true, count: await push.countForOwner(ownerId) });
  }

  const isTest = path === "test" && request.method === "POST";
  const isCancel = path === "rest-timer" && request.method === "DELETE";
  const isSchedule = path === "rest-timer" && request.method === "PUT";
  if (!isTest && !isCancel && !isSchedule) return notFound();
  const body = object(await readJson());
  if (body.accountId !== undefined && body.accountId !== ownerId)
    return json({ error: "Этот таймер принадлежит другому аккаунту" }, 409);
  const subscriptionId = await push.subscriptionId(ownerId, WebPushService.endpoint(body.endpoint));
  if (!subscriptionId) return json({ error: "Снова подключи push-уведомления на этом устройстве" }, 409);

  if (isTest) {
    const result = await push.sendToSubscription(ownerId, subscriptionId, {
      kind: "test",
      accountId: ownerId,
      title: "Тяга · тест уведомлений",
      body: "Push-уведомление об окончании отдыха будет приходить так же.",
    }, { subject: env.VAPID_SUBJECT, ttlSeconds: 60 });
    return json({ sent: Number(result === "sent"), removed: Number(result === "removed"), failed: Number(result !== "sent" && result !== "removed") });
  }

  const stub = namespace.get(namespace.idFromName(`${ownerId}:${subscriptionId}`));
  const command = async (target: "cancel" | "schedule", payload: Record<string, unknown>) => {
    const response = await stub.fetch(`https://rest-timer.internal/${target}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (response.status === 409) return json({ error: "Таймер отдыха уже изменился" }, 409);
    if (!response.ok) return json({ error: "Сервер не смог изменить таймер отдыха" }, 503);
    return target === "cancel" ? json({ cancelled: true }) : json({ scheduled: true, serverScheduled: true });
  };

  if (isCancel) return command("cancel", {
    workoutId: body.workoutId === undefined ? undefined : str(body.workoutId, 100, 1),
    until: body.until === undefined ? undefined : num(body.until, 1, Number.MAX_SAFE_INTEGER, true),
  });
  const now = Date.now();
  const previousUntil = body.previousUntil === undefined ? undefined : num(body.previousUntil, 1, Number.MAX_SAFE_INTEGER, true);
  return command("schedule", {
    ownerId,
    subscriptionId,
    workoutId: str(body.workoutId, 100, 1),
    until: num(body.until, now + 1, now + (previousUntil === undefined ? 7_200_000 : 45_000), true),
    previousUntil,
    exerciseId: typeof body.exerciseId === "string" ? body.exerciseId.slice(0, 120) : "",
    setId: typeof body.setId === "string" ? body.setId.slice(0, 100) : "",
    exerciseName: typeof body.exerciseName === "string" ? body.exerciseName.slice(0, 120) : "",
  });
}
