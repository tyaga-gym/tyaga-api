// Stage 1 triage + Stage 2 detailed photo parsing + Stage 3 interactive sessions.
// Enforces:
//   - Zero raw image bytes stored in D1, R2, or logs
//   - Atomic commit guarded by partial UNIQUE(source_session_id) on nutrition_food_entries
//   - Deterministic zero-VLM chip recalculations (<30ms)
//   - Multi-photo context passed strictly as compact Frame-1 Russian text summary

import {
  applyClarificationChip,
  buildSecondFrameSummary,
  computePhotoUncertaintyAndQuestions,
  evaluatePhotoTriage,
  finalizePhotoDraftUncertainty,
  updateDraftIngredient,
  validateKitchenScaleReading,
  type ClarificationQuestion,
  type DraftIngredient,
  type PhotoDraftState,
} from "@tyaga-app/core/domain/PhotoAnalysisEngine";
import {
  verifyNutritionItem,
  type FoodCategory,
  type FoodEntry,
  type InputChannel,
  type MealSlot,
  type WeightState,
} from "@tyaga-app/core/domain/NutritionVerifier";
import type { Env } from "./env";
import { FoodAiPipeline } from "./FoodAiPipeline";
import { FoodCatalogService } from "./FoodCatalogService";
import { NutritionSyncV2Repository } from "./NutritionSyncV2Repository";
import { notifyUserSync } from "./UserSyncNotifier";

const SESSION_TTL_MS = 20 * 60_000;

function makeShortId(): string {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  const buf = crypto.getRandomValues(new Uint8Array(8));
  let out = "";
  for (let i = 0; i < 8; i++) out += chars[buf[i] % chars.length];
  return out;
}

export interface PhotoAnalyzeResult {
  status: "reject_reshoot" | "front_pack_prompt" | "committed" | "awaiting_clarification";
  sessionId?: string;
  shortId?: string;
  reasonCode?: string;
  userMessageRu?: string;
  allowForcePhotoEstimate?: boolean;
  draft?: PhotoDraftState;
  questions?: ClarificationQuestion[];
  committedEntry?: FoodEntry;
  providerModel?: string;
  latencyMs: number;
}

interface PhotoSessionRow {
  session_id: string;
  short_id: string;
  user_id: string;
  source_surface: string;
  chat_id: number | null;
  chat_message_id: number | null;
  log_date: string;
  meal_slot: MealSlot;
  draft_state_json: string;
  questions_json: string;
  status: "open" | "awaiting_second_frame" | "committed" | "expired" | "cancelled";
  committed_entry_id: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  expires_at_ms: number;
}

export class PhotoSessionService {
  private readonly ai: FoodAiPipeline;
  private readonly catalog: FoodCatalogService;

  constructor(
    private readonly env: Env,
    private readonly executionCtx?: Pick<ExecutionContext, "waitUntil">,
    fetchImpl?: typeof fetch,
  ) {
    this.ai = new FoodAiPipeline(env, fetchImpl);
    this.catalog = new FoodCatalogService(env.CATALOG_DB);
  }

  /** Stage 1 (triage) -> Stage 2 (VLM + FTS5 + NUT-01..14 + scale check) -> Stage 3 (VoI chips or commit). */
  async analyzePhoto(input: {
    userId: string;
    imageBuffer: ArrayBuffer;
    mimeType?: string;
    logDate: string;
    mealSlot: MealSlot;
    sourceSurface: "telegram_chat" | "mini_app" | "web_pwa";
    chatId?: number | null;
    chatMessageId?: number | null;
    forceEstimate?: boolean;
    tzOffsetMin?: number;
    localTimeHhmm?: string | null;
    bmrKcal?: number;
    targetKcal?: number;
  }): Promise<PhotoAnalyzeResult> {
    const t0 = Date.now();
    const mimeType = input.mimeType ?? "image/jpeg";

    // Stage 1: Fast zero-output-token triage gate (gemini-decision-2 -> Liquid d1.3 fallback)
    const triageSignals = await this.ai.triagePhotoQuality(input.imageBuffer, mimeType);
    const triage = evaluatePhotoTriage(triageSignals);

    if (triage.decision === "reject_reshoot" && !input.forceEstimate) {
      return {
        status: "reject_reshoot",
        reasonCode: triage.reasonCode,
        userMessageRu: triage.userMessageRu ?? "Не удалось разобрать кадр — попробуйте переснять.",
        allowForcePhotoEstimate: triage.allowForcePhotoEstimate,
        latencyMs: Date.now() - t0,
      };
    }

    if (triage.decision === "front_pack_prompt" && !input.forceEstimate) {
      return {
        status: "front_pack_prompt",
        reasonCode: triage.reasonCode,
        userMessageRu:
          triage.userMessageRu ??
          "Поверните упаковку и сфотографируйте таблицу БЖУ или штрихкод — посчитаю с точностью до грамма.",
        allowForcePhotoEstimate: true,
        latencyMs: Date.now() - t0,
      };
    }

    // Stage 2: Structured VLM parse (ephemeral bytes in RAM only)
    const parsed = await this.ai.parsePhotoDetailed(input.imageBuffer, mimeType, {
      userId: input.userId,
      mediaResolution: triage.mediaResolution,
      sceneType: triage.sceneType,
    });

    if (!parsed || parsed.items.length === 0) {
      return {
        status: "reject_reshoot",
        reasonCode: "parse_empty",
        userMessageRu: "Не удалось уверенно определить состав блюда. Попробуйте снять ближе и при хорошем свете.",
        allowForcePhotoEstimate: false,
        latencyMs: Date.now() - t0,
      };
    }

    // Match ingredients against isolated catalog + run NUT-01..14 verifier
    const ingredients = await this.resolveIngredients(parsed.items, input.userId);
    const visualMassG = ingredients.reduce((s, i) => s + i.grams, 0);
    const scaleCheck = validateKitchenScaleReading(visualMassG, parsed.kitchenScaleOcr, ingredients.length);

    let sourceType: PhotoDraftState["sourceType"] = "photo_plate";
    let adjustedIngredients = ingredients;
    if (parsed.imageKind === "nutrition_label" && parsed.labelData) {
      sourceType = "label_ocr";
    } else if (scaleCheck.status === "net_confirmed" && scaleCheck.readingGrams) {
      const factor = scaleCheck.readingGrams / Math.max(10, visualMassG);
      adjustedIngredients = ingredients.map((i) => ({
        ...i,
        grams: Math.max(1, Math.round(i.grams * factor)),
        gramsMin: Math.max(1, Math.round(i.grams * factor * 0.94)),
        gramsMax: Math.round(i.grams * factor * 1.06),
      }));
      sourceType = ingredients.length <= 1 ? "weighed_db" : "homemade_recipe";
    }

    const { draft, questions } = computePhotoUncertaintyAndQuestions({
      dishSummary: parsed.dishSummary || adjustedIngredients.map((i) => i.name).slice(0, 3).join(", "),
      sceneType: triage.sceneType,
      ingredients: adjustedIngredients,
      visualVisibility: parsed.visualVisibility ?? 0.72,
      depthAmbiguity: triage.depthAmbiguity,
      kitchenScale: scaleCheck,
      sourceType,
      clarificationApplied: false,
      appliedAnswers: [],
      needsHiddenFatAudit: parsed.needsHiddenFatAudit,
    });

    // Save ephemeral structured JSON session (ZERO image bytes stored!)
    const sessionId = crypto.randomUUID();
    const shortId = makeShortId();
    const now = Date.now();

    if (draft.route === "optimistic_commit") {
      const entry = await this.commitDraftToDiary({
        sessionId,
        userId: input.userId,
        logDate: input.logDate,
        mealSlot: input.mealSlot,
        sourceSurface: input.sourceSurface,
        draft,
        chatId: input.chatId ?? null,
        chatMessageId: input.chatMessageId ?? null,
        tzOffsetMin: input.tzOffsetMin ?? 180,
        localTimeHhmm: input.localTimeHhmm ?? null,
        bmrKcal: input.bmrKcal ?? 1700,
        targetKcal: input.targetKcal ?? 2200,
      });
      return {
        status: "committed",
        sessionId,
        shortId,
        draft,
        questions: [],
        committedEntry: entry,
        providerModel: parsed.providerModel,
        latencyMs: Date.now() - t0,
      };
    }

    await this.env.DB.prepare(
      `INSERT INTO photo_analysis_sessions (
        session_id, short_id, user_id, source_surface, chat_id, chat_message_id,
        log_date, meal_slot, draft_state_json, questions_json, status,
        created_at_ms, updated_at_ms, expires_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    )
      .bind(
        sessionId,
        shortId,
        input.userId,
        input.sourceSurface,
        input.chatId ?? null,
        input.chatMessageId ?? null,
        input.logDate,
        input.mealSlot,
        JSON.stringify(draft).slice(0, 8192),
        JSON.stringify(questions).slice(0, 4096),
        now,
        now,
        now + SESSION_TTL_MS,
      )
      .run();

    return {
      status: "awaiting_clarification",
      sessionId,
      shortId,
      draft,
      questions,
      providerModel: parsed.providerModel,
      latencyMs: Date.now() - t0,
    };
  }

  /** Zero-VLM deterministic chip recalculation (<30ms). */
  async applyChip(
    userId: string,
    idOrShortId: string,
    questionId: string,
    optionId: string,
  ): Promise<{ ok: true; sessionId: string; shortId: string; draft: PhotoDraftState; questions: ClarificationQuestion[] } | { ok: false; error: string }> {
    const row = await this.loadSession(userId, idOrShortId);
    if (!row) return { ok: false, error: "Сессия разбора фото истекла или не найдена." };
    if (row.status === "committed") return { ok: false, error: "Это блюдо уже записано." };

    const currentDraft = JSON.parse(row.draft_state_json) as PhotoDraftState;
    const { draft, questions } = applyClarificationChip(currentDraft, questionId, optionId);
    const now = Date.now();

    await this.env.DB.prepare(
      "UPDATE photo_analysis_sessions SET draft_state_json = ?, questions_json = ?, status = 'open', updated_at_ms = ? WHERE session_id = ? AND user_id = ?",
    )
      .bind(JSON.stringify(draft).slice(0, 8192), JSON.stringify(questions).slice(0, 4096), now, row.session_id, userId)
      .run();

    return { ok: true, sessionId: row.session_id, shortId: row.short_id, draft, questions };
  }

  /** Direct ingredient gram stepper or removal (<30ms, zero VLM). */
  async editIngredient(
    userId: string,
    idOrShortId: string,
    index: number,
    patch: { grams?: number; remove?: boolean },
  ): Promise<{ ok: true; sessionId: string; shortId: string; draft: PhotoDraftState; questions: ClarificationQuestion[] } | { ok: false; error: string }> {
    const row = await this.loadSession(userId, idOrShortId);
    if (!row) return { ok: false, error: "Сессия не найдена или истекла." };
    if (row.status === "committed") return { ok: false, error: "Это блюдо уже записано." };

    const currentDraft = JSON.parse(row.draft_state_json) as PhotoDraftState;
    const { draft, questions } = updateDraftIngredient(currentDraft, index, patch);
    const now = Date.now();

    await this.env.DB.prepare(
      "UPDATE photo_analysis_sessions SET draft_state_json = ?, questions_json = ?, updated_at_ms = ? WHERE session_id = ? AND user_id = ?",
    )
      .bind(JSON.stringify(draft).slice(0, 8192), JSON.stringify(questions).slice(0, 4096), now, row.session_id, userId)
      .run();

    return { ok: true, sessionId: row.session_id, shortId: row.short_id, draft, questions };
  }

  async markAwaitingSecondFrame(userId: string, idOrShortId: string): Promise<boolean> {
    const row = await this.loadSession(userId, idOrShortId);
    if (!row || row.status === "committed") return false;
    await this.env.DB.prepare(
      "UPDATE photo_analysis_sessions SET status = 'awaiting_second_frame', updated_at_ms = ?, expires_at_ms = ? WHERE session_id = ? AND user_id = ?",
    )
      .bind(Date.now(), Date.now() + SESSION_TTL_MS, row.session_id, userId)
      .run();
    return true;
  }

  async findAwaitingSecondFrameSession(userId: string): Promise<PhotoSessionRow | null> {
    return (
      (await this.env.DB.prepare(
        "SELECT * FROM photo_analysis_sessions WHERE user_id = ? AND status = 'awaiting_second_frame' AND expires_at_ms > ? ORDER BY updated_at_ms DESC LIMIT 1",
      )
        .bind(userId, Date.now())
        .first<PhotoSessionRow>()) ?? null
    );
  }

  /** Merges Frame 2 using ONLY Frame 1's compact Russian text summary (no stored image bytes!). */
  async applySecondFrame(
    userId: string,
    idOrShortId: string,
    imageBuffer: ArrayBuffer,
    mimeType = "image/jpeg",
  ): Promise<{ ok: true; sessionId: string; shortId: string; draft: PhotoDraftState; questions: ClarificationQuestion[] } | { ok: false; error: string }> {
    const row = await this.loadSession(userId, idOrShortId);
    if (!row) return { ok: false, error: "Сессия не найдена или истекла." };

    const prevDraft = JSON.parse(row.draft_state_json) as PhotoDraftState;
    const summary = buildSecondFrameSummary(prevDraft);
    const parsed = await this.ai.parsePhotoDetailed(imageBuffer, mimeType, {
      userId,
      mediaResolution: "high",
      sceneType: prevDraft.sceneType,
      secondFrameSummary: summary,
    });
    if (!parsed || (parsed.items.length === 0 && !parsed.labelData)) {
      return { ok: false, error: "Второй кадр не добавил деталей — попробуйте сфотографировать ближе." };
    }

    const nextIngredients =
      parsed.items.length > 0 ? await this.resolveIngredients(parsed.items, userId) : prevDraft.ingredients;
    const nextSourceType: PhotoDraftState["sourceType"] =
      parsed.imageKind === "nutrition_label" && parsed.labelData ? "label_ocr" : "photo_plate_clarified";

    const { draft, questions } = computePhotoUncertaintyAndQuestions({
      dishSummary: parsed.dishSummary || prevDraft.dishSummary,
      sceneType: prevDraft.sceneType,
      ingredients: nextIngredients,
      visualVisibility: Math.min(1, prevDraft.visualVisibility + 0.3),
      depthAmbiguity: false,
      kitchenScale: validateKitchenScaleReading(
        nextIngredients.reduce((s, i) => s + i.grams, 0),
        parsed.kitchenScaleOcr,
        nextIngredients.length,
      ),
      sourceType: nextSourceType,
      clarificationApplied: true,
      appliedAnswers: [
        ...prevDraft.appliedAnswers,
        { questionId: "q_frame2", optionId: "frame2", labelRu: "Добавлен 2-й ракурс / этикетка" },
      ],
      needsHiddenFatAudit: false,
      initialSigmaKcal: prevDraft.initialSigmaKcal,
    });

    const now = Date.now();
    await this.env.DB.prepare(
      "UPDATE photo_analysis_sessions SET draft_state_json = ?, questions_json = ?, status = 'open', updated_at_ms = ? WHERE session_id = ? AND user_id = ?",
    )
      .bind(JSON.stringify(draft).slice(0, 8192), JSON.stringify(questions).slice(0, 4096), now, row.session_id, userId)
      .run();

    return { ok: true, sessionId: row.session_id, shortId: row.short_id, draft, questions };
  }

  /** Atomic commit protected by partial UNIQUE(source_session_id) against double-click duplicates. */
  async commitSession(
    userId: string,
    idOrShortId: string,
    opts?: { mealSlot?: MealSlot; tzOffsetMin?: number; localTimeHhmm?: string | null; bmrKcal?: number; targetKcal?: number },
  ): Promise<{ ok: true; entry: FoodEntry; alreadyCommitted?: boolean } | { ok: false; error: string }> {
    const row = await this.loadSession(userId, idOrShortId);
    if (!row) return { ok: false, error: "Сессия не найдена или истекла." };

    if (row.status === "committed" && row.committed_entry_id) {
      const repo = new NutritionSyncV2Repository(this.env.DB, userId);
      const dayEntries = await repo.listDayEntries(row.log_date);
      const existing = dayEntries.find((e) => e.id === row.committed_entry_id);
      if (existing) return { ok: true, entry: existing, alreadyCommitted: true };
    }

    const draft = JSON.parse(row.draft_state_json) as PhotoDraftState;
    try {
      const entry = await this.commitDraftToDiary({
        sessionId: row.session_id,
        userId,
        logDate: row.log_date,
        mealSlot: opts?.mealSlot ?? row.meal_slot,
        sourceSurface: row.source_surface as "telegram_chat" | "mini_app" | "web_pwa",
        draft,
        chatId: row.chat_id,
        chatMessageId: row.chat_message_id,
        tzOffsetMin: opts?.tzOffsetMin ?? 180,
        localTimeHhmm: opts?.localTimeHhmm ?? null,
        bmrKcal: opts?.bmrKcal ?? 1700,
        targetKcal: opts?.targetKcal ?? 2200,
      });
      await this.env.DB.prepare(
        "UPDATE photo_analysis_sessions SET status = 'committed', committed_entry_id = ?, updated_at_ms = ? WHERE session_id = ? AND user_id = ?",
      )
        .bind(entry.id, Date.now(), row.session_id, userId)
        .run();
      return { ok: true, entry };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/UNIQUE|constraint/i.test(msg)) {
        const dup = await this.env.DB.prepare(
          "SELECT id FROM nutrition_food_entries WHERE source_session_id = ? AND user_id = ? LIMIT 1",
        )
          .bind(row.session_id, userId)
          .first<{ id: string }>();
        if (dup) {
          const repo = new NutritionSyncV2Repository(this.env.DB, userId);
          const dayEntries = await repo.listDayEntries(row.log_date);
          const entry = dayEntries.find((e) => e.id === dup.id);
          if (entry) return { ok: true, entry, alreadyCommitted: true };
        }
      }
      return { ok: false, error: "Не удалось сохранить запись." };
    }
  }

  private async commitDraftToDiary(input: {
    sessionId: string;
    userId: string;
    logDate: string;
    mealSlot: MealSlot;
    sourceSurface: "telegram_chat" | "mini_app" | "web_pwa";
    draft: PhotoDraftState;
    chatId: number | null;
    chatMessageId: number | null;
    tzOffsetMin: number;
    localTimeHhmm: string | null;
    bmrKcal: number;
    targetKcal: number;
  }): Promise<FoodEntry> {
    const unc = finalizePhotoDraftUncertainty(input.draft);
    const now = Date.now();
    const channel: InputChannel =
      input.sourceSurface === "telegram_chat"
        ? "telegram_photo"
        : input.sourceSurface === "mini_app"
          ? "mini_app"
          : "app";

    const entryId = crypto.randomUUID();
    const entry: FoodEntry = {
      id: entryId,
      userId: input.userId,
      logDate: input.logDate,
      mealSlot: input.mealSlot,
      localTimeHhmm: input.localTimeHhmm,
      tzOffsetMin: input.tzOffsetMin,
      foodRefType: "ad_hoc",
      foodRefId: null,
      displayName: input.draft.dishSummary.slice(0, 120),
      grams: Math.max(1, input.draft.totalGrams),
      weightState: "as_packaged",
      yieldFactorApplied: 1,
      macros: input.draft.totalMacros,
      sourceType: input.draft.sourceType,
      confidence: unc.confidence,
      sigmaKcal: unc.sigmaKcal,
      rhoIntra: unc.rhoIntra,
      inputChannel: channel,
      entryKind: "item",
      telegramChatId: input.chatId,
      telegramMessageId: input.chatMessageId,
      botCardMessageId: null,
      sourceSessionId: input.sessionId,
      sourceCvOverride: unc.effectiveCv,
      clarificationApplied: input.draft.clarificationApplied,
      revision: 1,
      updatedAtMs: now,
      deletedAtMs: null,
    };

    // Guarded atomic insert via partial UNIQUE index on source_session_id
    await this.env.DB.prepare(
      `INSERT INTO nutrition_food_entries (
        id, user_id, log_date, meal_slot, local_time_hhmm, tz_offset_min,
        food_ref_type, food_ref_id, display_name, grams, weight_state, yield_factor_applied,
        kcal, protein_g, fat_g, carbs_g, fiber_g, polyols_g, alcohol_g,
        source_type, confidence, sigma_kcal, rho_intra, input_channel, entry_kind,
        telegram_chat_id, telegram_message_id, bot_card_message_id,
        source_session_id, source_cv_override, clarification_applied,
        revision, created_at_ms, updated_at_ms, deleted_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)`,
    )
      .bind(
        entry.id,
        entry.userId,
        entry.logDate,
        entry.mealSlot,
        entry.localTimeHhmm,
        entry.tzOffsetMin,
        entry.foodRefType,
        entry.foodRefId,
        entry.displayName,
        entry.grams,
        entry.weightState,
        entry.yieldFactorApplied,
        entry.macros.kcal,
        entry.macros.proteinG,
        entry.macros.fatG,
        entry.macros.carbsG,
        entry.macros.fiberG,
        entry.macros.polyolsG,
        entry.macros.alcoholG,
        entry.sourceType,
        entry.confidence,
        entry.sigmaKcal,
        entry.rhoIntra,
        entry.inputChannel,
        entry.entryKind,
        entry.telegramChatId,
        entry.telegramMessageId,
        entry.botCardMessageId,
        input.sessionId,
        unc.effectiveCv,
        input.draft.clarificationApplied ? 1 : 0,
        now,
        now,
      )
      .run();

    const repo = new NutritionSyncV2Repository(this.env.DB, input.userId);
    await repo.recomputeDay(input.logDate, {
      bmrKcal: input.bmrKcal,
      targetKcal: input.targetKcal,
      nowMs: now,
    });
    await this.env.DB.prepare(
      "INSERT INTO nutrition_sync_changelog (user_id, entity_type, entity_id, updated_at_ms) VALUES (?, 'food_entry', ?, ?)",
    )
      .bind(input.userId, entry.id, now)
      .run();
    notifyUserSync(this.env, this.executionCtx, input.userId, now, "nutrition");
    return entry;
  }

  private async resolveIngredients(
    rawItems: Array<{
      name: string;
      grams: number;
      gramsMin?: number;
      gramsMax?: number;
      state: WeightState;
      category?: FoodCategory;
      visibility?: number;
      isHiddenFat?: boolean;
      fallbackPer100g?: {
        kcal: number;
        proteinG: number;
        fatG: number;
        carbsG: number;
        fiberG?: number;
        polyolsG?: number;
      };
    }>,
    userId: string,
  ): Promise<DraftIngredient[]> {
    const out: DraftIngredient[] = [];
    for (let idx = 0; idx < rawItems.length; idx++) {
      const item = rawItems[idx];
      const grams = Math.max(1, Math.min(2500, Math.round(item.grams || 100)));
      const matches = await this.catalog.searchLocal(item.name, new NutritionSyncV2Repository(this.env.DB, userId), 1).catch(() => []);
      const hit = matches[0];
      let per100g = {
        kcal: 150,
        proteinG: 8,
        fatG: 5,
        carbsG: 18,
        fiberG: 1.5,
        polyolsG: 0,
        alcoholG: 0,
      };
      let sourceLayer: DraftIngredient["sourceLayer"] = "llm_fallback";
      let category: FoodCategory = item.category ?? "prepared_dish";

      if (hit && hit.matchScore >= 0.45) {
        per100g = { ...hit.macrosPer100g };
        sourceLayer = hit.sourceLayer;
        category = hit.category ?? category;
      } else if (item.fallbackPer100g) {
        const verified = verifyNutritionItem({
          macrosPer100g: {
            kcal: item.fallbackPer100g.kcal,
            proteinG: item.fallbackPer100g.proteinG,
            fatG: item.fallbackPer100g.fatG,
            carbsG: item.fallbackPer100g.carbsG,
            fiberG: item.fallbackPer100g.fiberG ?? 0,
            polyolsG: item.fallbackPer100g.polyolsG ?? 0,
            alcoholG: 0,
          },
          portionGrams: grams,
          sourceType: "llm_fallback_est",
          weightState: item.state,
          category,
        });
        if (verified.status !== "REJECT") {
          per100g = verified.normalizedMacrosPer100g;
        }
      }

      const half = Math.max(8, Math.round(grams * 0.25));
      void userId;
      out.push({
        id: `ing_${idx}`,
        name: hit && hit.matchScore >= 0.45 ? hit.canonicalName : item.name,
        grams,
        gramsMin: item.gramsMin && item.gramsMin > 0 ? Math.round(item.gramsMin) : Math.max(1, grams - half),
        gramsMax: item.gramsMax && item.gramsMax > 0 ? Math.round(item.gramsMax) : grams + half,
        state: item.state,
        category,
        visibility: item.visibility ?? 0.75,
        per100g,
        sourceLayer,
        isHiddenFat: item.isHiddenFat,
        isForeground: true,
      });
    }
    return out;
  }

  private async loadSession(userId: string, idOrShortId: string): Promise<PhotoSessionRow | null> {
    return (
      (await this.env.DB.prepare(
        "SELECT * FROM photo_analysis_sessions WHERE user_id = ? AND (session_id = ? OR short_id = ?) AND expires_at_ms > ? LIMIT 1",
      )
        .bind(userId, idOrShortId, idOrShortId, Date.now())
        .first<PhotoSessionRow>()) ?? null
    );
  }

  /** Hourly cleanup for expired sessions, auth tokens & merge archive. */
  async cleanupExpiredArtifacts(nowMs = Date.now()): Promise<void> {
    await this.env.DB.batch([
      this.env.DB.prepare("DELETE FROM photo_analysis_sessions WHERE expires_at_ms < ?").bind(nowMs - 3_600_000),
      this.env.DB.prepare("DELETE FROM auth_link_tokens WHERE expires_at_ms < ?").bind(nowMs - 3_600_000),
      this.env.DB.prepare("DELETE FROM merge_archive WHERE expires_at_ms < ?").bind(nowMs),
    ]).catch(() => {});
  }
}
