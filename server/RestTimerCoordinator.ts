import { WebPushService } from "./WebPushService";

export const REST_TIMER_TTL_MS = 180_000;

export interface ScheduledRestTimer {
  ownerId: string;
  subscriptionId: string;
  workoutId: string;
  until: number;
  exerciseId: string;
  setId: string;
  exerciseName: string;
}

type StoredRestTimer = ScheduledRestTimer & { completed?: boolean };
type ScheduleRequest = ScheduledRestTimer & { previousUntil?: number };
type CancelRequest = { workoutId?: string; until?: number };

export interface CoordinatorEnv {
  DB: D1Database;
  VAPID_SUBJECT?: string;
}

const sameTimer = (current: StoredRestTimer | undefined, target: ScheduledRestTimer) =>
  current?.workoutId === target.workoutId && current.until === target.until;

/** An alarm per authenticated browser subscription, persisted outside the browser. */
export class RestTimerCoordinator {
  private sending = false;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: CoordinatorEnv,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/schedule") {
      const { previousUntil, ...timer } = (await request.json()) as ScheduleRequest;
      const scheduled = await this.state.storage.transaction(async (storage) => {
        const current = await storage.get<StoredRestTimer>("timer");
        if (previousUntil !== undefined) {
          const now = Date.now();
          // A button on an old notification cannot replace another rest or resurrect a cancellation.
          if (
            !current || current.workoutId !== timer.workoutId || current.until !== previousUntil ||
            previousUntil > now || previousUntil + REST_TIMER_TTL_MS <= now
          ) return false;
        } else if (current?.completed && sameTimer(current, timer)) {
          return true;
        }
        await storage.put("timer", timer);
        await storage.setAlarm(timer.until);
        return true;
      });
      return new Response(null, { status: scheduled ? 204 : 409 });
    }
    if (request.method === "POST" && path === "/cancel") {
      const expected = (await request.json()) as CancelRequest;
      const cancelled = await this.state.storage.transaction(async (storage) => {
        const current = await storage.get<StoredRestTimer>("timer");
        if (!current) return true;
        if ((expected.workoutId !== undefined && expected.workoutId !== current.workoutId) ||
          (expected.until !== undefined && expected.until !== current.until)) return false;
        await storage.delete("timer");
        await storage.deleteAlarm();
        return true;
      });
      return new Response(null, { status: cancelled ? 204 : 409 });
    }
    return new Response(null, { status: 404 });
  }

  async alarm(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      const timer = await this.state.storage.transaction(async (storage) => {
        const current = await storage.get<StoredRestTimer>("timer");
        if (!current) return;
        const now = Date.now();
        const expires = current.until + REST_TIMER_TTL_MS;
        if (!current.subscriptionId || now >= expires) {
          await storage.delete("timer");
          return;
        }
        // A previous alarm may already have been queued when the deadline changed.
        if (current.until > now || current.completed) {
          await storage.setAlarm(current.completed ? expires : current.until);
          return;
        }
        return current;
      });
      if (!timer) return;
      const push = new WebPushService(this.env.DB);
      const result = await push.sendToSubscription(timer.ownerId, timer.subscriptionId, {
        kind: "rest-done",
        accountId: timer.ownerId,
        workoutId: timer.workoutId,
        until: timer.until,
        exerciseId: timer.exerciseId,
        setId: timer.setId,
        exerciseName: timer.exerciseName,
      }, {
        subject: this.env.VAPID_SUBJECT,
        ttlSeconds: Math.max(0, Math.floor((timer.until + REST_TIMER_TTL_MS - Date.now()) / 1000)),
        topic: "tyaga-rest",
      });
      // Cloudflare retries a thrown alarm. Keep the timer until accepted or the retry window ends.
      if (result === "retry") throw new Error("Провайдер Web Push временно недоступен");
      await this.state.storage.transaction(async (storage) => {
        const current = await storage.get<StoredRestTimer>("timer");
        if (!current || !sameTimer(current, timer)) return;
        // Retain completion just long enough for +30 s to refer to this timer once.
        await storage.put("timer", { ...current, completed: true });
        await storage.setAlarm(timer.until + REST_TIMER_TTL_MS);
      });
    } finally {
      this.sending = false;
    }
  }
}
