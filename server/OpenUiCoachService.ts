import { generateSystemPrompt, type LibrarySpec } from "@openuidev/lang-core";
import type { AccountProfile } from "@tyaga-app/core/lib/account";
import { entryName, fmt, workingSets, type Routine, type Workout } from "@tyaga-app/core/lib/model";
import openuiSpec from "./openui.spec.json";
import type { Env } from "./env";
import { json } from "./http";
import { InputError, object } from "./validation";

const DEFAULT_GATEWAY_BASE_URL = "https://api.thesys.dev/v1";
const DEFAULT_OPENUI_MODEL = "google/gemini-4-hydrogen-free";
const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,40}\/[a-z0-9][a-z0-9._:-]{0,80}$/i;
const MAX_MESSAGES = 40;
const MAX_MESSAGE_CHARS = 12_000;

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

let cachedBaseSystemPrompt: string | null = null;

function baseSystemPrompt(): string {
  if (!cachedBaseSystemPrompt) {
    cachedBaseSystemPrompt = generateSystemPrompt({
      library: openuiSpec as unknown as LibrarySpec,
    });
  }
  return cachedBaseSystemPrompt;
}

export function resolveOpenUiModel(env: Pick<Env, "OPENUI_MODEL">): string {
  const raw = env.OPENUI_MODEL?.trim();
  if (raw && MODEL_ID_RE.test(raw)) return raw;
  return DEFAULT_OPENUI_MODEL;
}

function resolveGatewayBaseUrl(env: Pick<Env, "THESYS_BASE_URL">): string {
  const raw = env.THESYS_BASE_URL?.trim();
  if (!raw) return DEFAULT_GATEWAY_BASE_URL;
  return raw.replace(/\/+$/, "");
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part && typeof part === "object") {
        const rec = part as Record<string, unknown>;
        if (rec.type === "text" && typeof rec.text === "string") {
          parts.push(rec.text);
        } else if (typeof rec.content === "string") {
          parts.push(rec.content);
        }
      }
    }
    return parts.join("\n");
  }
  return "";
}

function parseChatMessages(raw: unknown): ChatMessage[] {
  const body = object(raw);
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new InputError("Передайте хотя бы одно сообщение для ИИ-коуча");
  }
  const slice = body.messages.slice(-MAX_MESSAGES);
  const out: ChatMessage[] = [];
  for (const item of slice) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const role = rec.role === "assistant" ? "assistant" : rec.role === "user" ? "user" : null;
    if (!role) continue;
    const text = extractMessageText(rec.content).trim();
    if (!text) continue;
    out.push({
      role,
      content: text.slice(0, MAX_MESSAGE_CHARS),
    });
  }
  if (out.length === 0 || out[out.length - 1]?.role !== "user") {
    throw new InputError("Последнее сообщение должно быть от пользователя");
  }
  return out;
}

async function buildAthleteContext(
  db: D1Database,
  userId: string,
  account: AccountProfile,
): Promise<string> {
  try {
    const [workoutRows, routineRows, weightRow] = await Promise.all([
      db
        .prepare("SELECT payload FROM workouts WHERE owner_id = ? ORDER BY date DESC LIMIT 10")
        .bind(userId)
        .all<{ payload: string }>(),
      db
        .prepare("SELECT payload FROM routines WHERE owner_id = ? ORDER BY updated_at DESC LIMIT 12")
        .bind(userId)
        .all<{ payload: string }>(),
      db
        .prepare(
          "SELECT payload FROM bodyweight_documents WHERE owner_id = ? AND doc_key = 'bodyweight' LIMIT 1",
        )
        .bind(userId)
        .first<{ payload: string }>()
        .catch(() => null),
    ]);

    const workouts: Workout[] = [];
    for (const row of workoutRows.results ?? []) {
      try {
        workouts.push(JSON.parse(row.payload) as Workout);
      } catch {
        /* skip malformed row */
      }
    }

    const routines: Routine[] = [];
    for (const row of routineRows.results ?? []) {
      try {
        routines.push(JSON.parse(row.payload) as Routine);
      } catch {
        /* skip malformed row */
      }
    }

    let latestBodyweight: number | null = account.bodyMassKg ?? null;
    if (weightRow?.payload) {
      try {
        const parsed = JSON.parse(weightRow.payload) as {
          entries?: Array<{ kg?: number; valueKg?: number; date?: string }>;
          kg?: number;
        };
        if (Array.isArray(parsed.entries) && parsed.entries.length > 0) {
          const last = [...parsed.entries]
            .filter((e) => typeof (e.kg ?? e.valueKg) === "number" && (e.kg ?? e.valueKg)! > 0)
            .sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")))[0];
          const val = last?.kg ?? last?.valueKg;
          if (typeof val === "number" && val > 0) latestBodyweight = val;
        } else if (typeof parsed.kg === "number" && parsed.kg > 0) {
          latestBodyweight = parsed.kg;
        }
      } catch {
        /* fallback to profile mass */
      }
    }

    const lines: string[] = [
      "Контекст атлета из журнала «Тяга» (фактические данные аккаунта, не выдумывай отсутствующие записи):",
      `- Имя: ${account.displayName || "Атлет"}`,
      `- Вес тела: ${latestBodyweight ? `${fmt(latestBodyweight)} кг` : "не указан"}`,
      `- Программ в журнале: ${routines.length}${routines.length ? ` (${routines.slice(0, 6).map((r) => r.name).join(", ")})` : ""}`,
      `- Последних тренировок загружено: ${workouts.length}`,
    ];

    if (workouts.length > 0) {
      lines.push("- Последние тренировки:");
      for (const w of workouts.slice(0, 8)) {
        const sets = workingSets([w]);
        const exSummary = w.exercises
          .slice(0, 5)
          .map((ex) => {
            const best = ex.sets
              .filter((s) => !s.warmup && s.done && (s.weight > 0 || s.reps > 0))
              .sort((a, b) => b.weight * (1 + b.reps / 30) - a.weight * (1 + a.reps / 30))[0];
            const bestStr = best
              ? best.weight > 0
                ? `${fmt(best.weight)}×${best.reps}${best.rir != null ? ` @RIR${best.rir}` : ""}`
                : `${best.reps} повт.`
              : `${ex.sets.length} подх.`;
            return `${entryName(ex)} (${bestStr})`;
          })
          .join("; ");
        lines.push(`  • ${w.date} · ${w.name} (${sets} раб. подх.): ${exSummary}`);
      }
    } else {
      lines.push("- История тренировок пока пуста: опирайся на запрос пользователя и стандартные ориентиры.");
    }

    return lines.join("\n");
  } catch {
    return "Контекст атлета временно недоступен; отвечай по данным из вопроса пользователя.";
  }
}

export async function handleOpenUiCoach(
  request: Request,
  env: Env,
  url: URL,
  userId: string,
  activeAccount: AccountProfile,
  readJson: () => Promise<unknown>,
): Promise<Response> {
  const model = resolveOpenUiModel(env);
  const apiKey = env.THESYS_API_KEY?.trim();

  if (url.pathname === "/api/ai-coach/status" && request.method === "GET") {
    return json({
      configured: Boolean(apiKey),
      model,
      isFreeModel: model.endsWith("-free"),
    });
  }

  if (url.pathname !== "/api/ai-coach/chat" || request.method !== "POST") {
    return json({ error: "Не найдено" }, 404);
  }

  if (!apiKey) {
    return json(
      {
        error: {
          type: "invalid_api_key",
          message:
            "Ключ OpenUI Gateway (THESYS_API_KEY) не настроен на сервере. Добавьте THESYS_API_KEY в tyaga-api/.dev.vars или секреты Worker.",
        },
      },
      503,
    );
  }

  const messages = parseChatMessages(await readJson());
  const athleteContext = await buildAthleteContext(env.DB, userId, activeAccount);
  const systemContent = `${baseSystemPrompt()}\n\n${athleteContext}`;
  const endpoint = `${resolveGatewayBaseUrl(env)}/chat/completions`;

  let upstream: Response;
  try {
    upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "system", content: systemContent }, ...messages],
        stream: true,
      }),
      signal: request.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return new Response(null, { status: 499 });
    }
    return json(
      {
        error: {
          type: "api_error",
          message: "Не удалось связаться с OpenUI Gateway. Попробуйте повторить запрос.",
        },
      },
      502,
    );
  }

  if (!upstream.ok || !upstream.body) {
    let errorPayload: Record<string, unknown> = {
      error: {
        type: "api_error",
        message: `OpenUI Gateway вернул статус ${upstream.status}`,
      },
    };
    try {
      const parsed = (await upstream.json()) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        errorPayload = parsed;
      }
    } catch {
      /* keep structured fallback */
    }
    return json(errorPayload, upstream.status || 502);
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
