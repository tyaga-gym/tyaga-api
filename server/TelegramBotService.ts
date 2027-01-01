// Telegram Bot Service for Tyaga Nutrition Tracker:
//   - Fast webhook ingress: constant-time secret verification -> D1 update_id dedup -> Queue (200 OK <80ms)
//   - Consumer: text/voice/photo/label/barcode L1-L4 + NUT-01..NUT-14 verifier
//   - edited_message live recalculation & reply edits ("без соуса", "не 200 а 120")
//   - Bodyweight ("вес 82.4" -> Huber-EWMA) & creatine commands
//   - DUP auto day-type + ConflictArbiter-gated 1-line calm coaching + weekly check-in buttons
//   - Scheduled Cron: 03:30 local auto-close, update_id cleanup, opt-in reminder, consensus promotion.

import {
  AdaptiveTdeeEstimator,
  MacroPeriodizer,
  NutritionPhaseController,
  type DailyNutritionLog,
  type DupDayType,
  type GoalMode,
  type NutritionProfile,
} from "@tyaga-app/core/domain/AdaptiveNutritionEngine";
import {
  computeRecipeMacros,
  parseBotMessage,
  parseReplyEditInstruction,
  resolveCookingState,
  splitFoodSegments,
} from "@tyaga-app/core/domain/FoodTextParser";
import {
  classifyTrainingDayFromWorkouts,
  evaluateDayCompletionStatus,
  localClockInTimeZone,
  resolveLocalLogDate,
} from "@tyaga-app/core/domain/NutritionAggregation";
import {
  buildEntryMacrosAndUncertainty,
  validateGs1Barcode,
  verifyNutritionItem,
  type DailyNutritionAggregate,
  type FoodEntry,
  type InputChannel,
  type MealSlot,
  type NutritionSourceType,
} from "@tyaga-app/core/domain/NutritionVerifier";
import { addCalendarDays } from "@tyaga-app/core/lib/calendar";
import type { Workout } from "@tyaga-app/core/lib/types";
import type { Env } from "./env";
import { anonymizeUserHash, FoodAiPipeline, hasTextAiProvider } from "./FoodAiPipeline";
import { FoodCatalogService } from "./FoodCatalogService";
import { errorName, logEvent } from "./logger";
import { NutritionSyncV2Repository } from "./NutritionSyncV2Repository";
import {
  escapeTelegramHtml,
  TelegramClient,
  verifyWebhookSecret,
  type TelegramInlineButton,
  type TelegramMessage,
  type TelegramReplyMarkup,
  type TelegramUpdate,
} from "./TelegramClient";
import { TelegramLinkService, type TelegramLinkRow } from "./TelegramLinkService";
import { TelegramAuthService } from "./TelegramAuthService";
import { PhotoSessionService } from "./PhotoSessionService";
import { notifyUserSync } from "./UserSyncNotifier";
import {
  parseGs1DataMatrixToEan13,
  type ClarificationQuestion,
  type PhotoDraftState,
} from "@tyaga-app/core/domain/PhotoAnalysisEngine";

const DAY_TYPE_LABEL: Readonly<Record<DupDayType, string>> = {
  legs: "День ног +12%",
  pull: "День тяги +6%",
  push: "День жима",
  rest: "Отдых −18%",
  deload: "Разгрузка",
};

const SLOT_LABEL: Readonly<Record<MealSlot, string>> = {
  breakfast: "Завтрак",
  lunch: "Обед",
  dinner: "Ужин",
  snack: "Перекус",
  pre_workout: "До тренировки",
  post_workout: "После тренировки",
  other: "Приём пищи",
};

function formatPhotoDraftCardHtml(
  draft: PhotoDraftState,
  questions: readonly ClarificationQuestion[],
): string {
  const sigmaChanged = draft.initialSigmaKcal > draft.sigmaKcal + 5;
  const sigmaText = sigmaChanged
    ? `±${Math.round(draft.initialSigmaKcal)} → ±${Math.round(draft.sigmaKcal)} ккал`
    : `±${Math.round(draft.sigmaKcal)} ккал`;
  const lines = [
    `📸 <b>${escapeTelegramHtml(draft.dishSummary)} · ~${Math.round(draft.totalMacros.kcal)} ккал</b> <i>(${sigmaText})</i>`,
    `Б ${Math.round(draft.totalMacros.proteinG)} г · Ж ${Math.round(draft.totalMacros.fatG)} г · У ${Math.round(draft.totalMacros.carbsG)} г · Клетчатка ${Math.round(draft.totalMacros.fiberG)} г`,
    "",
    ...draft.ingredients.slice(0, 6).map(
      (i) => `• ${escapeTelegramHtml(i.name)} — ${Math.round(i.grams)} г (${Math.round((i.per100g.kcal * i.grams) / 100)} ккал)`,
    ),
  ];
  if (questions.length > 0) {
    lines.push("", `❓ <b>${escapeTelegramHtml(questions[0].promptRu)}</b>`);
  } else if (draft.clarificationApplied) {
    lines.push("", "✨ <i>Точность улучшена — учтём в TDEE точнее.</i>");
  }
  return lines.join("\n");
}

function buildPhotoDraftMarkup(
  shortId: string,
  questions: readonly ClarificationQuestion[],
  allowSecondFrame: boolean,
  env: Env,
): TelegramReplyMarkup {
  const rows: TelegramInlineButton[][] = [];
  for (const q of questions.slice(0, 2)) {
    const btns = q.options.slice(0, 4).map((opt) => ({
      text: opt.labelRu.slice(0, 26),
      callback_data: `p:${shortId}:${q.id}:${opt.id}`.slice(0, 64),
    }));
    if (btns.length <= 2) {
      rows.push(btns);
    } else {
      rows.push(btns.slice(0, 2));
      rows.push(btns.slice(2, 4));
    }
  }
  const bottom: TelegramInlineButton[] = [
    { text: "✓ Записать как есть", callback_data: `pc:${shortId}` },
  ];
  if (allowSecondFrame) {
    bottom.push({ text: "📷 2-й ракурс / этикетка", callback_data: `p2:${shortId}` });
  }
  rows.push(bottom);
  if (env.TG_MINI_APP_URL?.trim()) {
    rows.push([{ text: "✎ Править состав в Mini App", web_app: { url: env.TG_MINI_APP_URL.trim() } }]);
  }
  return { inline_keyboard: rows };
}

function renderProgressBar(current: number, target: number, width = 10): string {
  const ratio = target > 0 ? Math.max(0, Math.min(1, current / target)) : 0;
  const filled = Math.round(ratio * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

interface AccountContext {
  timeZone: string;
  profile: NutritionProfile;
  goalMode: GoalMode;
  targetKcal: number;
  bmrKcal: number;
  ffmKg: number;
  creatineStartDate: string | null;
  creatineStopDate: string | null;
}

async function loadAccountContext(db: D1Database, userId: string): Promise<AccountContext> {
  const [acc, np] = await Promise.all([
    db
      .prepare("SELECT platform_id, time_zone, body_mass_kg FROM accounts WHERE id = ?")
      .bind(userId)
      .first<{ platform_id: string; time_zone: string; body_mass_kg: number | null }>(),
    db
      .prepare("SELECT * FROM nutrition_profiles WHERE user_id = ?")
      .bind(userId)
      .first<Record<string, unknown>>(),
  ]);
  const platformId = acc?.platform_id || userId;
  const latestWeightRow = await db
    .prepare(
      "SELECT payload FROM bodyweight_documents WHERE owner_id IN (?, ?) AND doc_key LIKE 'weight:%' AND deleted = 0 ORDER BY doc_key DESC LIMIT 1",
    )
    .bind(platformId, userId)
    .first<{ payload: string }>()
    .catch(() => null);

  let latestWeighInKg: number | null = null;
  if (latestWeightRow?.payload) {
    try {
      const parsed = JSON.parse(latestWeightRow.payload) as { weightKg?: number; kg?: number };
      const w = Number(parsed.weightKg ?? parsed.kg);
      if (Number.isFinite(w) && w >= 30 && w <= 300) latestWeighInKg = w;
    } catch {
      // ignore malformed row
    }
  }

  const timeZone = acc?.time_zone || "Europe/Moscow";
  const weightKg = Number(latestWeighInKg ?? acc?.body_mass_kg ?? np?.baseline_weight_kg ?? 80);
  const profile: NutritionProfile = {
    sex: (np?.sex as NutritionProfile["sex"]) ?? "male",
    ageYears: Number(np?.age_years ?? 28),
    heightCm: Number(np?.height_cm ?? 178),
    weightKg,
    bodyFatPct: np?.body_fat_pct === null || np?.body_fat_pct === undefined ? null : Number(np.body_fat_pct),
    ffmFormula: (np?.ffm_formula as NutritionProfile["ffmFormula"]) ?? "janmahasatian",
    neatLevel: (np?.neat_level as NutritionProfile["neatLevel"]) ?? "moderate",
    weeklyTrainingSessions: Number(np?.weekly_training_sessions ?? 4),
    trainingLevel: (np?.training_level as NutritionProfile["trainingLevel"]) ?? "intermediate",
    longLevers: Number(np?.long_levers ?? 0) === 1,
  };
  const goalMode = ((np?.goal_mode_v2 ?? np?.goal_mode) as GoalMode) ?? "maintenance";
  const est = new AdaptiveTdeeEstimator().estimatePriorTdee(profile);
  const targetKcal = Number(np?.current_target_kcal ?? est.priorTdeeKcal);
  return {
    timeZone,
    profile,
    goalMode,
    targetKcal,
    bmrKcal: est.bmrKcal,
    ffmKg: est.ffmKg,
    creatineStartDate: np?.creatine_start_date ? String(np.creatine_start_date) : null,
    creatineStopDate: np?.creatine_stop_date ? String(np.creatine_stop_date) : null,
  };
}

const VALID_DUP_DAY_TYPES = new Set<DupDayType>(["legs", "pull", "push", "rest", "deload"]);

async function resolveDayType(db: D1Database, userId: string, dateIso: string): Promise<DupDayType> {
  const override = await db
    .prepare("SELECT day_type FROM daily_daytype_overrides WHERE user_id = ? AND log_date = ?")
    .bind(userId, dateIso)
    .first<{ day_type: string }>()
    .catch(() => null);
  if (override?.day_type && VALID_DUP_DAY_TYPES.has(override.day_type as DupDayType)) {
    return override.day_type as DupDayType;
  }
  const acc = await db
    .prepare("SELECT platform_id FROM accounts WHERE id = ?")
    .bind(userId)
    .first<{ platform_id: string }>()
    .catch(() => null);
  const platformId = acc?.platform_id || userId;
  const [rows, routineRows] = await Promise.all([
    db
      .prepare("SELECT payload FROM workouts WHERE owner_id IN (?, ?) AND date = ?")
      .bind(platformId, userId, dateIso)
      .all<{ payload: string }>()
      .catch(() => ({ results: [] as Array<{ payload: string }> })),
    db
      .prepare("SELECT payload FROM routines WHERE owner_id IN (?, ?)")
      .bind(platformId, userId)
      .all<{ payload: string }>()
      .catch(() => ({ results: [] as Array<{ payload: string }> })),
  ]);
  const workouts = rows.results.map((r) => JSON.parse(r.payload) as Workout);
  const routines = routineRows.results
    .map((r) => {
      try {
        return JSON.parse(r.payload);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return classifyTrainingDayFromWorkouts(dateIso, workouts, routines, false);
}

/** Calm 1-line coaching respecting ConflictArbiter priority P0..P3 and epistemic humility. */
function buildCalmCoachingHint(
  agg: DailyNutritionAggregate,
  dayTargetKcal: number,
  proteinTargetG: number,
  carbsTargetG: number,
  localHour: number,
  safetyFloorKcal: number,
): string | null {
  // P0: Energy safety floor (late evening)
  if (localHour >= 20 && agg.totals.kcal > 0 && agg.totals.kcal < safetyFloorKcal) {
    return `Ниже защитного порога энергии (${safetyFloorKcal} ккал) — для восстановления лучше добрать ужин.`;
  }
  // P3: Protein shortfall near evening
  if (localHour >= 18 && agg.totals.proteinG < proteinTargetG * 0.6) {
    const rem = Math.max(0, Math.round(proteinTargetG - agg.totals.proteinG));
    return `До цели по белку осталось ${rem} г — удобно закрыть творогом, птицей или протеином.`;
  }
  // P3: Carb context on leg day
  if (agg.trainingDayType === "legs" && localHour < 15 && agg.totals.carbsG < carbsTargetG * 0.45) {
    const rem = Math.max(0, Math.round(carbsTargetG - agg.totals.carbsG));
    return `Сегодня день ног (+12%): запас по углеводам ещё ${rem} г под тренировку.`;
  }
  return null;
}

function formatMealCardHtml(
  title: string,
  entries: readonly FoodEntry[],
  agg: DailyNutritionAggregate,
  dayTargetKcal: number,
  macroTargets: { proteinG: number; fatG: number; carbsG: number },
  hint: string | null,
  isPhoto: boolean,
  rolledToYesterday: boolean,
  extraFooter?: string,
): string {
  const sumKcal = Math.round(entries.reduce((s, e) => s + e.macros.kcal, 0));
  const sumSigma = Math.round(Math.sqrt(entries.reduce((s, e) => s + e.sigmaKcal * e.sigmaKcal, 0)));
  const header = isPhoto
    ? `📸 <b>${escapeTelegramHtml(title)} · ~${sumKcal} ккал</b> <i>(±${sumSigma} ккал)</i>`
    : `🍽 <b>${escapeTelegramHtml(title)} · ${sumKcal} ккал</b> <i>(±${sumSigma} ккал)</i>`;

  const lines = entries.map((e) => {
    const stateTag =
      e.weightState === "raw_dry"
        ? "сухой"
        : e.weightState === "cooked_boiled"
          ? "варёный"
          : e.weightState === "cooked_dry_heat"
            ? "готовый"
            : "";
    const meta = stateTag ? ` · ${stateTag}` : "";
    return `• ${escapeTelegramHtml(e.displayName)} — ${Math.round(e.grams)} г${meta} (${Math.round(e.macros.kcal)} ккал · Б ${Math.round(e.macros.proteinG)} · Ж ${Math.round(e.macros.fatG)} · У ${Math.round(e.macros.carbsG)})`;
  });

  const remKcal = Math.round(dayTargetKcal - agg.totals.kcal);
  const remP = Math.round(macroTargets.proteinG - agg.totals.proteinG);
  const remF = Math.round(macroTargets.fatG - agg.totals.fatG);
  const remC = Math.round(macroTargets.carbsG - agg.totals.carbsG);
  const bar = renderProgressBar(agg.totals.kcal, dayTargetKcal);
  const dayLabel = DAY_TYPE_LABEL[agg.trainingDayType];

  const parts = [header, ...lines, ""];
  if (rolledToYesterday) {
    parts.push("📅 <i>Записал на вчера (сутки ещё открыты)</i>");
  }
  parts.push(
    `<b>Сегодня (${dayLabel}):</b> <code>${bar}</code> ${Math.round(agg.totals.kcal)} / ${Math.round(dayTargetKcal)} ккал`,
    `Остаток: <b>${remKcal} ккал</b> · Б ${remP} г · Ж ${remF} г · У ${remC} г`,
  );
  if (hint) parts.push(`<i>💡 ${escapeTelegramHtml(hint)}</i>`);
  if (extraFooter) parts.push(extraFooter);
  return parts.join("\n");
}

function defaultCardKeyboard(firstEntryId: string, rolledToYesterday: boolean, dateIso: string): TelegramReplyMarkup {
  const row1 = [
    { text: "⚖️ Вес", callback_data: `w:${firstEntryId}` },
    { text: "🔄 Сырой/Готовый", callback_data: `t:${firstEntryId}` },
    { text: "🗑 Отмена", callback_data: `u:${firstEntryId}` },
  ];
  const rows = [row1];
  if (rolledToYesterday) {
    rows.push([{ text: "➡️ Перенести на сегодня", callback_data: `mt:${firstEntryId}:${dateIso}` }]);
  }
  return { inline_keyboard: rows };
}

export function parseSlashCommand(text: string): { cmd: string; args: string } | null {
  const match = text.trim().match(/^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (!match) return null;
  return { cmd: match[1].toLowerCase(), args: (match[2] ?? "").trim() };
}

function miniAppMarkup(env: Env, label = "📱 Открыть трекер «Тяга»"): TelegramReplyMarkup | undefined {
  if (!env.TG_MINI_APP_URL?.trim()) return undefined;
  return { inline_keyboard: [[{ text: label, web_app: { url: env.TG_MINI_APP_URL.trim() } }]] };
}

/** Fast webhook ingress: verify secret -> dedup update_id in D1 -> enqueue / run safely -> 200 OK. */
export async function handleTelegramWebhook(
  request: Request,
  env: Env,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  const secretOk = await verifyWebhookSecret(
    request.headers.get("X-Telegram-Bot-Api-Secret-Token"),
    env.TG_WEBHOOK_SECRET,
  );
  if (!secretOk) return new Response("Unauthorized", { status: 401 });

  let update: TelegramUpdate;
  try {
    update = (await request.json()) as TelegramUpdate;
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  if (!update || typeof update.update_id !== "number") {
    return new Response("Bad Request", { status: 400 });
  }

  // Atomic idempotency check in D1
  const dedup = await env.DB.prepare(
    "INSERT OR IGNORE INTO telegram_processed_updates (update_id, received_at_ms) VALUES (?, ?)",
  )
    .bind(update.update_id, Date.now())
    .run();
  if ((dedup.meta?.changes ?? 0) === 0) {
    return new Response(JSON.stringify({ ok: true, duplicate: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  const runSafely = async () => {
    try {
      await processTelegramUpdate(update, env);
    } catch (error) {
      logEvent({
        level: "error",
        event: "telegram_update_failed",
        errName: errorName(error),
        meta: { updateId: update.update_id },
      });
      const fallbackChatId =
        update.message?.chat.id ??
        update.edited_message?.chat.id ??
        update.callback_query?.message?.chat.id ??
        update.callback_query?.from.id;
      if (fallbackChatId && env.TG_BOT_TOKEN) {
        const tg = new TelegramClient(env.TG_BOT_TOKEN);
        await tg
          .sendMessage(
            fallbackChatId,
            "Не получилось обработать сообщение — попробуй ещё раз или открой трекер «Тяга».",
            miniAppMarkup(env, "📱 Открыть «Тягу»"),
          )
          .catch(() => {});
      }
    }
  };

  const incomingText = (update.message?.text ?? update.edited_message?.text ?? "").trim();
  const isImmediateCommand = Boolean(parseSlashCommand(incomingText)) || Boolean(update.callback_query);

  if (env.NUTRITION_TG_QUEUE) {
    await env.NUTRITION_TG_QUEUE.send(update);
  } else if (isImmediateCommand || !ctx?.waitUntil) {
    await runSafely();
  } else {
    ctx.waitUntil(runSafely());
  }

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

export async function processTelegramUpdate(
  update: TelegramUpdate,
  env: Env,
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
): Promise<void> {
  if (!env.TG_BOT_TOKEN) return;
  const links = new TelegramLinkService(env.DB);
  const client = new TelegramClient(
    env.TG_BOT_TOKEN,
    (chatId) => links.markBotBlocked(chatId),
    fetchImpl,
  );
  const catalog = new FoodCatalogService(env.CATALOG_DB, fetchImpl);
  const ai = new FoodAiPipeline(env, fetchImpl);

  if (update.callback_query) {
    await handleCallback(update, env, links, client);
    return;
  }

  const isEdit = Boolean(update.edited_message);
  const msg = update.edited_message ?? update.message;
  if (!msg || !msg.from) return;
  const chatId = msg.chat.id;
  const tgUserId = msg.from.id;
  const text = (msg.text ?? msg.caption ?? "").trim();
  const parsedCmd = parseSlashCommand(text);

  // Handle /start lnk_<token> or log_<token> with explicit RFC 8628 confirmation
  const linkMatch = parsedCmd?.cmd === "start" ? parsedCmd.args.match(/^(lnk|log)_([A-Za-z0-9_-]{16,60})$/) : null;
  if (linkMatch) {
    const tgAuth = new TelegramAuthService(env);
    const lookup = await tgAuth.lookupForBotConfirmation(
      { kind: "deep_link", value: linkMatch[2] },
      tgUserId,
    );
    if (!lookup.ok) {
      await client.sendMessage(
        chatId,
        "⚠️ Ссылка истекла или уже использована. Создай новую на сайте «Тяги».",
      );
      return;
    }
    const actionTitle =
      lookup.purpose === "login_tg_to_web"
        ? "Войти на сайт «Тяги» с этим Telegram?"
        : `Подключить этот Telegram к аккаунту ${escapeTelegramHtml(lookup.maskedEmail)}?`;
    const btnYes = lookup.purpose === "login_tg_to_web" ? "✅ Да, это я вхожу" : "✅ Да, подключить";
    await client.sendMessage(
      chatId,
      [
        `🔐 <b>${actionTitle}</b>`,
        `Устройство: ${escapeTelegramHtml(lookup.deviceLabel)} · ${escapeTelegramHtml(lookup.cityHint)}`,
      ].join("\n"),
      {
        inline_keyboard: [
          [
            { text: btnYes, callback_data: `ac:${lookup.tokenId}:1` },
            { text: "❌ Это не я", callback_data: `ac:${lookup.tokenId}:0` },
          ],
        ],
      },
    );
    return;
  }

  // Handle 6-digit auth/link code directly (RFC 8628 phishing defense)
  if (/^\d{6}$/.test(text)) {
    const tgAuth = new TelegramAuthService(env);
    const lookup = await tgAuth.lookupForBotConfirmation(
      { kind: "short_code", value: text },
      tgUserId,
    );
    if (!lookup.ok) {
      await client.sendMessage(
        chatId,
        lookup.reason === "rate_limited"
          ? "⏳ Слишком много попыток ввода кода. Подожди 15 минут."
          : "⚠️ Код не найден или истёк. Запроси новый на сайте «Тяги».",
      );
      return;
    }
    const actionTitle =
      lookup.purpose === "login_tg_to_web"
        ? "Подтвердить вход на сайт «Тяги»?"
        : `Привязать Telegram к аккаунту ${escapeTelegramHtml(lookup.maskedEmail)}?`;
    await client.sendMessage(
      chatId,
      [
        `🔐 <b>${actionTitle}</b>`,
        `Устройство: ${escapeTelegramHtml(lookup.deviceLabel)} · ${escapeTelegramHtml(lookup.cityHint)}`,
      ].join("\n"),
      {
        inline_keyboard: [
          [
            { text: lookup.purpose === "login_tg_to_web" ? "✅ Да, это я вхожу" : "✅ Да, подключить", callback_data: `ac:${lookup.tokenId}:1` },
            { text: "❌ Это не я", callback_data: `ac:${lookup.tokenId}:0` },
          ],
        ],
      },
    );
    return;
  }

  // Handle GS1 DataMatrix («Честный ЗНАК») text scan
  if (text.length >= 12 && (text.startsWith("]d2") || text.startsWith("010") || text.startsWith("(01)"))) {
    const gs1 = parseGs1DataMatrixToEan13(text);
    if (gs1.valid) {
      const tempRepo = new NutritionSyncV2Repository(env.DB, (await links.ensureShadowAccount(tgUserId, chatId, msg.from.first_name, msg.from.username)).user_id);
      const lookup = await catalog.lookupBarcode(gs1.ean13, tempRepo);
      if (lookup.match) {
        const g = lookup.match.defaultPackageGrams ?? 100;
        const calc = buildEntryMacrosAndUncertainty(lookup.match.macrosPer100g, g, "verified_barcode");
        await client.sendMessage(
          chatId,
          `🏷 <b>${escapeTelegramHtml(lookup.match.canonicalName)}</b> (${gs1.ean13})\n${Math.round(calc.macros.kcal)} ккал / ${g} г · Б ${Math.round(calc.macros.proteinG)} · Ж ${Math.round(calc.macros.fatG)} · У ${Math.round(calc.macros.carbsG)}`,
          miniAppMarkup(env, "📱 Открыть и записать"),
        );
        return;
      }
    }
  }

  // Ensure account exists (shadow onboarding for Telegram-first users)
  let linkRow: TelegramLinkRow | null = await links.getActiveLinkByTelegramId(tgUserId);
  if (!linkRow) {
    linkRow = await links.ensureShadowAccount(tgUserId, chatId, msg.from.first_name, msg.from.username);
  }

  if (parsedCmd?.cmd === "start") {
    await client.sendMessage(
      chatId,
      [
        "Привет! Это <b>«Тяга»</b> — трекер питания с дневником, фото-распознаванием, сканером штрихкодов, трендом веса Huber-EWMA и адаптивным TDEE Калмана.",
        "",
        "Открывай полноценное приложение кнопкой ниже — или просто присылай сюда еду текстом, голосом, фото тарелки/этикетки или вес тела (<code>вес 82.4</code>).",
        "Команды: /app · /today · /checkin · /export · /help",
      ].join("\n"),
      miniAppMarkup(env),
    );
    return;
  }

  if (parsedCmd?.cmd === "app") {
    await client.sendMessage(
      chatId,
      env.TG_MINI_APP_URL
        ? "Нажми кнопку ниже, чтобы открыть полноценный трекер питания «Тяга»:"
        : "Mini App URL пока не настроен на сервере.",
      miniAppMarkup(env),
    );
    return;
  }

  const userId = linkRow.user_id;
  const syncRepo = new NutritionSyncV2Repository(env.DB, userId);
  const accCtx = await loadAccountContext(env.DB, userId);
  const nowMs = Date.now();
  const clock = localClockInTimeZone(nowMs, accCtx.timeZone);
  const yesterdayIso = addCalendarDays(clock.dateIso, -1);
  const yesterdayAgg = await syncRepo.getDailyAggregate(yesterdayIso);
  const todayEntries = await syncRepo.listDayEntries(clock.dateIso);
  const resolvedDate = resolveLocalLogDate(
    nowMs,
    accCtx.timeZone,
    yesterdayAgg?.dayStatus === "open",
    todayEntries.length,
  );
  const trainingDayType = await resolveDayType(env.DB, userId, resolvedDate.logDate);
  const macroTargets = new MacroPeriodizer().allocateDailyMacros(
    accCtx.targetKcal,
    accCtx.profile.weightKg,
    accCtx.ffmKg,
    accCtx.profile.sex,
    accCtx.goalMode,
    trainingDayType,
  );
  const safetyFloorKcal = Math.round(
    Math.max(
      accCtx.profile.sex === "male" ? 1500 : 1200,
      0.95 * accCtx.bmrKcal,
      (accCtx.profile.sex === "male" ? 25 : 30) * accCtx.ffmKg,
    ),
  );

  // Reply edit to bot card
  if (!isEdit && msg.reply_to_message && text) {
    const handled = await handleReplyEdit(
      msg,
      text,
      syncRepo,
      client,
      accCtx,
      macroTargets,
      safetyFloorKcal,
      clock.hour,
    );
    if (handled) return;
  }

  // Handle commands (normalized: handles /cmd@TyagaFitBot and mixed case)
  if (parsedCmd?.cmd === "help") {
    await client.sendMessage(
      chatId,
      [
        "<b>Трекер питания «Тяга»</b>",
        "• Приложение (дневник, поиск, сканер, вес, TDEE): /app",
        "• Текст: <code>200г гречки вареной, 180г курицы, ст.л. масла</code>",
        "• Голос, фото блюда, этикетки или штрихкод",
        "• Вес: <code>вес 82.4</code> · Креатин: <code>начал креатин</code>",
        "• Повтор: <code>как вчера завтрак</code>",
        "• Закрыть день: <code>на сегодня всё</code> · Неполный: <code>считал не всё</code>",
        "• Чек-ин цели: /checkin · Сводка дня: /today · Экспорт: /export",
      ].join("\n"),
      miniAppMarkup(env, "📱 Открыть Mini App"),
    );
    return;
  }

  if (parsedCmd?.cmd === "checkin") {
    const wRows = await env.DB.prepare(
      "SELECT doc_key, payload FROM bodyweight_documents WHERE owner_id = ? AND doc_key LIKE 'weight:%' AND deleted = 0 ORDER BY doc_key ASC",
    )
      .bind(userId)
      .all<{ doc_key: string; payload: string }>();
    const weighIns = wRows.results.map((r) => {
      const p = JSON.parse(r.payload) as { date: string; weightKg: number };
      return { date: p.date, weightKg: p.weightKg };
    });
    const logRows = await env.DB.prepare(
      `SELECT log_date, calories_kcal, protein_g, fat_g, carbs_g, day_type, partial_log, day_closed,
              day_status, var_rand_day, sd_corr_day, photo_kcal_share
       FROM daily_nutrition_logs
       WHERE user_id = ? AND deleted_at_ms IS NULL
       ORDER BY log_date ASC`,
    )
      .bind(userId)
      .all<{
        log_date: string;
        calories_kcal: number;
        protein_g: number | null;
        fat_g: number | null;
        carbs_g: number | null;
        day_type: DupDayType;
        partial_log: number;
        day_closed: number;
        day_status: DailyNutritionLog["dayStatus"];
        var_rand_day: number;
        sd_corr_day: number;
        photo_kcal_share: number;
      }>();
    const logs: DailyNutritionLog[] = logRows.results.map((r) => ({
      date: r.log_date,
      caloriesKcal: r.calories_kcal,
      proteinG: r.protein_g ?? undefined,
      fatG: r.fat_g ?? undefined,
      carbsG: r.carbs_g ?? undefined,
      dayType: r.day_type,
      partialLog: r.partial_log === 1,
      dayClosed: r.day_closed === 1,
      dayStatus: r.day_status,
      varRandDay: r.var_rand_day,
      sdCorrDay: r.sd_corr_day,
      photoKcalShare: r.photo_kcal_share,
    }));

    const tdee = new AdaptiveTdeeEstimator().estimateTdee(
      accCtx.profile,
      weighIns,
      logs,
      accCtx.goalMode,
      clock.dateIso,
      accCtx.creatineStartDate,
      accCtx.creatineStopDate,
    );
    const checkIn = new NutritionPhaseController().computeWeeklyCheckIn(tdee, accCtx.profile, accCtx.goalMode, {
      previousTargetKcal: accCtx.targetKcal,
    });

    const weekAgoIso = addCalendarDays(clock.dateIso, -6);
    const last7 = logs.filter((l) => l.date >= weekAgoIso && l.date <= clock.dateIso && l.caloriesKcal > 0 && !l.partialLog);
    const avgKcal7 = last7.length ? Math.round(last7.reduce((s, l) => s + l.caloriesKcal, 0) / last7.length) : null;
    const avgP7 = last7.length ? Math.round(last7.reduce((s, l) => s + (l.proteinG ?? 0), 0) / last7.length) : null;
    const avgF7 = last7.length ? Math.round(last7.reduce((s, l) => s + (l.fatG ?? 0), 0) / last7.length) : null;
    const avgC7 = last7.length ? Math.round(last7.reduce((s, l) => s + (l.carbsG ?? 0), 0) / last7.length) : null;

    const lines = [
      `<b>Недельный чек-ин (${clock.dateIso})</b>`,
      `Режим: <b>${tdee.mode === "pro" ? "PRO (Калман)" : "LITE (тренд веса)"}</b>`,
      `Тренд веса: <b>${tdee.metabolicTrendWeightKg.toFixed(1)} кг</b> (${tdee.ratePctPerWeek >= 0 ? "+" : ""}${tdee.ratePctPerWeek.toFixed(2)}%/нед)`,
      `Оценка TDEE: <b>${Math.round(tdee.adaptiveTdeeKcal)} ккал</b>${tdee.uncertaintySdKcal ? ` <i>(±${Math.round(tdee.uncertaintySdKcal)})</i>` : ""}`,
      avgKcal7 !== null
        ? `Среднее за 7 дн. (${last7.length} дн.): <b>${avgKcal7} ккал</b> · Б ${avgP7} · Ж ${avgF7} · У ${avgC7}`
        : "За последние 7 дней пока нет закрытых дневных записей.",
      `Взвешиваний: ${weighIns.length} · Текущая цель: <b>${Math.round(accCtx.targetKcal)} ккал</b>`,
    ];
    if (checkIn.dietBreakRecommended) {
      lines.push("💡 <i>Рекомендован перерыв на поддержание (diet break) — можно обсудить в приложении.</i>");
    }

    const nextKcal = checkIn.nextTargetKcal !== null ? Math.round(checkIn.nextTargetKcal) : null;
    const currentKcal = Math.round(accCtx.targetKcal);
    const hasProposal = nextKcal !== null && Math.abs(nextKcal - currentKcal) >= 20;
    if (hasProposal) {
      const diff = nextKcal - currentKcal;
      lines.push(`\nПредлагаемая базовая цель: <b>${nextKcal} ккал</b> (${diff >= 0 ? "+" : ""}${diff})`);
    } else if (tdee.mode === "lite" && checkIn.kcalDeltaHint) {
      lines.push(`\nОриентир по тренду: ${checkIn.kcalDeltaHint >= 0 ? "+" : ""}${checkIn.kcalDeltaHint} ккал/сут.`);
    }

    const markupRows: TelegramInlineButton[][] = [];
    if (hasProposal) {
      markupRows.push([
        { text: `✅ Принять ${nextKcal} ккал`, callback_data: `chk:accept:${nextKcal}` },
        { text: `Оставить ${currentKcal} ккал`, callback_data: "chk:keep" },
      ]);
    }
    if (env.TG_MINI_APP_URL?.trim()) {
      markupRows.push([{ text: "📱 Открыть Mini App", web_app: { url: env.TG_MINI_APP_URL.trim() } }]);
    }

    await client.sendMessage(
      chatId,
      lines.join("\n"),
      markupRows.length > 0 ? { inline_keyboard: markupRows } : undefined,
    );
    return;
  }

  if (parsedCmd?.cmd === "today") {
    const entries = await syncRepo.listDayEntries(resolvedDate.logDate);
    const agg = await syncRepo.recomputeDay(resolvedDate.logDate, { trainingDayType });
    const bar = renderProgressBar(agg.totals.kcal, macroTargets.targetKcal);
    await client.sendMessage(
      chatId,
      [
        `<b>Сегодня (${resolvedDate.logDate} · ${DAY_TYPE_LABEL[trainingDayType]})</b>`,
        `<code>${bar}</code> ${Math.round(agg.totals.kcal)} / ${Math.round(macroTargets.targetKcal)} ккал`,
        `Б ${Math.round(agg.totals.proteinG)}/${macroTargets.proteinG} г · Ж ${Math.round(agg.totals.fatG)}/${macroTargets.fatG} г · У ${Math.round(agg.totals.carbsG)}/${macroTargets.carbsG} г`,
        entries.length ? `\nЗаписей: ${entries.length} · Точность дня ±${Math.round(agg.sigmaKcalDay)} ккал` : "\nПока пусто — пришли первый приём пищи.",
      ].join("\n"),
      {
        inline_keyboard: [
          [
            { text: "🌙 Закрыть день", callback_data: `cd:${resolvedDate.logDate}:close` },
            { text: "⚠️ Неполный", callback_data: `cd:${resolvedDate.logDate}:inc` },
          ],
          ...(env.TG_MINI_APP_URL
            ? [[{ text: "📱 Открыть Mini App", web_app: { url: env.TG_MINI_APP_URL } }]]
            : []),
        ],
      },
    );
    return;
  }

  if (parsedCmd?.cmd === "export") {
    const bundle = await links.exportUserNutritionData(userId);
    const count = Array.isArray(bundle.foodEntries) ? bundle.foodEntries.length : 0;
    await client.sendMessage(
      chatId,
      `📦 Экспорт готов: записей еды — <b>${count}</b>. Полную выгрузку в JSON/CSV можно скачать в приложении «Тяга» (Настройки → Питание → Экспорт).`,
    );
    return;
  }

  // Handle edited_message: recalculate & update same card
  if (isEdit && text) {
    const prevEntries = await syncRepo.findEntriesByTelegramMessage(chatId, msg.message_id);
    if (prevEntries.length > 0) {
      const botCardId = prevEntries[0].botCardMessageId;
      await syncRepo.softDeleteEntries(prevEntries.map((e) => e.id));
      await handleFoodTextInput(
        text,
        msg,
        env,
        update.update_id,
        linkRow,
        accCtx,
        syncRepo,
        catalog,
        ai,
        client,
        resolvedDate,
        trainingDayType,
        macroTargets,
        safetyFloorKcal,
        clock.hour,
        "telegram_text",
        botCardId,
      );
      return;
    }
  }

  // Handle Voice message (ephemeral download -> STT -> L1/L2/L4)
  if (msg.voice) {
    await client.sendChatAction(chatId, "typing");
    const placeholder = await client.sendMessage(chatId, "⏳ <i>Расшифровываю голосовое…</i>");
    const bytes = await client.getFileBytes(msg.voice.file_id);
    if (!bytes) {
      await client.sendMessage(chatId, "Не удалось загрузить голосовое (слишком большой файл или ошибка сети).");
      return;
    }
    const userHash = await anonymizeUserHash(userId);
    const stt = await ai.transcribeVoice(bytes, msg.voice.duration, userHash);
    if (!stt) {
      if (placeholder.messageId) {
        await client.editMessageText(chatId, placeholder.messageId, "Не удалось распознать речь — напиши текстом.");
      }
      return;
    }
    await handleFoodTextInput(
      stt.text,
      msg,
      env,
      update.update_id,
      linkRow,
      accCtx,
      syncRepo,
      catalog,
      ai,
      client,
      resolvedDate,
      trainingDayType,
      macroTargets,
      safetyFloorKcal,
      clock.hour,
      "telegram_voice",
      placeholder.messageId ?? null,
    );
    return;
  }

  // Handle Photo (3-stage ephemeral pipeline: triage -> VLM + FTS5 + NUT-01..14 -> VoI chips)
  if (msg.photo && msg.photo.length > 0) {
    await client.sendChatAction(chatId, "typing");
    const placeholder = await client.sendMessage(chatId, "⏳ <i>Оцениваю качество и состав фото…</i>");
    const best = msg.photo[msg.photo.length - 1];
    const bytes = await client.getFileBytes(best.file_id);
    if (!bytes) {
      await client.sendMessage(chatId, "Не удалось скачать фото — попробуй ещё раз.");
      return;
    }

    // Check if user is sending a 2nd angle / nutrition label for an active clarification session
    const photoSvc = new PhotoSessionService(env, undefined, fetchImpl);
    const openSecondFrame = await photoSvc.findAwaitingSecondFrameSession(userId);
    if (openSecondFrame) {
      const merged = await photoSvc.applySecondFrame(userId, openSecondFrame.session_id, bytes, "image/jpeg");
      if (merged.ok) {
        const cardText = formatPhotoDraftCardHtml(merged.draft, merged.questions);
        const cardMarkup = buildPhotoDraftMarkup(merged.shortId, merged.questions, merged.draft.allowSecondFrame, env);
        if (placeholder.messageId) {
          await client.editMessageText(chatId, placeholder.messageId, cardText, cardMarkup);
        } else {
          await client.sendMessage(chatId, cardText, cardMarkup);
        }
        return;
      }
    }

    const stageRes = await photoSvc.analyzePhoto({
      userId,
      imageBuffer: bytes,
      mimeType: "image/jpeg",
      logDate: resolvedDate.logDate,
      mealSlot: clock.hour < 11 ? "breakfast" : clock.hour < 16 ? "lunch" : clock.hour < 21 ? "dinner" : "snack",
      sourceSurface: "telegram_chat",
      chatId,
      chatMessageId: msg.message_id,
      tzOffsetMin: resolvedDate.tzOffsetMin,
      localTimeHhmm: resolvedDate.localTimeHhmm,
      bmrKcal: accCtx.bmrKcal,
      targetKcal: macroTargets.targetKcal,
    });

    if (stageRes.status === "reject_reshoot" || stageRes.status === "front_pack_prompt") {
      const textMsg = `📷 ${escapeTelegramHtml(stageRes.userMessageRu ?? "Попробуйте переснять кадр.")}`;
      if (placeholder.messageId) {
        await client.editMessageText(chatId, placeholder.messageId, textMsg, miniAppMarkup(env, "📱 Открыть сканер / поиск"));
      } else {
        await client.sendMessage(chatId, textMsg);
      }
      return;
    }

    if (stageRes.status === "committed" && stageRes.committedEntry) {
      const agg = await syncRepo.recomputeDay(resolvedDate.logDate, { trainingDayType });
      const html = formatMealCardHtml(
        stageRes.committedEntry.displayName,
        [stageRes.committedEntry],
        agg,
        macroTargets.targetKcal,
        macroTargets,
        null,
        true,
        resolvedDate.rolledToYesterday,
      );
      if (placeholder.messageId) {
        await client.editMessageText(chatId, placeholder.messageId, html, {
          inline_keyboard: [[{ text: "↩️ Отменить", callback_data: `u:${stageRes.committedEntry.id}` }]],
        });
      }
      return;
    }

    if (stageRes.status === "awaiting_clarification" && stageRes.draft && stageRes.shortId) {
      const cardText = formatPhotoDraftCardHtml(stageRes.draft, stageRes.questions ?? []);
      const cardMarkup = buildPhotoDraftMarkup(
        stageRes.shortId,
        stageRes.questions ?? [],
        stageRes.draft.allowSecondFrame,
        env,
      );
      if (placeholder.messageId) {
        await client.editMessageText(chatId, placeholder.messageId, cardText, cardMarkup);
      } else {
        await client.sendMessage(chatId, cardText, cardMarkup);
      }
      return;
    }

    const userHash = await anonymizeUserHash(userId);
    const parsed = await ai.analyzeFoodPhoto(bytes, "image/jpeg", msg.caption, userHash);
    if (!parsed || parsed.imageKind === "not_food") {
      if (placeholder.messageId) {
        await client.editMessageText(
          chatId,
          placeholder.messageId,
          "Не увидел еду или этикетку. Опиши текстом или сними ближе при хорошем свете.",
        );
      }
      return;
    }

    // Barcode only
    if (parsed.imageKind === "barcode_only" && parsed.barcodeEan) {
      const gs1 = validateGs1Barcode(parsed.barcodeEan);
      if (!gs1.valid) {
        if (placeholder.messageId) {
          await client.editMessageText(chatId, placeholder.messageId, "Цифры штрихкода считались с ошибкой — сними ближе или пришли этикетку БЖУ.");
        }
        return;
      }
      const lookup = await catalog.lookupBarcode(gs1.normalized, syncRepo);
      if (!lookup.match) {
        if (placeholder.messageId) {
          await client.editMessageText(chatId, placeholder.messageId, "Товара нет в базе — сфоткай таблицу КБЖУ на упаковке, я сохраню его в твой каталог.");
        }
        return;
      }
      const grams = lookup.match.defaultPackageGrams ?? 100;
      const calc = buildEntryMacrosAndUncertainty(lookup.match.macrosPer100g, grams, "verified_barcode");
      const entry: FoodEntry = {
        id: crypto.randomUUID(),
        userId,
        logDate: resolvedDate.logDate,
        mealSlot: "snack",
        localTimeHhmm: resolvedDate.localTimeHhmm,
        tzOffsetMin: resolvedDate.tzOffsetMin,
        foodRefType: lookup.match.sourceLayer === "L3_off_cache" ? "off_cache" : lookup.match.sourceLayer === "L1_user" ? "user_food" : "catalog",
        foodRefId: lookup.match.refId,
        displayName: lookup.match.canonicalName,
        grams,
        weightState: "as_packaged",
        yieldFactorApplied: 1,
        macros: calc.macros,
        sourceType: "verified_barcode",
        confidence: calc.confidence,
        sigmaKcal: calc.sigmaKcal,
        rhoIntra: calc.rhoIntra,
        inputChannel: "telegram_barcode",
        entryKind: "item",
        telegramChatId: chatId,
        telegramMessageId: msg.message_id,
        botCardMessageId: placeholder.messageId ?? null,
        clientMutationId: `tg:${update.update_id}:0`,
        revision: 1,
        updatedAtMs: nowMs,
        deletedAtMs: null,
      };
      const { dailyLogs } = await syncRepo.insertEntries([entry], trainingDayType);
      const agg = dailyLogs[0];
      const html = formatMealCardHtml(
        "Штрихкод",
        [entry],
        agg,
        macroTargets.targetKcal,
        macroTargets,
        null,
        false,
        resolvedDate.rolledToYesterday,
        lookup.match.licenseAttribution ? `<i>Источник: ${escapeTelegramHtml(lookup.match.licenseAttribution)}</i>` : undefined,
      );
      if (placeholder.messageId) {
        await client.editMessageText(chatId, placeholder.messageId, html, defaultCardKeyboard(entry.id, resolvedDate.rolledToYesterday, resolvedDate.calendarToday));
      } else {
        await client.sendMessage(chatId, html, defaultCardKeyboard(entry.id, resolvedDate.rolledToYesterday, resolvedDate.calendarToday));
      }
      return;
    }

    // Nutrition label OCR
    if (parsed.imageKind === "nutrition_label" && parsed.labelData) {
      const ld = parsed.labelData;
      const grams = ld.packageGrams ?? 100;
      const v = verifyNutritionItem({
        macrosPer100g: ld.per100g,
        portionGrams: grams,
        sourceType: "label_ocr",
        originKind: "label",
        barcodeEan: parsed.barcodeEan,
      });
      if (v.status === "REJECT") {
        if (placeholder.messageId) {
          await client.editMessageText(chatId, placeholder.messageId, `Таблица не прошла проверку: ${escapeTelegramHtml(v.violations[0]?.messageRu ?? "цифры не сходятся")}.`);
        }
        return;
      }
      const foodId = crypto.randomUUID();
      await syncRepo.upsertUserFood({
        id: foodId,
        userId,
        name: ld.nameRu,
        normalizedName: ld.nameRu.toLowerCase(),
        brand: ld.brand ?? null,
        barcodeEan: parsed.barcodeEan ?? null,
        defaultState: "as_packaged",
        defaultPackageG: ld.packageGrams ?? null,
        kcal100: v.normalizedMacrosPer100g.kcal,
        protein100: v.normalizedMacrosPer100g.proteinG,
        fat100: v.normalizedMacrosPer100g.fatG,
        carbs100: v.normalizedMacrosPer100g.carbsG,
        fiber100: v.normalizedMacrosPer100g.fiberG,
        polyols100: v.normalizedMacrosPer100g.polyolsG,
        sourceType: "label_ocr",
        useCount: 1,
        lastUsedAtMs: nowMs,
        revision: 1,
        updatedAtMs: nowMs,
        deletedAtMs: null,
      });
      const gs1 = parsed.barcodeEan ? validateGs1Barcode(parsed.barcodeEan) : null;
      if (gs1?.valid && !gs1.isLocalWeightCode) {
        await catalog.submitConsensusVote(`ean:${gs1.normalized}`, userHash, {
          nameRu: ld.nameRu,
          brand: ld.brand ?? null,
          barcodeEan: gs1.normalized,
          packageGrams: ld.packageGrams ?? null,
          kcal100: v.normalizedMacrosPer100g.kcal,
          protein100: v.normalizedMacrosPer100g.proteinG,
          fat100: v.normalizedMacrosPer100g.fatG,
          carbs100: v.normalizedMacrosPer100g.carbsG,
          fiber100: v.normalizedMacrosPer100g.fiberG,
        });
      }
      const calc = buildEntryMacrosAndUncertainty(v.normalizedMacrosPer100g, grams, "label_ocr", v.adjustedCv, v.adjustedConfidence);
      const entry: FoodEntry = {
        id: crypto.randomUUID(),
        userId,
        logDate: resolvedDate.logDate,
        mealSlot: "snack",
        localTimeHhmm: resolvedDate.localTimeHhmm,
        tzOffsetMin: resolvedDate.tzOffsetMin,
        foodRefType: "user_food",
        foodRefId: foodId,
        displayName: ld.nameRu,
        grams,
        weightState: "as_packaged",
        yieldFactorApplied: 1,
        macros: calc.macros,
        sourceType: "label_ocr",
        confidence: calc.confidence,
        sigmaKcal: calc.sigmaKcal,
        rhoIntra: calc.rhoIntra,
        inputChannel: "telegram_photo",
        entryKind: "item",
        telegramChatId: chatId,
        telegramMessageId: msg.message_id,
        botCardMessageId: placeholder.messageId ?? null,
        clientMutationId: `tg:${update.update_id}:0`,
        revision: 1,
        updatedAtMs: nowMs,
        deletedAtMs: null,
      };
      const { dailyLogs } = await syncRepo.insertEntries([entry], trainingDayType);
      const html = formatMealCardHtml(
        "Этикетка (сохранено в личную базу)",
        [entry],
        dailyLogs[0],
        macroTargets.targetKcal,
        macroTargets,
        null,
        false,
        resolvedDate.rolledToYesterday,
      );
      if (placeholder.messageId) {
        await client.editMessageText(chatId, placeholder.messageId, html, defaultCardKeyboard(entry.id, resolvedDate.rolledToYesterday, resolvedDate.calendarToday));
      }
      return;
    }

    // Plate photo (or mixed food+pack)
    const entries: FoodEntry[] = [];
    for (let i = 0; i < parsed.items.length; i++) {
      const it = parsed.items[i];
      const matches = await catalog.searchLocal(it.name, syncRepo, 1);
      const baseMacros = matches[0]?.macrosPer100g ?? it.fallbackPer100g;
      if (!baseMacros) continue;
      const sourceType: NutritionSourceType = matches[0] ? "photo_plate" : "llm_fallback_est";
      const v = verifyNutritionItem({
        macrosPer100g: baseMacros,
        portionGrams: it.grams,
        sourceType,
        originKind: "llm",
        category: it.category ?? matches[0]?.category,
        photoNeedsHiddenFatAudit: parsed.needsHiddenFatAudit,
        hasHiddenFatsLogged: parsed.hiddenFatsLogged,
      });
      if (v.status === "REJECT") continue;
      const calc = buildEntryMacrosAndUncertainty(v.normalizedMacrosPer100g, it.grams, sourceType, v.adjustedCv, v.adjustedConfidence);
      entries.push({
        id: crypto.randomUUID(),
        userId,
        logDate: resolvedDate.logDate,
        mealSlot: "dinner",
        localTimeHhmm: resolvedDate.localTimeHhmm,
        tzOffsetMin: resolvedDate.tzOffsetMin,
        foodRefType: matches[0] ? (matches[0].sourceLayer === "L1_user" ? "user_food" : matches[0].sourceLayer === "L1_recipe" ? "user_recipe" : "catalog") : "ad_hoc",
        foodRefId: matches[0]?.refId ?? null,
        displayName: it.isHiddenFat ? `${it.name} (оценка)` : (matches[0]?.canonicalName ?? it.name),
        grams: it.grams,
        weightState: it.state,
        yieldFactorApplied: matches[0]?.yieldFactorDefault ?? 1,
        macros: calc.macros,
        sourceType,
        confidence: calc.confidence,
        sigmaKcal: calc.sigmaKcal,
        rhoIntra: calc.rhoIntra,
        inputChannel: "telegram_photo",
        entryKind: "item",
        telegramChatId: chatId,
        telegramMessageId: msg.message_id,
        botCardMessageId: placeholder.messageId ?? null,
        clientMutationId: `tg:${update.update_id}:${i}`,
        revision: 1,
        updatedAtMs: nowMs,
        deletedAtMs: null,
      });
    }
    if (entries.length === 0) {
      if (placeholder.messageId) {
        await client.editMessageText(chatId, placeholder.messageId, "Не удалось надёжно распознать порции — опиши блюдо текстом.");
      }
      return;
    }
    const { dailyLogs } = await syncRepo.insertEntries(entries, trainingDayType);
    const agg = dailyLogs[0];
    const hint = buildCalmCoachingHint(agg, macroTargets.targetKcal, macroTargets.proteinG, macroTargets.carbsG, clock.hour, safetyFloorKcal);
    const html = formatMealCardHtml(
      "Оценка по фото",
      entries,
      agg,
      macroTargets.targetKcal,
      macroTargets,
      hint,
      true,
      resolvedDate.rolledToYesterday,
    );
    const markup: TelegramReplyMarkup = {
      inline_keyboard: [
        [
          { text: "✅ Ок", callback_data: `ok:${entries[0].id}` },
          { text: "⚖️ Вес", callback_data: `w:${entries[0].id}` },
          { text: "🗑 Отмена", callback_data: `u:${entries[0].id}` },
        ],
      ],
    };
    if (placeholder.messageId) {
      await client.editMessageText(chatId, placeholder.messageId, html, markup);
    } else {
      await client.sendMessage(chatId, html, markup);
    }
    return;
  }

  if (!text) return;

  // Deterministic intent routing (bodyweight, creatine, close day, repeat, recipe, food text)
  const intent = parseBotMessage(text, resolvedDate.logDate);

  if (intent.kind === "log_body_weight") {
    const docKey = `weight:${intent.logDate ?? resolvedDate.logDate}`;
    const docVal = {
      id: crypto.randomUUID(),
      date: intent.logDate ?? resolvedDate.logDate,
      weightKg: intent.weightKg,
      createdAt: nowMs,
      note: intent.note ?? "",
    };
    await env.DB.prepare(
      `INSERT INTO bodyweight_documents (owner_id, doc_key, payload, revision, mutation_id, updated_at, deleted)
       VALUES (?, ?, ?, 1, ?, ?, 0)
       ON CONFLICT(owner_id, doc_key) DO UPDATE SET
         payload = excluded.payload,
         revision = bodyweight_documents.revision + 1,
         mutation_id = excluded.mutation_id,
         updated_at = excluded.updated_at,
         deleted = 0`,
    )
      .bind(userId, docKey, JSON.stringify(docVal), crypto.randomUUID(), new Date(nowMs).toISOString())
      .run();

    // Compute Huber-EWMA trend response
    const wRows = await env.DB.prepare(
      "SELECT doc_key, payload FROM bodyweight_documents WHERE owner_id = ? AND doc_key LIKE 'weight:%' AND deleted = 0 ORDER BY doc_key ASC",
    )
      .bind(userId)
      .all<{ doc_key: string; payload: string }>();
    const weighIns = wRows.results.map((r) => {
      const p = JSON.parse(r.payload) as { date: string; weightKg: number };
      return { date: p.date, weightKg: p.weightKg };
    });
    const est = new AdaptiveTdeeEstimator();
    const series = est.computeTrendWeight(
      weighIns,
      accCtx.creatineStartDate,
      0.15,
      0.008,
      0.6,
      7,
      accCtx.creatineStopDate,
    );
    const latest = series[series.length - 1];
    const weekAgo = series.length >= 7 ? series[series.length - 7] : series[0];
    const deltaWk = latest && weekAgo ? Math.round((latest.metabolicTrendKg - weekAgo.metabolicTrendKg) * 100) / 100 : 0;
    const outlierNote = latest?.isOutlier ? " Отклонение к тренду обрезано фильтром как водный шум." : "";
    await client.sendMessage(
      chatId,
      `⚖️ <b>${intent.weightKg} кг</b> записано · Тренд: <b>${latest ? latest.metabolicTrendKg.toFixed(1) : intent.weightKg.toFixed(1)} кг</b> (${deltaWk >= 0 ? "+" : ""}${deltaWk.toFixed(2)} кг/нед).${outlierNote}`,
    );
    return;
  }

  if (intent.kind === "creatine_event") {
    const col = intent.action === "start" ? "creatine_start_date" : "creatine_stop_date";
    await env.DB.prepare(`UPDATE nutrition_profiles SET ${col} = ?, updated_at = ? WHERE user_id = ?`)
      .bind(intent.effectiveDate, nowMs, userId)
      .run();
    await client.sendMessage(
      chatId,
      intent.action === "start"
        ? `💧 Отметил старт креатина (${intent.effectiveDate}). Водная маска веса (до 2,2% на 1–28 день) включена.`
        : `💧 Отметил отмену креатина (${intent.effectiveDate}). Водный сдвиг будет плавно вымываться.`,
    );
    return;
  }

  if (intent.kind === "close_day") {
    const current = await syncRepo.getDailyAggregate(intent.logDate);
    const status = evaluateDayCompletionStatus({
      currentStatus: current?.dayStatus ?? "open",
      kcal: current?.totals.kcal ?? 0,
      entriesCount: current?.entriesCount ?? 0,
      entryMode: current?.entryMode ?? "entries",
      bmrKcal: accCtx.bmrKcal,
      targetKcal: macroTargets.targetKcal,
      isNightCutoff: false,
      explicitAction: intent.markIncomplete ? "incomplete" : "close",
    });
    await syncRepo.recomputeDay(intent.logDate, { explicitDayStatus: status, trainingDayType });
    await client.sendMessage(
      chatId,
      status === "closed_explicit"
        ? `🌙 День ${intent.logDate} закрыт (${Math.round(current?.totals.kcal ?? 0)} ккал) — учтён в фильтре TDEE.`
        : `⚠️ День ${intent.logDate} помечен как неполный — исключён из оценки TDEE, чтобы не искажать расчёт.`,
    );
    return;
  }

  if (intent.kind === "repeat_meal") {
    const yEntries = await syncRepo.listDayEntries(intent.sourceDate);
    const filtered = intent.mealSlot
      ? yEntries.filter((e) => e.mealSlot === intent.mealSlot)
      : yEntries;
    if (filtered.length === 0) {
      await client.sendMessage(chatId, `За ${intent.sourceDate} не нашёл записей для повтора.`);
      return;
    }
    const clones: FoodEntry[] = filtered.map((e, i) => ({
      ...e,
      id: crypto.randomUUID(),
      logDate: resolvedDate.logDate,
      localTimeHhmm: resolvedDate.localTimeHhmm,
      tzOffsetMin: resolvedDate.tzOffsetMin,
      telegramChatId: chatId,
      telegramMessageId: msg.message_id,
      botCardMessageId: null,
      clientMutationId: `tg:${update.update_id}:rep:${i}`,
      revision: 1,
      updatedAtMs: nowMs,
      deletedAtMs: null,
    }));
    const { dailyLogs } = await syncRepo.insertEntries(clones, trainingDayType);
    const sent = await client.sendMessage(
      chatId,
      formatMealCardHtml("Повтор вчерашнего", clones, dailyLogs[0], macroTargets.targetKcal, macroTargets, null, false, false),
      defaultCardKeyboard(clones[0].id, false, resolvedDate.calendarToday),
    );
    if (sent.messageId) await syncRepo.attachBotCardMessageId(clones.map((c) => c.id), sent.messageId);
    return;
  }

  // Natural recipe creation: "рецепт борщ: 500г говядины, 400г картошки"
  if (/^рецепт\s+/iu.test(text) && text.includes(":")) {
    const [head, rest] = text.split(":", 2);
    const recipeName = head.replace(/^рецепт\s+/iu, "").trim().slice(0, 80);
    const segs = splitFoodSegments(rest, resolvedDate.logDate, clock.hour);
    const ings: Array<{ name: string; grams: number; macrosPer100g: FoodEntry["macros"] }> = [];
    for (const s of segs) {
      const m = await catalog.searchLocal(s.query, syncRepo, 1);
      if (m[0] && s.grams) {
        ings.push({ name: m[0].canonicalName, grams: s.grams, macrosPer100g: m[0].macrosPer100g });
      }
    }
    if (ings.length > 0 && recipeName) {
      const computed = computeRecipeMacros(ings, null, null);
      await syncRepo.upsertUserRecipe({
        id: crypto.randomUUID(),
        userId,
        name: recipeName,
        normalizedName: recipeName.toLowerCase(),
        totalRawGrams: computed.totalRawGrams,
        cookedWeightGrams: null,
        servingsCount: null,
        kcalTotal: computed.totalMacros.kcal,
        proteinTotal: computed.totalMacros.proteinG,
        fatTotal: computed.totalMacros.fatG,
        carbsTotal: computed.totalMacros.carbsG,
        fiberTotal: computed.totalMacros.fiberG,
        ingredientsJson: JSON.stringify(ings),
        revision: 1,
        updatedAtMs: nowMs,
        deletedAtMs: null,
      });
      await client.sendMessage(
        chatId,
        `🍲 Рецепт <b>«${escapeTelegramHtml(recipeName)}»</b> сохранён (${Math.round(computed.totalMacros.kcal)} ккал всего · ${computed.totalRawGrams} г сырого).\nПотом просто пиши <code>${escapeTelegramHtml(recipeName)} 300г</code>.`,
      );
      return;
    }
  }

  await handleFoodTextInput(
    text,
    msg,
    env,
    update.update_id,
    linkRow,
    accCtx,
    syncRepo,
    catalog,
    ai,
    client,
    resolvedDate,
    trainingDayType,
    macroTargets,
    safetyFloorKcal,
    clock.hour,
    "telegram_text",
    null,
  );
}

async function handleFoodTextInput(
  rawText: string,
  msg: TelegramMessage,
  env: Env,
  updateId: number,
  linkRow: TelegramLinkRow,
  accCtx: AccountContext,
  syncRepo: NutritionSyncV2Repository,
  catalog: FoodCatalogService,
  ai: FoodAiPipeline,
  client: TelegramClient,
  resolvedDate: ReturnType<typeof resolveLocalLogDate>,
  trainingDayType: DupDayType,
  macroTargets: { targetKcal: number; proteinG: number; fatG: number; carbsG: number },
  safetyFloorKcal: number,
  localHour: number,
  channel: InputChannel,
  existingBotCardId: number | null,
): Promise<void> {
  const userId = linkRow.user_id;
  const chatId = msg.chat.id;
  const nowMs = Date.now();
  const segments = splitFoodSegments(rawText, resolvedDate.logDate, localHour);

  const entries: FoodEntry[] = [];
  const unresolved: string[] = [];
  let needsGrayZoneClarification = false;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const matches = await catalog.searchLocal(seg.query, syncRepo, 2);
    const best = matches[0];
    if (!best || best.matchScore < 0.5 || seg.grams === null) {
      unresolved.push(seg.rawSegment);
      continue;
    }
    const stateRes = resolveCookingState(seg.rawSegment, best.category, seg.grams, {
      defaultGrainMode: linkRow.default_grain_mode,
      defaultMeatMode: linkRow.default_meat_mode,
    });
    if (stateRes.needsClarification) needsGrayZoneClarification = true;

    const sourceType: NutritionSourceType =
      best.sourceLayer === "L1_recipe"
        ? "homemade_recipe"
        : seg.unitLabel === "г" || seg.unitLabel === "мл"
          ? "weighed_db"
          : "text_portion_est";

    const v = verifyNutritionItem({
      macrosPer100g: best.macrosPer100g,
      portionGrams: seg.grams,
      sourceType,
      originKind: "catalog",
      category: best.category,
      weightState: stateRes.state,
    });
    if (v.status === "REJECT") continue;
    const calc = buildEntryMacrosAndUncertainty(
      v.normalizedMacrosPer100g,
      seg.grams,
      sourceType,
      v.adjustedCv,
      v.adjustedConfidence,
    );
    entries.push({
      id: crypto.randomUUID(),
      userId,
      logDate: seg.dateIso,
      mealSlot: seg.mealSlot,
      localTimeHhmm: resolvedDate.localTimeHhmm,
      tzOffsetMin: resolvedDate.tzOffsetMin,
      foodRefType:
        best.sourceLayer === "L1_user"
          ? "user_food"
          : best.sourceLayer === "L1_recipe"
            ? "user_recipe"
            : best.sourceLayer === "L3_off_cache"
              ? "off_cache"
              : "catalog",
      foodRefId: best.refId,
      displayName: best.canonicalName,
      grams: seg.grams,
      weightState: stateRes.state,
      yieldFactorApplied: best.yieldFactorDefault,
      macros: calc.macros,
      sourceType,
      confidence: calc.confidence,
      sigmaKcal: calc.sigmaKcal,
      rhoIntra: calc.rhoIntra,
      inputChannel: channel,
      entryKind: "item",
      telegramChatId: chatId,
      telegramMessageId: msg.message_id,
      botCardMessageId: existingBotCardId,
      clientMutationId: `tg:${updateId}:${i}`,
      revision: 1,
      updatedAtMs: nowMs,
      deletedAtMs: null,
    });
  }

  // Liquid AI Decisions (d1.3) zero-output-token pre-classifier for unresolved messages
  const userHash = unresolved.length > 0 ? await anonymizeUserHash(userId) : "";
  const classified =
    entries.length === 0 && unresolved.length > 0 && env.LIQUID_API_KEY
      ? await ai.classifyTextMessage(rawText, userHash)
      : null;

  if (classified) {
    if (classified.intent === "not_food_chitchat" && classified.intentConfidence >= 0.78) {
      await client.sendMessage(
        chatId,
        "Напиши, что съел (например: <code>200г гречки вареной, 150г курицы</code>), скинь фото/голос или вес тела (<code>вес 82.4</code>).",
      );
      return;
    }
    if (
      (classified.intent === "close_day" || classified.intent === "incomplete_day") &&
      classified.intentConfidence >= 0.80
    ) {
      const current = await syncRepo.getDailyAggregate(resolvedDate.logDate);
      const status = evaluateDayCompletionStatus({
        currentStatus: current?.dayStatus ?? "open",
        kcal: current?.totals.kcal ?? 0,
        entriesCount: current?.entriesCount ?? 0,
        entryMode: current?.entryMode ?? "entries",
        bmrKcal: accCtx.bmrKcal,
        targetKcal: macroTargets.targetKcal,
        isNightCutoff: false,
        explicitAction: classified.intent === "incomplete_day" ? "incomplete" : "close",
      });
      await syncRepo.recomputeDay(resolvedDate.logDate, { explicitDayStatus: status, trainingDayType });
      await client.sendMessage(
        chatId,
        status === "closed_explicit"
          ? `🌙 День ${resolvedDate.logDate} закрыт (${Math.round(current?.totals.kcal ?? 0)} ккал) — учтён в фильтре TDEE.`
          : `⚠️ День ${resolvedDate.logDate} помечен как неполный — исключён из оценки TDEE, чтобы не искажать расчёт.`,
      );
      return;
    }
    if (
      (classified.intent === "creatine_start" || classified.intent === "creatine_stop") &&
      classified.intentConfidence >= 0.85
    ) {
      const isStart = classified.intent === "creatine_start";
      const col = isStart ? "creatine_start_date" : "creatine_stop_date";
      await env.DB.prepare(
        `INSERT INTO nutrition_profiles (
          user_id, sex, age_years, height_cm, baseline_weight_kg, ffm_formula,
          neat_level, weekly_training_sessions, training_level, long_levers,
          goal_mode, phase_started_date, carb_cycling_enabled, last_energy_status,
          ${col}, created_at, updated_at
        ) VALUES (?, 'male', 28, 178, 80, 'janmahasatian', 'moderate', 4, 'intermediate', 0,
                  'maintenance', ?, 1, 'unknown', ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET ${col} = excluded.${col}, updated_at = excluded.updated_at`,
      )
        .bind(userId, resolvedDate.logDate, resolvedDate.logDate, nowMs, nowMs)
        .run();
      await client.sendMessage(
        chatId,
        isStart
          ? `💧 Отметил старт креатина (${resolvedDate.logDate}). Водная маска веса (до 2,2% на 1–28 день) включена.`
          : `💧 Отметил отмену креатина (${resolvedDate.logDate}). Водный сдвиг будет плавно вымываться.`,
      );
      return;
    }
  }

  // L4 AI decomposition fallback only for unresolved segments (multi-provider chain)
  if (unresolved.length > 0 && hasTextAiProvider(env)) {
    const aiMealSlot: MealSlot =
      classified && classified.mealSlot !== "other" && classified.mealSlotConfidence >= 0.70
        ? classified.mealSlot
        : (segments[0]?.mealSlot ?? "other");
    const aiRes = await ai.decomposeFoodText(unresolved.join(", "), userHash, {
      mealSlot: aiMealSlot,
      likelyHiddenFats: Boolean(classified && classified.hiddenFatProb >= 0.65),
    });
    if (aiRes) {
      for (let j = 0; j < aiRes.items.length; j++) {
        const it = aiRes.items[j];
        const l2 = await catalog.searchLocal(it.name, syncRepo, 1);
        const macrosBase = l2[0]?.macrosPer100g ?? it.fallbackPer100g;
        if (!macrosBase) continue;
        const sourceType: NutritionSourceType = l2[0] ? "text_portion_est" : "llm_fallback_est";
        const v = verifyNutritionItem({
          macrosPer100g: macrosBase,
          portionGrams: it.grams,
          sourceType,
          originKind: "llm",
          category: it.category ?? l2[0]?.category,
        });
        if (v.status === "REJECT") continue;
        const calc = buildEntryMacrosAndUncertainty(v.normalizedMacrosPer100g, it.grams, sourceType, v.adjustedCv, v.adjustedConfidence);
        entries.push({
          id: crypto.randomUUID(),
          userId,
          logDate: resolvedDate.logDate,
          mealSlot: aiMealSlot,
          localTimeHhmm: resolvedDate.localTimeHhmm,
          tzOffsetMin: resolvedDate.tzOffsetMin,
          foodRefType: l2[0] ? "catalog" : "ad_hoc",
          foodRefId: l2[0]?.refId ?? null,
          displayName: l2[0]?.canonicalName ?? it.name,
          grams: it.grams,
          weightState: it.state,
          yieldFactorApplied: l2[0]?.yieldFactorDefault ?? 1,
          macros: calc.macros,
          sourceType,
          confidence: calc.confidence,
          sigmaKcal: calc.sigmaKcal,
          rhoIntra: calc.rhoIntra,
          inputChannel: channel,
          entryKind: "item",
          telegramChatId: chatId,
          telegramMessageId: msg.message_id,
          botCardMessageId: existingBotCardId,
          clientMutationId: `tg:${updateId}:ai:${j}`,
          revision: 1,
          updatedAtMs: nowMs,
          deletedAtMs: null,
        });
      }
    }
  }

  if (entries.length === 0) {
    await client.sendMessage(
      chatId,
      "Не нашёл точную граммовку или продукт. Напиши чуть конкретнее, например: <code>200г гречки вареной</code> или <code>пачка творога 5%</code>.",
    );
    return;
  }

  const { dailyLogs } = await syncRepo.insertEntries(entries, trainingDayType);
  const agg = dailyLogs[0];
  const hint = buildCalmCoachingHint(agg, macroTargets.targetKcal, macroTargets.proteinG, macroTargets.carbsG, localHour, safetyFloorKcal);
  const title = SLOT_LABEL[entries[0].mealSlot] ?? "Приём пищи";
  const html = formatMealCardHtml(
    title,
    entries,
    agg,
    macroTargets.targetKcal,
    macroTargets,
    hint,
    false,
    resolvedDate.rolledToYesterday,
    needsGrayZoneClarification ? "<i>Уточни состояние крупы кнопкой ниже:</i>" : undefined,
  );
  const markup: TelegramReplyMarkup = needsGrayZoneClarification
    ? {
        inline_keyboard: [
          [
            { text: "Сухая", callback_data: `gm:${entries[0].id}:raw_dry` },
            { text: "Варёная", callback_data: `gm:${entries[0].id}:cooked_boiled` },
            { text: "🗑 Отмена", callback_data: `u:${entries[0].id}` },
          ],
        ],
      }
    : defaultCardKeyboard(entries[0].id, resolvedDate.rolledToYesterday, resolvedDate.calendarToday);

  if (existingBotCardId) {
    await client.editMessageText(chatId, existingBotCardId, html, markup);
  } else {
    const sent = await client.sendMessage(chatId, html, markup);
    if (sent.messageId) {
      await syncRepo.attachBotCardMessageId(entries.map((e) => e.id), sent.messageId);
    }
  }
}

async function handleReplyEdit(
  msg: TelegramMessage,
  text: string,
  syncRepo: NutritionSyncV2Repository,
  client: TelegramClient,
  accCtx: AccountContext,
  macroTargets: { targetKcal: number; proteinG: number; fatG: number; carbsG: number },
  safetyFloorKcal: number,
  localHour: number,
): Promise<boolean> {
  const repliedId = msg.reply_to_message?.message_id;
  if (!repliedId) return false;
  const targets = await syncRepo.findEntriesByBotCard(msg.chat.id, repliedId);
  if (targets.length === 0) return false;

  const action = parseReplyEditInstruction(text);
  if (action.kind === "delete") {
    await syncRepo.softDeleteEntries(targets.map((e) => e.id));
    await client.editMessageText(msg.chat.id, repliedId, "🗑 <i>Запись удалена.</i>");
    return true;
  }
  if (action.kind === "remove_sauce") {
    const sauce = targets.filter((e) => /(соус|масл|майонез)/iu.test(e.displayName));
    if (sauce.length > 0) {
      const logs = await syncRepo.softDeleteEntries(sauce.map((e) => e.id));
      const remaining = await syncRepo.findEntriesByBotCard(msg.chat.id, repliedId);
      if (remaining.length > 0 && logs[0]) {
        const hint = buildCalmCoachingHint(logs[0], macroTargets.targetKcal, macroTargets.proteinG, macroTargets.carbsG, localHour, safetyFloorKcal);
        await client.editMessageText(
          msg.chat.id,
          repliedId,
          formatMealCardHtml("Обновлено (без соуса)", remaining, logs[0], macroTargets.targetKcal, macroTargets, hint, false, false),
          defaultCardKeyboard(remaining[0].id, false, logs[0].logDate),
        );
      }
      return true;
    }
  }
  if (action.kind === "set_weight" && targets.length === 1) {
    const res = await syncRepo.scaleEntryGrams(targets[0].id, action.grams);
    if (res.entry && res.dailyLog) {
      await client.editMessageText(
        msg.chat.id,
        repliedId,
        formatMealCardHtml("Вес обновлён", [res.entry], res.dailyLog, macroTargets.targetKcal, macroTargets, null, false, false),
        defaultCardKeyboard(res.entry.id, false, res.dailyLog.logDate),
      );
      return true;
    }
  }
  if (action.kind === "replace_weight") {
    const hit = targets.find((e) => Math.abs(e.grams - action.fromGrams) <= 10) ?? targets[0];
    const res = await syncRepo.scaleEntryGrams(hit.id, action.toGrams);
    if (res.dailyLog) {
      const updated = await syncRepo.findEntriesByBotCard(msg.chat.id, repliedId);
      await client.editMessageText(
        msg.chat.id,
        repliedId,
        formatMealCardHtml("Вес обновлён", updated, res.dailyLog, macroTargets.targetKcal, macroTargets, null, false, false),
        defaultCardKeyboard(updated[0].id, false, res.dailyLog.logDate),
      );
      return true;
    }
  }
  if (action.kind === "toggle_raw_cooked" && targets[0]) {
    const res = await syncRepo.toggleEntryRawCooked(targets[0].id);
    if (res.entry && res.dailyLog) {
      await client.editMessageText(
        msg.chat.id,
        repliedId,
        formatMealCardHtml("Состояние пересчитано", [res.entry], res.dailyLog, macroTargets.targetKcal, macroTargets, null, false, false),
        defaultCardKeyboard(res.entry.id, false, res.dailyLog.logDate),
      );
      return true;
    }
  }
  void accCtx;
  return false;
}

async function handleCallback(
  update: TelegramUpdate,
  env: Env,
  links: TelegramLinkService,
  client: TelegramClient,
): Promise<void> {
  const cb = update.callback_query!;
  const data = cb.data ?? "";
  const chatId = cb.message?.chat.id ?? cb.from.id;
  const msgId = cb.message?.message_id;

  // RFC 8628 Auth / Link confirmation callback (works even before shadow link exists)
  if (data.startsWith("ac:")) {
    const parts = data.split(":");
    const tokenId = parts[1];
    const approved = parts[2] === "1";
    const tgAuth = new TelegramAuthService(env);
    const res = await tgAuth.resolveBotConfirmation(tokenId, cb.from.id, chatId, cb.from.username, approved);
    if (!res.ok) {
      if (msgId) await client.editMessageText(chatId, msgId, "⚠️ Запрос истёк или уже обработан.");
      await client.answerCallbackQuery(cb.id, "Истекло");
      return;
    }
    if (res.action === "rejected") {
      if (msgId) await client.editMessageText(chatId, msgId, "🛡 Запрос отклонён. Доступ не предоставлен.");
      await client.answerCallbackQuery(cb.id, "Отклонено");
      return;
    }
    if (res.action === "login_confirmed") {
      if (msgId) await client.editMessageText(chatId, msgId, "✅ Вход подтверждён! Вернись в браузер — сайт «Тяги» откроется автоматически.");
      await client.answerCallbackQuery(cb.id, "Подтверждено");
      return;
    }
    if (res.action === "needs_merge") {
      if (msgId) {
        await client.editMessageText(
          chatId,
          msgId,
          "🔀 В обоих аккаунтах уже есть записи. Открой настройки «Тяги» на сайте, чтобы просмотреть сводку и подтвердить слияние без потерь.",
          miniAppMarkup(env, "📱 Открыть Mini App"),
        );
      }
      await client.answerCallbackQuery(cb.id, "Нужно слияние");
      return;
    }
    if (msgId) {
      await client.editMessageText(
        chatId,
        msgId,
        "✅ <b>Telegram подключён к «Тяге».</b> Записи сразу видны на сайте и в боте.",
        miniAppMarkup(env),
      );
    }
    await client.answerCallbackQuery(cb.id, "Подключено!");
    return;
  }

  const linkRow = await links.getActiveLinkByTelegramId(cb.from.id);
  if (!linkRow) {
    await client.answerCallbackQuery(cb.id, "Сначала запусти /start");
    return;
  }
  const syncRepo = new NutritionSyncV2Repository(env.DB, linkRow.user_id);

  // Interactive 3-stage photo clarification callbacks (callback_data <= 24B, always <= 64B!)
  if (data.startsWith("p:")) {
    const [, shortId, qId, optId] = data.split(":");
    const photoSvc = new PhotoSessionService(env);
    const res = await photoSvc.applyChip(linkRow.user_id, shortId, qId, optId);
    if (!res.ok) {
      await client.answerCallbackQuery(cb.id, res.error);
      return;
    }
    if (msgId) {
      await client.editMessageText(
        chatId,
        msgId,
        formatPhotoDraftCardHtml(res.draft, res.questions),
        buildPhotoDraftMarkup(res.shortId, res.questions, res.draft.allowSecondFrame, env),
      );
    }
    await client.answerCallbackQuery(cb.id, `±${Math.round(res.draft.sigmaKcal)} ккал`);
    return;
  }
  if (data.startsWith("pc:")) {
    const shortId = data.slice(3);
    const photoSvc = new PhotoSessionService(env);
    const res = await photoSvc.commitSession(linkRow.user_id, shortId);
    if (!res.ok) {
      await client.answerCallbackQuery(cb.id, res.error);
      return;
    }
    if (msgId) {
      await client.editMessageText(
        chatId,
        msgId,
        `✅ <b>${escapeTelegramHtml(res.entry.displayName)}</b> записано · ~${Math.round(res.entry.macros.kcal)} ккал (±${Math.round(res.entry.sigmaKcal)} ккал)`,
        { inline_keyboard: [[{ text: "↩️ Отменить", callback_data: `u:${res.entry.id}` }]] },
      );
    }
    await client.answerCallbackQuery(cb.id, "Записано!");
    return;
  }
  if (data.startsWith("p2:")) {
    const shortId = data.slice(3);
    const photoSvc = new PhotoSessionService(env);
    await photoSvc.markAwaitingSecondFrame(linkRow.user_id, shortId);
    await client.sendMessage(chatId, "📷 Пришли 2-е фото (сбоку, этикетку БЖУ или весы) — объединю с текущим блюдом без дубликата.");
    await client.answerCallbackQuery(cb.id, "Жду 2-е фото");
    return;
  }

  if (data.startsWith("u:")) {
    const entryId = data.slice(2);
    const targets = msgId ? await syncRepo.findEntriesByBotCard(chatId, msgId) : [];
    const ids = targets.length > 0 ? targets.map((e) => e.id) : [entryId];
    await syncRepo.softDeleteEntries(ids);
    if (msgId) await client.editMessageText(chatId, msgId, "🗑 <i>Запись отменена.</i>");
    await client.answerCallbackQuery(cb.id, "Отменено");
    return;
  }
  if (data.startsWith("ok:")) {
    await client.answerCallbackQuery(cb.id, "Сохранено");
    return;
  }
  if (data.startsWith("t:")) {
    const entryId = data.slice(2);
    const res = await syncRepo.toggleEntryRawCooked(entryId);
    if (res.entry && res.dailyLog && msgId) {
      const ctx = await loadAccountContext(env.DB, linkRow.user_id);
      const targets = new MacroPeriodizer().allocateDailyMacros(
        ctx.targetKcal,
        ctx.profile.weightKg,
        ctx.ffmKg,
        ctx.profile.sex,
        ctx.goalMode,
        res.dailyLog.trainingDayType,
      );
      await client.editMessageText(
        chatId,
        msgId,
        formatMealCardHtml("Состояние пересчитано", [res.entry], res.dailyLog, targets.targetKcal, targets, null, false, false),
        defaultCardKeyboard(res.entry.id, false, res.dailyLog.logDate),
      );
    }
    await client.answerCallbackQuery(cb.id, "Пересчитано");
    return;
  }
  if (data.startsWith("gm:")) {
    const [, entryId, mode] = data.split(":");
    if (mode === "raw_dry" || mode === "cooked_boiled") {
      await links.setCookingPreference(linkRow.user_id, "grain", mode);
      const res = await syncRepo.toggleEntryRawCooked(entryId);
      if (res.entry && res.dailyLog && msgId) {
        const ctx = await loadAccountContext(env.DB, linkRow.user_id);
        const targets = new MacroPeriodizer().allocateDailyMacros(
          ctx.targetKcal,
          ctx.profile.weightKg,
          ctx.ffmKg,
          ctx.profile.sex,
          ctx.goalMode,
          res.dailyLog.trainingDayType,
        );
        await client.editMessageText(
          chatId,
          msgId,
          formatMealCardHtml("Запомнил привычку", [res.entry], res.dailyLog, targets.targetKcal, targets, null, false, false),
          defaultCardKeyboard(res.entry.id, false, res.dailyLog.logDate),
        );
      }
    }
    await client.answerCallbackQuery(cb.id, "Привычка сохранена");
    return;
  }
  if (data.startsWith("w:")) {
    const entryId = data.slice(2);
    if (msgId) {
      const ctx = await loadAccountContext(env.DB, linkRow.user_id);
      const targets = await syncRepo.findEntriesByBotCard(chatId, msgId);
      const entry = targets.find((e) => e.id === entryId) ?? targets[0];
      if (entry) {
        const agg = await syncRepo.getDailyAggregate(entry.logDate);
        const macros = new MacroPeriodizer().allocateDailyMacros(
          ctx.targetKcal,
          ctx.profile.weightKg,
          ctx.ffmKg,
          ctx.profile.sex,
          ctx.goalMode,
          agg?.trainingDayType ?? "push",
        );
        if (agg) {
          const presetMarkup: TelegramReplyMarkup = {
            inline_keyboard: [
              [
                { text: "100 г", callback_data: `sw:${entry.id}:100` },
                { text: "150 г", callback_data: `sw:${entry.id}:150` },
                { text: "200 г", callback_data: `sw:${entry.id}:200` },
              ],
              [
                { text: "250 г", callback_data: `sw:${entry.id}:250` },
                { text: "300 г", callback_data: `sw:${entry.id}:300` },
                { text: "↩️ Назад", callback_data: `bk:${entry.id}` },
              ],
            ],
          };
          await client.editMessageText(
            chatId,
            msgId,
            formatMealCardHtml(
              `Выбери вес · ${entry.displayName}`,
              targets.length > 0 ? targets : [entry],
              agg,
              macros.targetKcal,
              macros,
              "Или ответь на карточку точным весом, например: 175г",
              false,
              false,
            ),
            presetMarkup,
          );
        }
      }
    }
    await client.answerCallbackQuery(cb.id, "Выбери вес или ответь числом");
    return;
  }
  if (data.startsWith("sw:")) {
    const [, entryId, gramsStr] = data.split(":");
    const grams = Number(gramsStr);
    if (Number.isFinite(grams) && grams > 0 && grams <= 3000) {
      const res = await syncRepo.scaleEntryGrams(entryId, grams);
      if (res.entry && res.dailyLog && msgId) {
        const ctx = await loadAccountContext(env.DB, linkRow.user_id);
        const updated = await syncRepo.findEntriesByBotCard(chatId, msgId);
        const macros = new MacroPeriodizer().allocateDailyMacros(
          ctx.targetKcal,
          ctx.profile.weightKg,
          ctx.ffmKg,
          ctx.profile.sex,
          ctx.goalMode,
          res.dailyLog.trainingDayType,
        );
        await client.editMessageText(
          chatId,
          msgId,
          formatMealCardHtml(
            "Вес обновлён",
            updated.length > 0 ? updated : [res.entry],
            res.dailyLog,
            macros.targetKcal,
            macros,
            null,
            false,
            false,
          ),
          defaultCardKeyboard(res.entry.id, false, res.dailyLog.logDate),
        );
      }
    }
    await client.answerCallbackQuery(cb.id, `Вес: ${gramsStr} г`);
    return;
  }
  if (data.startsWith("bk:")) {
    const entryId = data.slice(3);
    if (msgId) {
      const targets = await syncRepo.findEntriesByBotCard(chatId, msgId);
      const entry = targets.find((e) => e.id === entryId) ?? targets[0];
      if (entry) {
        const agg = await syncRepo.getDailyAggregate(entry.logDate);
        if (agg) {
          const ctx = await loadAccountContext(env.DB, linkRow.user_id);
          const macros = new MacroPeriodizer().allocateDailyMacros(
            ctx.targetKcal,
            ctx.profile.weightKg,
            ctx.ffmKg,
            ctx.profile.sex,
            ctx.goalMode,
            agg.trainingDayType,
          );
          await client.editMessageText(
            chatId,
            msgId,
            formatMealCardHtml(
              SLOT_LABEL[entry.mealSlot] ?? "Приём пищи",
              targets.length > 0 ? targets : [entry],
              agg,
              macros.targetKcal,
              macros,
              null,
              false,
              false,
            ),
            defaultCardKeyboard(entry.id, false, agg.logDate),
          );
        }
      }
    }
    await client.answerCallbackQuery(cb.id);
    return;
  }
  if (data.startsWith("cd:")) {
    const [, dateIso, action] = data.split(":");
    const next = action === "inc" ? "incomplete_explicit" : "closed_explicit";
    await syncRepo.recomputeDay(dateIso, { explicitDayStatus: next });
    await client.answerCallbackQuery(cb.id, next === "closed_explicit" ? "День закрыт" : "Помечен как неполный");
    return;
  }
  if (data.startsWith("mt:")) {
    const [, entryId, todayIso] = data.split(":");
    await env.DB.prepare(
      "UPDATE nutrition_food_entries SET log_date = ?, updated_at_ms = ?, revision = revision + 1 WHERE user_id = ? AND id = ?",
    )
      .bind(todayIso, Date.now(), linkRow.user_id, entryId)
      .run();
    await syncRepo.recomputeDay(todayIso);
    await client.answerCallbackQuery(cb.id, "Перенесено на сегодня");
    return;
  }
  if (data.startsWith("chk:")) {
    const [, decision, kcalStr] = data.split(":");
    if (decision === "accept") {
      const nextKcal = Number(kcalStr);
      if (Number.isFinite(nextKcal) && nextKcal >= 1000 && nextKcal <= 7000) {
        const now = Date.now();
        await env.DB.prepare(
          `INSERT INTO nutrition_profiles (
            user_id, sex, age_years, height_cm, baseline_weight_kg, ffm_formula,
            neat_level, weekly_training_sessions, training_level, long_levers,
            goal_mode, phase_started_date, carb_cycling_enabled, current_target_kcal, last_energy_status,
            created_at, updated_at
          ) VALUES (?, 'male', 28, 178, 80, 'janmahasatian', 'moderate', 4, 'intermediate', 0,
                    'maintenance', ?, 1, ?, 'unknown', ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET
            current_target_kcal = excluded.current_target_kcal,
            updated_at = excluded.updated_at`,
        )
          .bind(linkRow.user_id, new Date(now).toISOString().slice(0, 10), Math.round(nextKcal), now, now)
          .run();
        if (msgId) await client.editMessageText(chatId, msgId, `✅ Новая базовая цель принята: <b>${Math.round(nextKcal)} ккал</b>.`);
      }
    } else if (msgId) {
      await client.editMessageText(chatId, msgId, "Оставил текущую цель без изменений.");
    }
    await client.answerCallbackQuery(cb.id, "Готово");
    return;
  }
  if (data.startsWith("mrg:")) {
    const [, dateIso, resMode] = data.split(":");
    const resolution = resMode === "add" ? "add_items" : "keep_manual";
    const agg = await syncRepo.resolveMergeAmbiguity(dateIso, resolution);
    if (msgId) {
      await client.editMessageText(chatId, msgId, `✅ За ${dateIso} зафиксирован итог: <b>${Math.round(agg.totals.kcal)} ккал</b>.`);
    }
    await client.answerCallbackQuery(cb.id, "Сохранено");
    return;
  }
  await client.answerCallbackQuery(cb.id);
}

/**
 * Scheduled maintenance Cron:
 *  - Cleans telegram_processed_updates > 7 days in batches of 1000
 *  - Runs 03:30 local-TZ day status auto-close (incomplete_auto / closed_auto)
 *  - Promotes product_consensus_queue entries with k >= 3 independent votes
 *  - Sends opt-in evening reminders respecting quiet hours (22:00–08:00)
 */
export async function runTelegramNutritionCron(
  env: Env,
  nowMs = Date.now(),
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
): Promise<{ cleanedUpdates: number; autoClosedDays: number; promotedProducts: number; remindersSent: number }> {
  // 1. Batch-clean old processed update_ids (>7d)
  const delRes = await env.DB.prepare(
    `DELETE FROM telegram_processed_updates WHERE update_id IN (
       SELECT update_id FROM telegram_processed_updates WHERE received_at_ms < ? LIMIT 1000
     )`,
  )
    .bind(nowMs - 7 * 86_400_000)
    .run();
  const cleanedUpdates = delRes.meta?.changes ?? 0;

  // 2. Clean expired unconsumed link tokens, photo sessions, auth tokens & merge archive
  await env.DB.prepare(
    "DELETE FROM telegram_link_tokens WHERE expires_at_ms < ? AND consumed_at_ms IS NULL",
  )
    .bind(nowMs)
    .run()
    .catch(() => {});
  await new PhotoSessionService(env).cleanupExpiredArtifacts(nowMs);
  notifyUserSync(env, undefined, "", nowMs, "cron");

  // 3. Consensus promotion on isolated catalog DB
  const catalog = new FoodCatalogService(env.CATALOG_DB, fetchImpl);
  const promotedProducts = await catalog.promoteConsensusProducts();

  // 4. Auto-close past open days at 00:00 local time for ALL users with open logs (web + Telegram)
  const openUsersRes = await env.DB.prepare(
    `SELECT DISTINCT user_id FROM daily_nutrition_logs
     WHERE day_status = 'open' AND deleted_at_ms IS NULL LIMIT 250`,
  )
    .all<{ user_id: string }>()
    .catch(() => ({ results: [] as Array<{ user_id: string }> }));

  let autoClosedDays = 0;
  for (const row of openUsersRes.results) {
    const ctx = await loadAccountContext(env.DB, row.user_id);
    const clock = localClockInTimeZone(nowMs, ctx.timeZone);
    const syncRepo = new NutritionSyncV2Repository(env.DB, row.user_id);
    const pastOpen = await env.DB.prepare(
      `SELECT log_date FROM daily_nutrition_logs
       WHERE user_id = ? AND log_date < ? AND day_status = 'open' AND deleted_at_ms IS NULL
       ORDER BY log_date ASC LIMIT 7`,
    )
      .bind(row.user_id, clock.dateIso)
      .all<{ log_date: string }>()
      .catch(() => ({ results: [] as Array<{ log_date: string }> }));
    for (const dayRow of pastOpen.results) {
      await syncRepo.recomputeDay(dayRow.log_date, {
        bmrKcal: ctx.bmrKcal,
        targetKcal: ctx.targetKcal,
        isNightCutoff: true,
        nowMs,
      });
      autoClosedDays++;
    }
  }

  // 5. Per-user opt-in evening reminders (strictly outside 22:00–08:00 quiet hours)
  const linksRes = await env.DB.prepare(
    "SELECT * FROM telegram_links WHERE revoked_at_ms IS NULL AND is_bot_blocked = 0",
  ).all<TelegramLinkRow>();

  let remindersSent = 0;
  const tgClient = env.TG_BOT_TOKEN
    ? new TelegramClient(env.TG_BOT_TOKEN, (cid) => new TelegramLinkService(env.DB).markBotBlocked(cid), fetchImpl)
    : null;

  for (const link of linksRes.results) {
    const ctx = await loadAccountContext(env.DB, link.user_id);
    const clock = localClockInTimeZone(nowMs, ctx.timeZone);
    const syncRepo = new NutritionSyncV2Repository(env.DB, link.user_id);

    // Opt-in evening reminder (strictly outside 22:00–08:00 quiet hours)
    if (
      tgClient &&
      link.notifications_opt_in === 1 &&
      clock.hour >= 8 &&
      clock.hour < 22 &&
      link.reminder_local_hhmm === clock.hhmm
    ) {
      const todayAgg = await syncRepo.getDailyAggregate(clock.dateIso);
      if (!todayAgg || todayAgg.totals.kcal < ctx.targetKcal * 0.5) {
        const res = await tgClient.sendMessage(
          link.telegram_chat_id,
          "Если хочешь — запиши, что осталось за сегодня, или отметь день как неполный.",
        );
        if (res.ok) remindersSent++;
      }
    }
  }

  return { cleanedUpdates, autoClosedDays, promotedProducts, remindersSent };
}
