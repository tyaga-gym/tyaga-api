/** Generated Service Worker code. Only a Web Push event can reliably wake a suspended worker. */
export const restPushWorkerSource = `
const REST_META_CACHE = "tyaga-rest-meta-v1";
const REST_STATE_URL = "/__tyaga_rest_state";
const REST_ACTION_URL = "/__tyaga_rest_action";
const REST_TTL_MS = 180000;
const restClients = new Map();
const restMetaMemory = new Map();
let restWork = Promise.resolve();

function queueRest(task) {
  const work = restWork.then(task);
  restWork = work.catch(() => {});
  return work;
}

async function readRestMeta(key) {
  if (restMetaMemory.has(key)) return restMetaMemory.get(key);
  try {
    const cache = await caches.open(REST_META_CACHE);
    const record = await cache.match(key);
    return record ? await record.json() : null;
  } catch { return null; }
}

async function writeRestMeta(key, value) {
  restMetaMemory.set(key, value);
  try {
    const cache = await caches.open(REST_META_CACHE);
    if (value === null) await cache.delete(key);
    else await cache.put(key, new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } }));
  } catch { /* still deduplicated while this worker is alive */ }
}

const validRest = (timer) => Boolean(timer && typeof timer.accountId === "string" && timer.accountId &&
  typeof timer.workoutId === "string" && timer.workoutId && Number.isSafeInteger(timer.until) && timer.until > 0);
const restKey = (timer) => JSON.stringify([timer.accountId, timer.workoutId, timer.until]);
const restTag = (timer) => "tyaga-rest-" + timer.until;
const currentRestOwner = (state, accountId) => !state || state.accountId === accountId;
const restRecent = (timer) => timer.until + REST_TTL_MS > Date.now();
const restWindows = () => self.clients.matchAll({ type: "window", includeUncontrolled: true });

function trackRestWindow(event, accountId, inWorkout) {
  if (!event.source || typeof event.source.id !== "string") return;
  if (restClients.size >= 24) restClients.delete(restClients.keys().next().value);
  restClients.set(event.source.id, { accountId, inWorkout: Boolean(inWorkout) });
}

async function closeRestNotifications(match) {
  const notes = await self.registration.getNotifications?.() || [];
  for (const note of notes) {
    if (note.tag.startsWith("tyaga-rest-") && match(note.data || {})) note.close();
  }
}

async function restMessage(event, data) {
  const state = await readRestMeta(REST_STATE_URL);
  if (data.type === "SET_WORKOUT_STATE" && typeof data.accountId === "string" && data.accountId) {
    trackRestWindow(event, data.accountId, data.inWorkout);
    if (!currentRestOwner(state, data.accountId) || !state) {
      await writeRestMeta(REST_STATE_URL, { accountId: data.accountId });
      await writeRestMeta(REST_ACTION_URL, null);
      await closeRestNotifications((note) => note.accountId !== data.accountId);
    }
  } else if (data.type === "SCHEDULE_REST" && validRest(data.timer) && data.serverScheduled === true) {
    const timer = data.timer;
    if (!currentRestOwner(state, timer.accountId)) return;
    trackRestWindow(event, timer.accountId, data.inWorkout);
    const key = restKey(timer);
    await writeRestMeta(REST_STATE_URL, {
      ...state, accountId: timer.accountId, timer: { workoutId: timer.workoutId, until: timer.until, key },
    });
    await closeRestNotifications((note) => validRest(note) && note.accountId === timer.accountId && restKey(note) !== key);
  } else if (data.type === "CANCEL_REST") {
    if (data.accountId && !currentRestOwner(state, data.accountId)) return;
    const timer = state?.timer;
    if (timer && ((!data.workoutId || data.workoutId === timer.workoutId) &&
      (data.until == null || data.until === timer.until))) {
      await writeRestMeta(REST_STATE_URL, { ...state, timer: { ...timer, cancelled: true } });
    } else if (!timer && validRest(data)) {
      await writeRestMeta(REST_STATE_URL, {
        ...state, accountId: data.accountId, timer: { workoutId: data.workoutId, until: data.until, key: restKey(data), cancelled: true },
      });
    }
    await closeRestNotifications((note) => validRest(note) && (!data.accountId || data.accountId === note.accountId) &&
      (!data.workoutId || data.workoutId === note.workoutId) && (data.until == null || data.until === note.until));
  } else if (data.type === "CLEAR_REST_SESSION" && typeof data.accountId === "string" && data.accountId) {
    if (currentRestOwner(state, data.accountId)) {
      await writeRestMeta(REST_STATE_URL, { accountId: "" });
      await writeRestMeta(REST_ACTION_URL, null);
    }
    for (const [id, client] of restClients) if (client.accountId === data.accountId) restClients.delete(id);
    await closeRestNotifications((note) => note.accountId === data.accountId);
  } else if (data.type === "GET_REST_ACTION") {
    const pending = await readRestMeta(REST_ACTION_URL);
    const action = pending && pending.createdAt + REST_TTL_MS > Date.now() &&
      currentRestOwner(state, pending.accountId) && (!data.accountId || data.accountId === pending.accountId) ? pending : null;
    if (event.ports?.[0]) event.ports[0].postMessage({ action });
    else event.source?.postMessage({ type: "TYAGA_REST_ACTION", action });
  } else if (data.type === "ACK_REST_ACTION" && typeof data.id === "string") {
    const pending = await readRestMeta(REST_ACTION_URL);
    if (pending?.id === data.id) await writeRestMeta(REST_ACTION_URL, null);
  }
}

function isCurrentRest(state, data) {
  if (!currentRestOwner(state, data.accountId) || !restRecent(data)) return false;
  if (!state?.timer || !restRecent(state.timer)) return true;
  return !state.timer.cancelled && state.timer.key === restKey(data);
}

async function showRestPush(data) {
  if (!data || !["test", "rest-done"].includes(data.kind) || !data.accountId) return;
  const state = await readRestMeta(REST_STATE_URL);
  if (!currentRestOwner(state, data.accountId)) return;
  if (data.kind === "test") {
    await self.registration.showNotification("Тяга · тест уведомлений", {
      body: "Push-уведомление об окончании отдыха будет приходить так же.",
      icon: "/icon-192.png", tag: "tyaga-rest-test", data: { kind: "test", accountId: data.accountId },
    });
    return;
  }
  if (!validRest(data) || data.until > Date.now() + 5000 || !isCurrentRest(state, data)) return;
  const key = restKey(data);
  if (state?.shown === key) return;
  const windows = await restWindows();
  const visibleWorkout = windows.some((c) => c.visibilityState === "visible" &&
    restClients.get(c.id)?.accountId === data.accountId && restClients.get(c.id)?.inWorkout);
  const tag = restTag(data);
  const alreadyShown = (await self.registration.getNotifications?.({ tag }) || []).length > 0;
  const { accountId, workoutId, until, exerciseId, setId } = data;
  const exerciseName = typeof data.exerciseName === "string" ? data.exerciseName.trim().slice(0, 120) : "";
  if (!alreadyShown) {
    await self.registration.showNotification("Отдых завершён", {
      body: exerciseName ? exerciseName + " · пора к следующему подходу" : "Пора к следующему подходу",
      icon: "/icon-192.png", badge: "/icon-192.png", tag,
      ...(visibleWorkout ? { silent: true } : { vibrate: [220, 100, 220] }),
      data: { kind: "rest-done", accountId, workoutId, until, exerciseId, setId, exerciseName },
      actions: [{ action: "extend", title: "+30 с" }, { action: "open", title: "К подходу" }],
    });
  }
  await writeRestMeta(REST_STATE_URL, { ...state, accountId, shown: key });
}

function restAction(type, info, until = info.until) {
  return {
    id: "sw-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8), type,
    accountId: info.accountId, workoutId: info.workoutId, until,
    exerciseId: info.exerciseId || undefined, setId: info.setId || undefined, createdAt: Date.now(),
    ...(type === "extend" ? { previousUntil: info.until } : {}),
  };
}

async function focusRestWindow(action, focus) {
  const windows = await restWindows();
  const matching = windows.filter((c) => restClients.get(c.id)?.accountId === action?.accountId);
  const window = matching.find((c) => restClients.get(c.id)?.inWorkout) || matching.find((c) => c.focused) || matching[0] ||
    (focus ? windows.find((c) => c.focused) || windows[0] : null);
  if (window) {
    if (action) window.postMessage({ type: "TYAGA_REST_ACTION", action });
    if (!focus) return;
    try { await window.focus(); return; } catch { /* fall back to opening journal */ }
  }
  if (focus) await self.clients.openWindow("/");
}

async function restClick(action, info) {
  const state = await readRestMeta(REST_STATE_URL);
  const ownerMatches = typeof info.accountId === "string" && currentRestOwner(state, info.accountId);
  if (action !== "extend") {
    if (!ownerMatches) return;
    if (info.kind === "test") return { focus: true, action: null };
    const current = validRest(info) && (info.local ? restRecent(info) : isCurrentRest(state, info));
    const open = current ? restAction("open", info) : null;
    if (open) await writeRestMeta(REST_ACTION_URL, open);
    return { focus: true, action: open };
  }
  if (info.kind !== "rest-done" || !validRest(info) || !isCurrentRest(state, info)) return;
  const until = Date.now() + 30000;
  try {
    const subscription = await self.registration.pushManager?.getSubscription();
    if (!subscription) throw new Error("Push unavailable");
    const cancel = new AbortController();
    const timeout = setTimeout(() => cancel.abort(), 8000);
    let response;
    try {
      response = await fetch(new URL("/api/push/rest-timer", self.location.origin).href, {
        method: "PUT", mode: "same-origin", credentials: "same-origin", signal: cancel.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId: info.accountId, endpoint: subscription.endpoint, workoutId: info.workoutId,
          until, previousUntil: info.until, exerciseId: info.exerciseId, setId: info.setId, exerciseName: info.exerciseName,
        }),
      });
    } finally { clearTimeout(timeout); }
    if (response.status === 409) return;
    if (!response.ok || !(await response.json()).serverScheduled) throw new Error("Rest not scheduled");
  } catch {
    await self.registration.showNotification("Не удалось продлить отдых", {
      body: "Открой Тягу, чтобы проверить таймер.", icon: "/icon-192.png", tag: restTag(info),
      data: info, actions: [{ action: "open", title: "К подходу" }],
    });
    return;
  }
  const next = { ...info, until };
  await writeRestMeta(REST_STATE_URL, {
    ...state, accountId: info.accountId, timer: { workoutId: info.workoutId, until, key: restKey(next) },
  });
  const extended = restAction("extend", info, until);
  await writeRestMeta(REST_ACTION_URL, extended);
  return { focus: false, action: extended };
}

self.addEventListener("push", (event) => {
  let data;
  try { data = event.data?.json(); } catch { return; }
  event.waitUntil(queueRest(() => showRestPush(data)));
});
self.addEventListener("notificationclick", (event) => {
  const info = event.notification.data || {};
  event.notification.close();
  event.waitUntil(queueRest(() => restClick(event.action, info)).then((result) =>
    result && focusRestWindow(result.action, result.focus)));
});
`;
