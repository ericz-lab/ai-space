import { type Fields, bodyFields, fieldsOrNull } from "../decode.ts";
import { CONTROL, DATA, type Frame, decodeFrame, encodeFrame, headerOf } from "./feishu-frame.ts";

/**
 * A stand-in Feishu for the tests, by its documents as of 2026-12-29: the address of the long connection, the connection
 * with its frames, the access token and the message route. No real app was asked.
 */

export type Sent = { user: string; type: string; text: string; uuid: string; token: string };
type Socket = Bun.ServerWebSocket<{ n: number }>;

export function fakeFeishu(o: { appId: string; appSecret: string; port?: number }) {
  const sockets = new Set<Socket>();
  const acks: { id: string; code: unknown; headers: Frame["headers"] }[] = [];
  const sent: Sent[] = [];
  const state = {
    /** The endpoint's code; 0 lets the app in. */
    endpoint: 0,
    asked: 0,
    pings: 0,
    tokens: 0,
    config: { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 0.05, ReconnectNonce: 0.05 },
    /** Answers to give before the ordinary ones to a message sent. */
    answers: [] as { status: number; body: Fields; headers?: Record<string, string> }[],
    /** The same for the token. */
    tokenAnswers: [] as { status: number; body: Fields }[],
    tokensAsked: 0,
  };
  let seq = 0;
  const server: Bun.Server<{ n: number }> = Bun.serve<{ n: number }>({
    port: o.port ?? 0, hostname: "127.0.0.1",
    routes: {
      "/callback/ws/endpoint": {
        POST: async (req: Request) => {
          state.asked++;
          const b = await bodyFields(req);
          if (b?.AppID !== o.appId || b.AppSecret !== o.appSecret) return Response.json({ code: 514, msg: "app secret is wrong" });
          if (state.endpoint) return Response.json({ code: state.endpoint, msg: "no" });
          return Response.json({ code: 0, msg: "ok", data: { URL: `ws://127.0.0.1:${server.port}/ws?device_id=d&service_id=7`, ClientConfig: state.config } });
        },
      },
      "/oauth/v3/token": {
        POST: async (req: Request) => {
          state.tokensAsked++;
          const first = state.tokenAnswers.shift();
          if (first) return Response.json(first.body, { status: first.status });
          const f = new URLSearchParams(await req.text());
          if (f.get("grant_type") !== "client_credentials" || f.get("client_id") !== o.appId || f.get("client_secret") !== o.appSecret) return Response.json({ code: 20002, error: "invalid_client", error_description: "wrong" }, { status: 400 });
          return Response.json({ code: 0, access_token: `t-${++state.tokens}`, expires_in: 7200, token_type: "Bearer" });
        },
      },
      "/open-apis/im/v1/messages": {
        POST: async (req: Request) => {
          const first = state.answers.shift();
          if (first) return Response.json(first.body, { status: first.status, ...(first.headers ? { headers: first.headers } : {}) });
          const b = (await bodyFields(req)) ?? {};
          const type = String(b.msg_type), uuid = String(b.uuid);
          // The same uuid within the hour is the same message.
          if (!sent.some((s) => s.uuid === uuid)) sent.push({ user: String(b.receive_id), type, text: wordsOf(type, String(b.content)), uuid, token: req.headers.get("authorization") ?? "" });
          return Response.json({ code: 0, msg: "success", data: { message_id: `om_${uuid}` } });
        },
      },
      "/ws": (req: Request, srv: Bun.Server<{ n: number }>) => (srv.upgrade(req, { data: { n: 0 } }) ? undefined : new Response("no", { status: 400 })),
    },
    websocket: {
      open: (ws) => void sockets.add(ws),
      close: (ws) => void sockets.delete(ws),
      message: (ws, data) => {
        if (typeof data === "string") return;
        const f = decodeFrame(new Uint8Array(data));
        if (f.method === CONTROL) {
          state.pings++;
          ws.send(encodeFrame({ ...f, headers: [["type", "pong"]], payload: bytes(JSON.stringify(state.config)) }));
        } else acks.push({ id: headerOf(f, "message_id") ?? "", code: fieldsOrNull(JSON.parse(new TextDecoder().decode(f.payload)))?.code, headers: f.headers });
      },
    },
  });
  /** An event as frames, in `parts` pieces sent in the order given. */
  const push = (event: unknown, opts: { parts?: number; order?: number[]; id?: string } = {}) => {
    const all = bytes(typeof event === "string" ? event : JSON.stringify(event));
    const sum = opts.parts ?? 1, id = opts.id ?? `f${++seq}`, size = Math.ceil(all.length / sum);
    for (const n of opts.order ?? Array.from({ length: sum }, (_, i) => i)) {
      const f: Frame = { seq: BigInt(++seq), log: 9n, service: 7, method: DATA, headers: [["type", "event"], ["message_id", id], ["sum", String(sum)], ["seq", String(n)], ["trace_id", "t"]], payload: all.slice(n * size, (n + 1) * size) };
      for (const ws of sockets) ws.send(encodeFrame(f));
    }
    return id;
  };
  return {
    url: `http://127.0.0.1:${server.port}`, sockets, acks, sent, state, push,
    /** The people's words so far. */
    texts: (user: string) => sent.filter((s) => s.user === user).map((s) => s.text),
    drop: () => { for (const ws of sockets) ws.close(1011, "bye"); },
    stop: () => server.stop(true),
  };
}

const bytes = (s: string) => new TextEncoder().encode(s);

function wordsOf(type: string, content: string): string {
  const c = fieldsOrNull(JSON.parse(content)) ?? {};
  if (type === "text") return String(c.text);
  const lines = fieldsOrNull(c.zh_cn)?.content;
  const node: unknown = Array.isArray(lines) && Array.isArray(lines[0]) ? lines[0][0] : null;
  return String(fieldsOrNull(node)?.text);
}

/** A message as Feishu's `im.message.receive_v1` tells it. */
export function received(p: { id: string; user: string; app: string; text?: string; type?: string; content?: string; chat?: string; sender?: string; tenant?: string; mentions?: unknown[] }) {
  const tenant = p.tenant ?? "ten";
  return {
    schema: "2.0", header: { event_id: `e-${p.id}`, event_type: "im.message.receive_v1", create_time: "1", token: "", app_id: p.app, tenant_key: tenant },
    event: {
      sender: { sender_id: { union_id: "on_x", user_id: "", open_id: p.user }, sender_type: p.sender ?? "user", tenant_key: tenant },
      message: { message_id: p.id, create_time: "1", chat_id: `oc_${p.user}`, chat_type: p.chat ?? "p2p", message_type: p.type ?? "text", content: p.content ?? JSON.stringify({ text: p.text ?? "" }), ...(p.mentions ? { mentions: p.mentions } : {}) },
    },
  };
}
