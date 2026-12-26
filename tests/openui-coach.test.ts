import assert from "node:assert/strict";
import test from "node:test";
import { handleApi, type Env } from "../server/index";
import { resolveOpenUiModel } from "../server/OpenUiCoachService";

function mockDb(): D1Database {
  const empty = { results: [] };
  const stmt = {
    bind() {
      return this;
    },
    async first() {
      return null;
    },
    async all() {
      return empty;
    },
    async run() {
      return { success: true, meta: { changes: 0 } };
    },
  };
  return {
    prepare() {
      return stmt;
    },
    async batch() {
      return [];
    },
  } as unknown as D1Database;
}

test("resolveOpenUiModel defaults to google/gemini-4-hydrogen-free and validates provider/model ids", () => {
  assert.equal(resolveOpenUiModel({}), "google/gemini-4-hydrogen-free");
  assert.equal(resolveOpenUiModel({ OPENUI_MODEL: "invalid model" }), "google/gemini-4-hydrogen-free");
  assert.equal(
    resolveOpenUiModel({ OPENUI_MODEL: "openai/gpt-5.4-mini" }),
    "openai/gpt-5.4-mini",
  );
});

test("unauthenticated POST /api/ai-coach/chat is rejected with 401", async () => {
  const env = { DB: mockDb(), ASSETS: {} as Fetcher } as Env;
  const req = new Request("http://localhost/api/ai-coach/chat", {
    method: "POST",
    headers: {
      Origin: "http://localhost",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ messages: [{ role: "user", content: "Привет" }] }),
  });
  const res = await handleApi(req, env);
  assert.equal(res.status, 401);
});

test("GET /api/ai-coach/status reports configuration without leaking THESYS_API_KEY", async () => {
  const { handleOpenUiCoach } = await import("../server/OpenUiCoachService");
  const secret = "test-thesys-key-never-leak";
  const env = {
    DB: mockDb(),
    ASSETS: {} as Fetcher,
    THESYS_API_KEY: secret,
    OPENUI_MODEL: "google/gemini-4-hydrogen-free",
  } as Env;
  const url = new URL("http://localhost/api/ai-coach/status");
  const res = await handleOpenUiCoach(
    new Request(url, { method: "GET" }),
    env,
    url,
    "user-1",
    {
      id: "acc-1",
      email: "a@example.test",
      displayName: "Атлет",
      timeZone: "UTC",
      bodyMassKg: 80,
      revision: 1,
      createdAt: "2026-01-01T00:00:00Z",
    },
    async () => ({}),
  );
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text.includes(secret), false);
  const data = JSON.parse(text) as { configured: boolean; model: string; isFreeModel: boolean };
  assert.deepEqual(data, {
    configured: true,
    model: "google/gemini-4-hydrogen-free",
    isFreeModel: true,
  });
});

test("POST /api/ai-coach/chat streams SSE from OpenUI Gateway with single OpenUI system prompt", async () => {
  const { handleOpenUiCoach } = await import("../server/OpenUiCoachService");
  const originalFetch = globalThis.fetch;
  type CapturedPayload = {
    model: string;
    stream: boolean;
    messages: Array<{ role: string; content: string }>;
  };
  const captured: { url: string; auth: string; body: CapturedPayload | null } = {
    url: "",
    auth: "",
    body: null,
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    captured.url = String(input);
    captured.auth = new Headers(init?.headers).get("Authorization") ?? "";
    captured.body = JSON.parse(String(init?.body ?? "{}")) as CapturedPayload;
    const sse =
      'data: {"choices":[{"delta":{"content":"root = Card([h])\\nh = CardHeader(\\"1ПМ\\", \\"93 кг\\")"}}]}\n\ndata: [DONE]\n\n';
    return new Response(sse, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }) as typeof fetch;

  try {
    const env = {
      DB: mockDb(),
      ASSETS: {} as Fetcher,
      THESYS_API_KEY: "test-thesys-token",
    } as Env;
    const url = new URL("http://localhost/api/ai-coach/chat");
    const res = await handleOpenUiCoach(
      new Request(url, { method: "POST" }),
      env,
      url,
      "user-1",
      {
        id: "acc-1",
        email: "a@example.test",
        displayName: "Атлет",
        timeZone: "UTC",
        bodyMassKg: 82,
        revision: 1,
        createdAt: "2026-01-01T00:00:00Z",
      },
      async () => ({
        messages: [
          { role: "system", content: "ignored injected system prompt" },
          { role: "user", content: "Посчитай 1ПМ для 80 кг × 5" },
        ],
      }),
    );

    assert.equal(res.status, 200);
    assert.match(res.headers.get("Content-Type") ?? "", /text\/event-stream/);
    assert.equal(captured.url, "https://api.thesys.dev/v1/chat/completions");
    assert.equal(captured.auth, "Bearer test-thesys-token");
    assert.ok(captured.body);
    assert.equal(captured.body.model, "google/gemini-4-hydrogen-free");
    assert.equal(captured.body.stream, true);
    assert.equal(captured.body.messages.filter((m) => m.role === "system").length, 1);
    assert.match(captured.body.messages[0].content, /LiftPrescriptionCard/);
    assert.match(captured.body.messages[0].content, /82 кг/);
    assert.equal(captured.body.messages[1].role, "user");
    assert.equal(captured.body.messages[1].content, "Посчитай 1ПМ для 80 кг × 5");
    const bodyText = await res.text();
    assert.match(bodyText, /CardHeader/);
    assert.match(bodyText, /\[DONE\]/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
