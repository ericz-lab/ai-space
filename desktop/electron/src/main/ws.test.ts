/**
 * The panel's WebSockets end to end without Electron: the page's stand-in (src/renderer/panel/
 * ws-shim.ts) talks to the bridge (ws-bridge.ts) as the scheme handler would pass it its requests,
 * and the bridge opens the socket on the fake Space (dev/fake-space.ts) with Bun's WebSocket. The
 * run in the window is the driven flow `--drive=terminal` / `--drive=voice` (dev/screenshots.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import { socketClass } from "../renderer/panel/ws-shim.ts";
import { decodeFrames, encodeFrames, FrameReader, jsonFrame, Kind, ownSocketPath, textFrame } from "../shared/ws-wire.ts";
import { spaceSocketUrl } from "./space-socket.ts";
import { type BridgeSpace, type Connect, SocketBridge, type SocketLike } from "./ws-bridge.ts";

let fake: FakeSpace;
beforeAll(() => {
  fake = startFakeSpace();
});
afterAll(() => fake.stop());

const HOST = "space-5f0e8c2a";
const UA = "Mozilla/5.0 test AISpaceDesktop/0.0.1";

/** The page of one Space's panel: its stand-in WebSocket, whose requests the bridge answers as the scheme handler passes them. */
function page(bridge: SocketBridge, sp: Partial<BridgeSpace> = {}, host = HOST) {
  const space: BridgeSpace = { connId: host.slice(6), space: fake.url, cookies: async () => "", userAgent: UA, ...sp };
  const fetchImpl = (async (input: string, init: RequestInit = {}) => {
    const { signal, ...rest } = init;
    const res = await bridge.handle(new Request(`http://${host}${input}`, rest), space);
    if (!res.body) return res;
    // As the scheme does: a request the page aborts lets go of its stream.
    const reader = res.body.getReader();
    let out: ReadableStreamDefaultController<Uint8Array>;
    signal?.addEventListener("abort", () => {
      void reader.cancel().catch(() => {});
      try {
        out.error(new DOMException("aborted", "AbortError"));
      } catch {}
    });
    const body = new ReadableStream<Uint8Array>({
      start: (c) => void (out = c),
      pull: async (c) => {
        const r = await reader.read().catch(() => ({ done: true as const, value: undefined }));
        if (r.done) c.close();
        else c.enqueue(r.value);
      },
      cancel: () => reader.cancel(),
    });
    return new Response(body, { status: res.status, headers: res.headers });
  }) as unknown as typeof fetch;
  return socketClass({ location: { href: `aispace-ui://${host}/`, host }, fetch: fetchImpl, NativeWebSocket: WebSocket, pingMs: 50 });
}

const until = async (ok: () => boolean, ms = 3000) => {
  for (let t = 0; t < ms && !ok(); t += 10) await Bun.sleep(10);
  return ok();
};

type Seen = { open: boolean; messages: unknown[]; errors: number; close?: { code: number; reason: string; wasClean: boolean } };
function watch(ws: WebSocket): Seen {
  const s: Seen = { open: false, messages: [], errors: 0 };
  ws.onopen = () => (s.open = true);
  ws.onmessage = (e) => s.messages.push(e.data);
  ws.onerror = () => s.errors++;
  ws.addEventListener("close", (e) => (s.close = { code: e.code, reason: e.reason, wasClean: e.wasClean }));
  return s;
}

const ticket = async () => ((await (await fetch(`${fake.url}/api/terminal/sessions`, { method: "POST", headers: { origin: fake.url }, body: "{}" })).json()) as { ticket: string }).ticket;

describe("the wire", () => {
  test("frames survive any split into chunks", () => {
    const frames = [textFrame(Kind.Text, "héllo"), { kind: Kind.Binary, data: new Uint8Array([0, 1, 2, 255]) }, jsonFrame(Kind.Close, { code: 4000, reason: "x" })];
    const bytes = encodeFrames(frames);
    expect(decodeFrames(bytes)).toEqual(frames);
    const r = new FrameReader();
    const got = [];
    for (let i = 0; i < bytes.length; i += 3) got.push(...r.push(bytes.slice(i, i + 3)));
    expect(got).toEqual(frames);
    expect(decodeFrames(bytes.slice(0, -1))).toBeUndefined();
  });

  test("only a socket to the page's own host is the client's", () => {
    const p = { href: `aispace-ui://${HOST}/`, host: HOST };
    // What the terminal builds (`ws://${location.host}…`) and what voice input ends with (a ws: protocol cannot be set on the scheme's URL).
    expect(ownSocketPath(`ws://${HOST}/api/terminal/ws?ticket=a`, p)).toBe("/api/terminal/ws?ticket=a");
    expect(ownSocketPath(`aispace-ui://${HOST}/api/speech/live`, p)).toBe("/api/speech/live");
    expect(ownSocketPath(`wss://${HOST}/x`, p)).toBe("/x");
    expect(ownSocketPath("/rel?q=1", p)).toBe("/rel?q=1");
    expect(ownSocketPath("wss://example.com/x", p)).toBeUndefined();
    expect(ownSocketPath("ws://space-other/x", p)).toBeUndefined();
    expect(spaceSocketUrl("https://space.example.com/", "/api/speech/live")).toBe("wss://space.example.com/api/speech/live");
    expect(spaceSocketUrl("http://127.0.0.1:8790", "/a?b")).toBe("ws://127.0.0.1:8790/a?b");
  });
});

describe("the panel's sockets", () => {
  test("terminal: binary and text round trips, as the Space's own page would open it", async () => {
    fake.setMode("ready");
    const bridge = new SocketBridge();
    const { DesktopWebSocket } = page(bridge);
    const ws = new DesktopWebSocket(`ws://${HOST}/api/terminal/ws?ticket=${await ticket()}`);
    ws.binaryType = "arraybuffer";
    const s = watch(ws as unknown as WebSocket);
    expect(ws.readyState).toBe(DesktopWebSocket.CONNECTING);
    expect(() => ws.send("too soon")).toThrow();
    expect(await until(() => s.open)).toBe(true);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.send(new Uint8Array([108, 115, 13]));
    ws.send("hello");
    ws.send(new Uint8Array(70_000).fill(7).buffer);
    expect(ws.bufferedAmount).toBeGreaterThan(70_000);
    expect(await until(() => s.messages.length === 3)).toBe(true);
    expect(new Uint8Array(s.messages[0] as ArrayBuffer)).toEqual(new Uint8Array([108, 115, 13]));
    expect(s.messages[1]).toBe("text:hello");
    expect((s.messages[2] as ArrayBuffer).byteLength).toBe(70_000);
    expect(await until(() => ws.bufferedAmount === 0)).toBe(true);
    const hit = fake.sockets.at(-1)!;
    // The Space's rule (sameOrigin): the socket carries the Space's own origin; and the client's user agent.
    expect(hit.origin).toBe(fake.url);
    expect(hit.ua).toBe(UA);
    // The Space closes with its code and reason.
    ws.send("close:4321:bye");
    expect(await until(() => !!s.close)).toBe(true);
    expect(s.close).toMatchObject({ code: 4321, reason: "bye" });
    expect(ws.readyState).toBe(WebSocket.CLOSED);
    expect(bridge.count).toBe(0);
  });

  test("binary arrives as a Blob by default; the page's close reaches the Space with its code", async () => {
    const bridge = new SocketBridge();
    const { DesktopWebSocket } = page(bridge);
    const ws = new DesktopWebSocket(`ws://${HOST}/api/terminal/ws?ticket=${await ticket()}`);
    const s = watch(ws as unknown as WebSocket);
    await until(() => s.open);
    ws.send(new Blob([new Uint8Array([1, 2, 3])]));
    expect(await until(() => s.messages.length === 1)).toBe(true);
    expect(s.messages[0]).toBeInstanceOf(Blob);
    expect(new Uint8Array(await (s.messages[0] as Blob).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(() => ws.close(1001)).toThrow();
    const hit = fake.sockets.at(-1)!;
    ws.close(4000, "tab closed");
    expect(ws.readyState).toBe(WebSocket.CLOSING);
    expect(await until(() => !!s.close)).toBe(true);
    expect(s.close?.code).toBe(4000);
    expect(await until(() => !!hit.closed)).toBe(true);
    expect(hit.closed).toEqual({ code: 4000, reason: "tab closed" });
  });

  test("voice input: start, audio, stop; the transcript comes back", async () => {
    const bridge = new SocketBridge();
    const { DesktopWebSocket } = page(bridge);
    // voice.ts: new URL("/api/speech/live", location.href) with its protocol set to ws:, which the scheme's URL keeps.
    const ws = new DesktopWebSocket(new URL("/api/speech/live", `aispace-ui://${HOST}/`));
    const s = watch(ws as unknown as WebSocket);
    ws.onopen = () => ws.send(JSON.stringify({ type: "start", format: "pcm_s16le", sample_rate: 16000, channels: 1 }));
    expect(await until(() => s.messages.includes('{"type":"ready"}'))).toBe(true);
    for (let i = 0; i < 3; i++) ws.send(new Int16Array(1600).buffer);
    ws.send(JSON.stringify({ type: "stop" }));
    expect(await until(() => !!s.close)).toBe(true);
    expect(s.messages.map((m) => JSON.parse(m as string).type)).toEqual(["ready", "final", "done"]);
    expect(JSON.parse(s.messages[1] as string).text).toBe("Heard 9600 bytes from the desktop");
    expect(s.close).toMatchObject({ code: 1000, reason: "done" });
  });

  test("behind an access layer the socket carries that Space session's cookies; without them it fails and the client looks again", async () => {
    fake.setMode("access");
    try {
      let failed = 0;
      const bridge = new SocketBridge();
      const signedOut = page(bridge, { onFailed: () => failed++ });
      const a = new signedOut.DesktopWebSocket(`ws://${HOST}/api/speech/live`);
      const sa = watch(a as unknown as WebSocket);
      expect(await until(() => !!sa.close)).toBe(true);
      expect(sa.open).toBe(false);
      expect(sa.errors).toBe(1);
      expect(sa.close).toEqual({ code: 1006, reason: "", wasClean: false });
      expect(failed).toBe(1);
      let asked = "";
      const signedIn = page(bridge, { cookies: async (url) => ((asked = url), "fake_access=ok") });
      const b = new signedIn.DesktopWebSocket(`ws://${HOST}/api/speech/live`);
      const sb = watch(b as unknown as WebSocket);
      expect(await until(() => sb.open)).toBe(true);
      expect(asked).toBe(`${fake.url}/api/speech/live`);
      expect(fake.sockets.at(-1)!.cookie).toBe(true);
      b.close();
      await until(() => !!sb.close);
    } finally {
      fake.setMode("ready");
    }
  });

  test("the Space refuses a socket from another origin (why the bridge sends the Space's)", async () => {
    const ws = new WebSocket(`${fake.url.replace("http", "ws")}/api/speech/live`, { headers: { Origin: `aispace-ui://${HOST}` } } as unknown as string[]);
    const s = watch(ws);
    expect(await until(() => !!s.close)).toBe(true);
    expect(s.open).toBe(false);
  });

  test("a socket is its Space's: another Space's page cannot send on it", async () => {
    const bridge = new SocketBridge();
    const { DesktopWebSocket } = page(bridge);
    const ws = new DesktopWebSocket(`ws://${HOST}/api/terminal/ws?ticket=${await ticket()}`);
    const s = watch(ws as unknown as WebSocket);
    await until(() => s.open);
    const id = (ws as unknown as { id: string }).id;
    const other: BridgeSpace = { connId: "a1b2c3d4", space: fake.url, cookies: async () => "", userAgent: UA };
    const r = await bridge.handle(new Request(`http://space-a1b2c3d4/_desktop/ws/${id}`, { method: "POST", body: encodeFrames([textFrame(Kind.Text, "x")]) as Uint8Array<ArrayBuffer> }), other);
    expect(r.status).toBe(404);
    expect((await bridge.handle(new Request(`http://${HOST}/_desktop/ws/nope`, { method: "POST", body: new Uint8Array(0) }), { ...other, connId: HOST.slice(6) })).status).toBe(404);
    expect((await bridge.handle(new Request(`http://${HOST}/_desktop/ws`, { method: "POST", body: JSON.stringify({ url: "wss://evil.example/x" }) }), { ...other, connId: HOST.slice(6) })).status).toBe(400);
    ws.close();
  });

  test("a socket to another site is the browser's own", () => {
    const { DesktopWebSocket } = page(new SocketBridge());
    const ws = new DesktopWebSocket("ws://127.0.0.1:1/elsewhere");
    expect(ws).toBeInstanceOf(WebSocket);
    expect(ws instanceof DesktopWebSocket).toBe(true);
    ws.onerror = () => {};
    ws.close();
  });

  test("cleanup: the page going away, a quiet page, a Space signed out", async () => {
    const t0 = Date.now();
    let clock = t0;
    const bridge = new SocketBridge({ idleMs: 1000, now: () => clock });
    const p = page(bridge);
    const open = async () => {
      const ws = new p.DesktopWebSocket(`ws://${HOST}/api/terminal/ws?ticket=${await ticket()}`);
      const s = watch(ws as unknown as WebSocket);
      await until(() => s.open);
      return { ws, s, hit: fake.sockets.at(-1)! };
    };
    // The page goes away (pagehide): its streams are let go and the Space's sockets close.
    const a = await open();
    expect(bridge.count).toBe(1);
    p.abandonAll();
    expect(await until(() => !!a.hit.closed)).toBe(true);
    expect(bridge.count).toBe(0);
    // A page that went quiet (no ping for idleMs) is closed.
    const b = await open();
    clock += 500;
    bridge.reap();
    expect(bridge.count).toBe(1);
    clock += 60_000;
    bridge.reap();
    expect(await until(() => !!b.s.close)).toBe(true);
    expect(await until(() => !!b.hit.closed)).toBe(true);
    // Sign Out / removal of the Space.
    const c = await open();
    bridge.closeSpace(HOST.slice(6).toUpperCase());
    expect(await until(() => !!c.s.close)).toBe(true);
    expect(c.s.close?.code).toBe(1001);
    expect(await until(() => !!c.hit.closed)).toBe(true);
    expect(bridge.count).toBe(0);
  });

  test("backpressure: a send is answered once the Space's socket has room", async () => {
    const sock = { readyState: 0, bufferedAmount: 0, protocol: "", extensions: "", binaryType: "", sent: [] as unknown[] } as unknown as SocketLike & { sent: unknown[]; readyState: number; bufferedAmount: number };
    sock.send = (d) => void sock.sent.push(d);
    sock.close = () => {};
    const connect: Connect = () => sock;
    const bridge = new SocketBridge({ connect, maxBuffered: 100 });
    const { DesktopWebSocket } = page(bridge);
    const ws = new DesktopWebSocket(`ws://${HOST}/x`);
    const s = watch(ws as unknown as WebSocket);
    await Bun.sleep(20);
    sock.readyState = 1;
    sock.onopen?.({});
    expect(await until(() => s.open)).toBe(true);
    sock.bufferedAmount = 10_000;
    ws.send(new Uint8Array(500));
    await Bun.sleep(100);
    expect(sock.sent.length).toBe(1);
    // Still held by the Space's socket: the page's bufferedAmount holds too.
    expect(ws.bufferedAmount).toBe(500);
    sock.bufferedAmount = 0;
    expect(await until(() => ws.bufferedAmount === 0)).toBe(true);
    sock.onclose?.({ code: 1000, reason: "", wasClean: true });
    expect(await until(() => !!s.close)).toBe(true);
  });
});
