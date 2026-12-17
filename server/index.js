// GET /turn: TURN 認証情報、GET /signal/{room}: y-webrtc の相手探し
import { DurableObject } from "cloudflare:workers";

const ROOM = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_TOPICS = 8;
const TURN_TTL_SECONDS = 24 * 60 * 60;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const allowed = allowedOrigin(request, url, env);

    if (request.method === "OPTIONS") {
      if (!allowed) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: cors(origin) });
    }

    if (url.pathname === "/turn" && request.method === "GET") {
      if (!allowed) return new Response("Forbidden", { status: 403 });
      return turnCredentials(env, origin);
    }

    const signal = url.pathname.match(/^\/signal\/([^/]+)$/);
    if (signal) {
      if (request.headers.get("Upgrade") !== "websocket")
        return new Response("Expected WebSocket", { status: 426 });
      // WebSocket には CORS が効かないので Origin を確かめる
      if (!allowed) return new Response("Forbidden", { status: 403 });
      if (!ROOM.test(signal[1]))
        return new Response("Bad room", { status: 400 });
      const stub = env.SIGNALING.get(env.SIGNALING.idFromName(signal[1]));
      return stub.fetch(request);
    }

    return new Response("Not found", { status: 404 });
  },
};

function allowedOrigin(request, url, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return request.headers.get("Sec-Fetch-Site") === "same-origin";
  if (origin === url.origin) return true;
  return (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .includes(origin);
}

function cors(origin) {
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET",
    Vary: "Origin",
  };
}

async function turnCredentials(env, origin) {
  const headers = {
    ...cors(origin),
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  };
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN)
    return Response.json({ iceServers: [] }, { headers });

  const res = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
    },
  );
  if (!res.ok)
    return Response.json(
      { error: "TURN credentials unavailable" },
      { status: 502, headers },
    );
  const { iceServers = [] } = await res.json();
  // ブラウザーは 53 番ポートを拒否する
  const usable = iceServers
    .map((server) => ({
      ...server,
      urls: [server.urls].flat().filter((u) => !/:53(\?|$)/.test(u)),
    }))
    .filter((server) => server.urls.length > 0);
  return Response.json({ iceServers: usable }, { headers });
}

// y-webrtc/bin/server.js と同じプロトコル
export class SignalingRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'),
    );
  }

  async fetch() {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ topics: [] });
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > MAX_MESSAGE_BYTES) {
      ws.close(1009, "Message too big");
      return;
    }
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!message || typeof message.type !== "string") return;

    const state = ws.deserializeAttachment() ?? { topics: [] };
    switch (message.type) {
      case "subscribe": {
        const topics = new Set(state.topics);
        for (const topic of [message.topics ?? []].flat())
          if (typeof topic === "string" && topic.length <= 200)
            topics.add(topic);
        state.topics = [...topics].slice(0, MAX_TOPICS);
        ws.serializeAttachment(state);
        break;
      }
      case "unsubscribe": {
        const remove = new Set([message.topics ?? []].flat());
        state.topics = state.topics.filter((t) => !remove.has(t));
        ws.serializeAttachment(state);
        break;
      }
      case "publish": {
        if (typeof message.topic !== "string") return;
        const receivers = this.ctx
          .getWebSockets()
          .filter((peer) =>
            peer.deserializeAttachment()?.topics?.includes(message.topic),
          );
        const out = JSON.stringify({ ...message, clients: receivers.length });
        for (const peer of receivers) {
          try {
            peer.send(out);
          } catch {}
        }
        break;
      }
      case "ping":
        ws.send('{"type":"pong"}');
        break;
    }
  }

  webSocketClose(ws, code) {
    try {
      ws.close(code === 1005 ? 1000 : code);
    } catch {}
  }
}
