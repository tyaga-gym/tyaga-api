// UserSyncCoordinator — Durable Object using Cloudflare WebSocket Hibernation API.
// Zero setTimeout/setInterval timers; idle memory billing drops to zero after ~10s.
// Provides:
//   - GET  /ws         -> WebSocket upgrade for live nutrition sync notifications
//   - POST /notify     -> Broadcasts tiny {"t":"dirty","seq":...,"d":...} frame
//   - POST /revoke     -> Force-closes all open sockets (code 4001) on logout/unlink
//   - POST /rate-limit -> Transactional sliding-window counter (6-digit code guard)

export class UserSyncCoordinator {
  constructor(private readonly state: DurableObjectState) {
    if (
      typeof WebSocketRequestResponsePair !== "undefined" &&
      typeof this.state.setWebSocketAutoResponse === "function"
    ) {
      this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const epoch = url.searchParams.get("epoch") ?? "1";
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.state.acceptWebSocket(server, [`epoch:${epoch}`]);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.method === "POST" && url.pathname === "/notify") {
      const body = (await request.json().catch(() => ({}))) as { seq?: number; domain?: string };
      const payload = JSON.stringify({
        t: "dirty",
        seq: Number(body.seq ?? 0),
        d: String(body.domain ?? "nutrition"),
      });
      const sockets = this.state.getWebSockets();
      let sent = 0;
      for (const ws of sockets) {
        try {
          ws.send(payload);
          sent++;
        } catch {
          try {
            ws.close(1011, "send_failed");
          } catch {
            // already closed
          }
        }
      }
      return new Response(JSON.stringify({ ok: true, sent }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "POST" && url.pathname === "/revoke") {
      const sockets = this.state.getWebSockets();
      let closed = 0;
      for (const ws of sockets) {
        try {
          ws.close(4001, "session_revoked");
          closed++;
        } catch {
          // already closed
        }
      }
      return new Response(JSON.stringify({ ok: true, closed }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "POST" && url.pathname === "/rate-limit") {
      const body = (await request.json().catch(() => ({}))) as {
        key?: string;
        limit?: number;
        windowMs?: number;
        increment?: boolean;
      };
      const key = `rl:${String(body.key ?? "default").slice(0, 120)}`;
      const limit = Math.max(1, Number(body.limit ?? 5));
      const windowMs = Math.max(1000, Number(body.windowMs ?? 900_000));
      const increment = body.increment !== false;
      const now = Date.now();

      const result = await this.state.storage.transaction(async (storage) => {
        const cur = await storage.get<{ count: number; windowStart: number }>(key);
        const expired = !cur || now - cur.windowStart >= windowMs;
        const count = expired ? 0 : cur.count;
        if (count >= limit) {
          return { allowed: false, count, retryAfterMs: expired ? 0 : windowMs - (now - cur.windowStart) };
        }
        const nextCount = increment ? count + 1 : count;
        const nextStart = expired ? now : cur.windowStart;
        if (increment) {
          await storage.put(key, { count: nextCount, windowStart: nextStart });
        }
        return { allowed: true, count: nextCount, retryAfterMs: 0 };
      });

      return new Response(JSON.stringify(result), {
        status: result.allowed ? 200 : 429,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response("Not Found", { status: 404 });
  }

  async webSocketMessage(_ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") {
      try {
        _ws.send("pong");
      } catch {
        // ignored
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "ws_error");
    } catch {
      // already closed
    }
  }
}
