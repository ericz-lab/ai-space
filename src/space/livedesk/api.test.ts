import { afterEach, describe, expect, test } from "bun:test";
import { terminalWebSocket } from "../terminal/api.ts";
import { createLivedeskRoutes, ledgerRow, LivedeskService, type RealtimeChoice } from "./api.ts";
import { loadLivedeskConfig } from "./config.ts";
import type { LiveHost, SessionRow } from "./session.ts";
import type { RealtimeAdapter, RealtimeSession } from "./types.ts";

const quietModel: RealtimeSession = { sendAudio() {}, sendFrame() {}, sendImage() {}, sendText() {}, sendToolResult() {}, close() {} };
const adapter: RealtimeAdapter = { open: async () => quietModel };
const host = (): LiveHost => ({
  width: 100, height: 100, input: true, inputWhy: undefined, ax: false, targetedInput: false,
  onFrame() {}, onUserInput() {}, onClosed() {},
  screenshot: async () => ({ jpeg: new Uint8Array(1), width: 100, height: 100 }),
  send() {}, frontmostApp: async () => ({ app: "x" }),
  axSnapshot: async () => ({ id: "s1", app: "x", complete: true, refCount: 0, tree: { role: "window" } }),
  axAct: async () => {}, axFocused: async () => null, close() {},
  openApp: async () => ({ app: "x", pid: 1, launched: false, windows: 1 }), windowAt: async () => null, axFocusedIn: async () => null,
  axPressAt: async () => ({ role: "button", action: "press" }),
  axFindNamed: async () => ({ role: "button", distance: 0 }),
  inputBy: async (road) => ({ rung: road }),
  deskActions: [], desk: async () => ({ changed: false }),
  appWindows: async () => [], windowShot: async () => ({ jpeg: new Uint8Array(1), width: 10, height: 10 }),
  axPressIn: async () => ({ role: "button", action: "press" }), axScrollIn: async () => ({ how: "reveal", role: "group" }),
  axTypeIn: async () => ({ how: "value", role: "textField", readBack: { length: 0, equals: true } }),
  frontBegin: async () => ({ token: "", raiseMs: 0, how: "", waitedMs: 0, prev: "", desktop: false }),
  frontEnd: async () => ({ restored: true, frontMs: 0, raiseMs: 0, backMs: 0, heldMs: 0 }),
});

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

function serve(o: { on?: boolean; local?: boolean; model?: RealtimeChoice; missing?: string[] } = {}) {
  const rows: SessionRow[] = [];
  const traces: { id: string; lines: string[]; closed: boolean }[] = [];
  const service = new LivedeskService({
    config: loadLivedeskConfig({ SPACE_LIVEDESK: o.on === false ? "0" : "1" }).config,
    resolveModel: () => o.model ?? { adapter, model: "gem/live" },
    openHost: async () => host(),
    tools: () => ({ voice: [], operator: [] }),
    probe: async () => o.missing ?? [],
    record: (r) => rows.push(r),
    log: () => {},
    trace: (id) => {
      const t = { id, lines: [] as string[], closed: false };
      traces.push(t);
      return { write: (l) => t.lines.push(l), close: () => (t.closed = true) };
    },
  });
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createLivedeskRoutes({ service, localViewer: () => o.local !== false }) as never, websocket: terminalWebSocket, fetch: () => new Response("404", { status: 404 }) });
  return { service, rows, traces, url: `ws://127.0.0.1:${server.port}/api/livedesk/live`, http: `http://127.0.0.1:${server.port}` };
}

/** Opens the socket and collects its JSON events until it closes or `until` matches. */
function connect(url: string, opts: { start?: boolean; until?: (m: { type: string }) => boolean } = {}) {
  const ws = new WebSocket(url);
  const events: { type: string; code?: string; state?: string }[] = [];
  const done = new Promise<{ events: typeof events; code: number }>((resolve) => {
    ws.onopen = () => {
      if (opts.start) ws.send(JSON.stringify({ type: "start" }));
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      const m = JSON.parse(e.data) as (typeof events)[number];
      events.push(m);
      if (opts.until?.(m)) resolve({ events, code: 0 });
    };
    ws.onclose = (e) => resolve({ events, code: e.code });
  });
  return { ws, done };
}

describe("GET /api/livedesk/status", () => {
  test("on, the model, nothing missing", async () => {
    const s = serve();
    const body = await (await fetch(`${s.http}/api/livedesk/status`)).json();
    expect(body).toMatchObject({ ok: true, on: true, model: "gem/live", active: false, missing: [] });
    expect(body.voice).toBeUndefined();
  });

  test("the voice in use: the cascade's chat model", async () => {
    const s = serve({ model: { adapter, model: "ds/deepseek-chat", voice: "cascade" } });
    const body = await (await fetch(`${s.http}/api/livedesk/status`)).json();
    expect(body).toMatchObject({ model: "ds/deepseek-chat", voice: "cascade", missing: [] });
  });

  test("off, no model, the host's lacks", async () => {
    const s = serve({ on: false, model: { error: "no realtime model in gateway.yaml" } });
    const body = (await (await fetch(`${s.http}/api/livedesk/status`)).json()) as { on: boolean; missing: string[] };
    expect(body.on).toBe(false);
    expect(body.missing).toEqual(["Live Desk is off (SPACE_LIVEDESK=1 turns it on)", "no realtime model in gateway.yaml"]);
    const s2 = serve({ missing: ["Accessibility is not granted"] });
    expect(((await (await fetch(`${s2.http}/api/livedesk/status`)).json()) as { missing: string[] }).missing).toEqual(["Accessibility is not granted"]);
  });
});

describe("WS /api/livedesk/live", () => {
  test("a session opens and ends with one row", async () => {
    const s = serve();
    const c = connect(s.url, { start: true, until: (m) => m.type === "state" && (m as { state?: string }).state === "listening" });
    const { events } = await c.done;
    expect(events.map((e) => e.type)).toEqual(["state", "ready", "state"]);
    expect(s.service.busy).toBe(true);
    c.ws.close();
    for (let i = 0; i < 50 && s.service.busy; i++) await Bun.sleep(10);
    expect(s.service.busy).toBe(false);
    expect(s.rows).toHaveLength(1);
    expect(s.rows[0]!.reason).toBe("client left");
    // Its trace went to the sink named for the session, and was closed with its end.
    expect(s.traces).toHaveLength(1);
    expect(s.traces[0]!.id).toMatch(/^ld/);
    expect(s.traces[0]!.closed).toBe(true);
    expect(JSON.parse(s.traces[0]!.lines.at(-1)!)).toMatchObject({ ev: "end", reason: "client left" });
  });

  test("not from this machine: local_only", async () => {
    const s = serve({ local: false });
    const { events, code } = await connect(s.url).done;
    expect(events[0]).toMatchObject({ type: "error", code: "local_only" });
    expect(code).toBe(4403);
    expect(s.service.busy).toBe(false);
  });

  test("a second session while one is open: busy", async () => {
    const s = serve();
    const first = connect(s.url, { start: true, until: (m) => m.type === "ready" });
    await first.done;
    const { events, code } = await connect(s.url).done;
    expect(events[0]).toMatchObject({ type: "error", code: "busy" });
    expect(code).toBe(4409);
    first.ws.close();
  });

  test("off, or no model: refused on the socket", async () => {
    const off = serve({ on: false });
    expect((await connect(off.url).done).events[0]).toMatchObject({ code: "unavailable" });
    const none = serve({ model: { error: "no realtime model" } });
    expect((await connect(none.url).done).events[0]).toMatchObject({ code: "no_model" });
  });

  test("another site's page is refused before the upgrade", async () => {
    const s = serve();
    const r = await fetch(`${s.http}/api/livedesk/live`, { headers: { origin: "https://evil.example", upgrade: "websocket" } });
    expect(r.status).toBe(403);
    const plain = await fetch(`${s.http}/api/livedesk/live`);
    expect(plain.status).toBe(426);
  });
});

describe("ledgerRow", () => {
  test("one model ledger row per session, failures with their reason, the cost at the gateway's price", () => {
    const got: Record<string, unknown>[] = [];
    const write = ledgerRow({ recordExternal: (e) => (got.push(e), {} as never) }, (m) => (m === "gem/live" ? { input: 1, output: 2 } : null));
    write({ model: "gem/live", startedAt: 1, durationMs: 60_000, ok: true, reason: "stop", audioSeconds: 41.6, typedChars: 12, usage: { inputTokens: 1_000_000, outputTokens: 500_000 } });
    write({ model: "other/live", startedAt: 1, durationMs: 1000, ok: false, reason: "quota exhausted", audioSeconds: 0, typedChars: 0 });
    expect(got[0]).toMatchObject({ app: "livedesk", tag: "live", backend: "gateway", origin: "run", ok: true, durationMs: 60_000, promptChars: 12, usage: { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 0, cacheWriteTokens: 0 }, priceBasis: [{ m: "gem/live", i: 1_000_000, o: 500_000, sec: 42 }] });
    expect(got[0]!.costUsd).toBe(2);
    const cached = ledgerRow({ recordExternal: (e) => (got.push(e), {} as never) }, () => ({ input: 1, output: 2, cacheRead: 0.1 }));
    cached({ model: "gem/live", startedAt: 1, durationMs: 1, ok: true, reason: "stop", audioSeconds: 0, typedChars: 0, usage: { inputTokens: 100_000, outputTokens: 0, cacheReadTokens: 900_000 } });
    expect(got.pop()).toMatchObject({ usage: { inputTokens: 100_000, cacheReadTokens: 900_000 }, costUsd: expect.closeTo(0.19) });
    expect(got[0]!.error).toBeUndefined();
    expect(got[1]).toMatchObject({ ok: false, error: "quota exhausted", priceBasis: [{ m: "other/live" }] });
    expect(got[1]!.usage).toBeUndefined();
    expect(got[1]!.costUsd).toBeUndefined();
  });
});

describe("a failed model", () => {
  test("rests its provider", async () => {
    const failed: string[] = [];
    const bad: RealtimeAdapter = { open: async () => { throw new Error("401 bad key"); } };
    const service = new LivedeskService({
      config: loadLivedeskConfig({ SPACE_LIVEDESK: "1" }).config,
      resolveModel: () => ({ adapter: bad, model: "gem/live", provider: "gem" }),
      openHost: async () => host(),
      tools: () => ({ voice: [], operator: [] }),
      modelFailed: (p, m) => failed.push(`${p}: ${m}`),
      log: () => {},
    });
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createLivedeskRoutes({ service, localViewer: () => true }) as never, websocket: terminalWebSocket, fetch: () => new Response("404", { status: 404 }) });
    const { events } = await connect(`ws://127.0.0.1:${server.port}/api/livedesk/live`, { start: true }).done;
    expect(events.some((e) => e.code === "unavailable")).toBe(true);
    expect(failed).toEqual(["gem: the realtime model could not be reached: 401 bad key"]);
  });
});
