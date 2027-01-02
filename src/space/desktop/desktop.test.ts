import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PeerHub } from "../peers/hub.ts";
import { createPeerServeRoutes } from "../peers/serve.ts";
import { terminalWebSocket } from "../terminal/api.ts";
import { DESKTOP_PASSPHRASE_HEADER, createDesktopRoutes } from "./api.ts";
import type { HostProbe } from "./helper.ts";
import { type DesktopConfig, loadDesktopConfig, parseBitrate } from "./config.ts";
import { KIND_PICTURE, KIND_VIDEO, Reassembler, chunkFrame, codecFromAnnexB, decodeFrame, encodeFrame } from "./protocol.ts";
import type { ScreenLock } from "./screen-lock.ts";
import { DesktopService, type DesktopServiceOptions, REASON_TOO_LARGE, boundSources, cursorEvent } from "./service.ts";
import { DesktopStore } from "./store.ts";

// The routes a browser uses, with a fake host helper (fake_helper.ts) in place of the screen, then through a hub.

const FAKE = [process.execPath, join(import.meta.dir, "fake_helper.ts")];
// No relock grace here: a socket closed without `bye` locks at once, as every close did before the grace; the grace has its own tests.
const CONFIG: DesktopConfig = { enabled: true, modes: ["video", "pictures"], maxWidth: 1920, widthCap: null, fps: 30, bitrateKbps: 8000, viewOnly: false, passphrase: "", idleMs: 0, maxSessions: 2, unlock: false, relockGraceMs: 0, sources: ["displays", "windows"], udp: false, stun: [], virtual: false, virtualSize: { width: 1920, height: 1080 } };
const PROBE = { capture: true, source: "portal" as const, encoder: "x264enc", missing: [] };
/** A Mac's helper: it lists and switches sources. */
const MAC_PROBE = { capture: true, source: "screencapturekit" as const, encoder: "videotoolbox", missing: [], sources: true, program: "AI Space Screen" };
const quiet = () => {};

/** A screen lock that remembers what was asked of it; never loginctl, whatever machine runs the tests. */
/** `nobody`: no one is logged in at the machine; `type`: someone is, on that display server. */
function fakeScreen(o: { locked?: boolean; unlockOk?: boolean; unlockMs?: number; canLock?: boolean; nobody?: boolean; type?: "wayland" | "x11" } = {}) {
  const calls: string[] = [];
  let locked = o.locked ?? false;
  const screen: ScreenLock = {
    state: async () => (calls.push("state"), o.nobody ? null : { locked, ...(o.type ? { type: o.type } : {}) }),
    unlock: async () => {
      calls.push("unlock");
      if (o.unlockMs) await Bun.sleep(o.unlockMs);
      if (o.unlockOk === false) return false;
      locked = false;
      return true;
    },
    lock: async () => {
      calls.push("lock");
      locked = true;
    },
    canLock: o.canLock ?? true,
  };
  return { screen, calls, isLocked: () => locked };
}
const UNLOCKED = fakeScreen().screen;

/** A service and a server around it on a free port, with the fake helper logging to `log`. */
function host(log: string, dir: string, o: Partial<Omit<DesktopServiceOptions, "config" | "env">> & { config?: Partial<DesktopConfig>; env?: Record<string, string> } = {}) {
  const { config, env, ...rest } = o;
  const service = new DesktopService({ dataDir: dir, probe: PROBE, helperArgv: FAKE, log: quiet, screen: UNLOCKED, ...rest, config: { ...CONFIG, ...config }, env: { ...process.env, FAKE_HELPER_LOG: log, ...env } });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createDesktopRoutes({ service, name: "workstation" }), websocket: terminalWebSocket, fetch: () => new Response("404", { status: 404 }) });
  const base = `http://127.0.0.1:${server.port}`;
  return {
    service,
    base,
    open: async (body: Record<string, unknown> = {}, opts: { ack?: boolean; channel?: boolean } = {}) => {
      const t = await j(await post(base, "/api/desktop/sessions", { origin: base, ...(opts.channel ? { "x-desktop-path": "channel" } : {}) }, body));
      if (!t.ok) throw new Error(String(t.error));
      return { t, v: view(wsUrl(base, "/api/desktop/ws", t.ticket!), opts) };
    },
    stop: () => {
      service.stop();
      server.stop(true);
    },
  };
}
const logLines = (file: string) => readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

type Viewer = {
  ws: WebSocket;
  frames: ReturnType<typeof decodeFrame>[];
  controls: Record<string, unknown>[];
  /** How many frames had arrived when each control message came: frames after it start at that index. */
  framesAt: number[];
  send: (m: unknown) => void;
  until: <T>(probe: () => T | undefined, what: string, ms?: number) => Promise<T>;
  /**
   * Leave as Desktop.tsx does, `bye` and then the close, but close only once the host has read the `bye`
   * (a `ping` after it came back). Bun's client `close()` shuts the socket's reading side and drops what it
   * has not written yet; on Windows a shut reading side that still gets frames resets the connection, and
   * the reset throws away what the host had not read: the `bye` is lost and the leave looks like a drop.
   * A browser's close sends what was queued before it.
   */
  leave: () => Promise<{ code: number; reason: string }>;
  closed: Promise<{ code: number; reason: string }>;
};

function view(url: string, opts: { ack?: boolean } = {}): Viewer {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const frames: Viewer["frames"] = [];
  const controls: Record<string, unknown>[] = [];
  const framesAt: number[] = [];
  ws.onmessage = (e) => {
    if (typeof e.data === "string") {
      framesAt.push(frames.length);
      return void controls.push(JSON.parse(e.data) as Record<string, unknown>);
    }
    const f = decodeFrame(e.data as ArrayBuffer);
    frames.push(f);
    if (f && opts.ack !== false) ws.send(JSON.stringify({ type: "ack", num: f.num, bytes: f.data.byteLength }));
  };
  const closed = new Promise<{ code: number; reason: string }>((res) => (ws.onclose = (e) => res({ code: e.code, reason: e.reason })));
  const until: Viewer["until"] = async (probe, what, ms = 5000) => {
    const t0 = Date.now();
    for (;;) {
      const v = probe();
      if (v !== undefined && v !== false) return v as never;
      if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}; controls: ${JSON.stringify(controls)}; frames ${frames.length}`);
      await Bun.sleep(15);
    }
  };
  return {
    ws,
    frames,
    controls,
    framesAt,
    send: (m) => ws.send(JSON.stringify(m)),
    until,
    leave: async () => {
      const from = controls.length;
      ws.send(JSON.stringify({ type: "bye" }));
      // The host reads a socket's messages in order: its pong says the bye was read.
      ws.send(JSON.stringify({ type: "ping" }));
      await until(() => controls.slice(from).some((c) => c.type === "pong") || undefined, "the host to read the bye");
      ws.close();
      return closed;
    },
    closed,
  };
}

const j = async (r: Response) => (await r.json()) as Record<string, unknown> & { ok: boolean; error?: string; ticket?: string; id?: string; modes?: string[] };
const post = (base: string, path: string, headers: Record<string, string> = {}, body: unknown = {}) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const wsUrl = (base: string, path: string, ticket: string) => `${base.replace(/^http/, "ws")}${path}?ticket=${encodeURIComponent(ticket)}`;

describe("config and protocol", () => {
  test("off by default, with safe defaults", () => {
    const { config, warnings } = loadDesktopConfig({});
    expect(config).toEqual({ enabled: false, modes: ["video", "pictures"], maxWidth: 1920, widthCap: null, fps: 30, bitrateKbps: 8000, viewOnly: false, passphrase: "", idleMs: 30 * 60_000, maxSessions: 2, unlock: false, relockGraceMs: 30_000, sources: ["displays", "windows"], udp: false, stun: [], virtual: false, virtualSize: { width: 1920, height: 1080 } });
    expect(loadDesktopConfig({ SPACE_DESKTOP_UNLOCK: "1" }).config.unlock).toBe(true);
    expect(warnings).toEqual([]);
  });

  test("reads the variables and warns on the bad ones", () => {
    const { config, warnings } = loadDesktopConfig({ SPACE_DESKTOP_ENABLED: "1", SPACE_DESKTOP_MODES: "pictures", SPACE_DESKTOP_BITRATE: "1.5M", SPACE_DESKTOP_FPS: "500", SPACE_DESKTOP_VIEW_ONLY: "yes", SPACE_DESKTOP_IDLE: "soon" });
    expect(config).toMatchObject({ enabled: true, modes: ["pictures"], bitrateKbps: 1500, fps: 30, viewOnly: true, idleMs: 30 * 60_000 });
    expect(warnings.join("\n")).toContain("SPACE_DESKTOP_FPS");
    expect(warnings.join("\n")).toContain("SPACE_DESKTOP_IDLE");
    expect(loadDesktopConfig({ SPACE_DESKTOP_MODES: "video,audio" }).warnings.join()).toContain("SPACE_DESKTOP_MODES");
  });

  test("an explicit width caps the full preset; the relock grace", () => {
    expect(loadDesktopConfig({ SPACE_DESKTOP_MAX_WIDTH: "2560" }).config).toMatchObject({ maxWidth: 2560, widthCap: 2560 });
    // A bad width is the default and caps nothing more than an unset one.
    expect(loadDesktopConfig({ SPACE_DESKTOP_MAX_WIDTH: "wide" }).config).toMatchObject({ maxWidth: 1920, widthCap: null });
    expect(loadDesktopConfig({ SPACE_DESKTOP_RELOCK_GRACE: "0" }).config.relockGraceMs).toBe(0);
    expect(loadDesktopConfig({ SPACE_DESKTOP_RELOCK_GRACE: "2m" }).config.relockGraceMs).toBe(120_000);
    const bad = loadDesktopConfig({ SPACE_DESKTOP_RELOCK_GRACE: "later" });
    expect(bad.config.relockGraceMs).toBe(30_000);
    expect(bad.warnings.join()).toContain("SPACE_DESKTOP_RELOCK_GRACE");
    expect(loadDesktopConfig({ SPACE_DESKTOP_RELOCK_GRACE: "1h" }).warnings.join()).toContain("longer than 10m");
  });

  test("the UDP path and its STUN servers", () => {
    expect(loadDesktopConfig({ SPACE_DESKTOP_UDP: "1", SPACE_DESKTOP_STUN: "stun:hub.example.net:3478, stun:[2001:db8::1]:3478" }).config).toMatchObject({ udp: true, stun: ["stun:hub.example.net:3478", "stun:[2001:db8::1]:3478"] });
    const bad = loadDesktopConfig({ SPACE_DESKTOP_STUN: "turn:relay.example.net" });
    expect(bad.config.stun).toEqual([]);
    expect(bad.warnings.join()).toContain("SPACE_DESKTOP_STUN");
    expect(loadDesktopConfig({ SPACE_DESKTOP_STUN: "stun:a,stun:b,stun:c,stun:d,stun:e" }).config.stun).toEqual([]);
  });

  test("the virtual screen: Linux only, its size bounded, unlocking kept for a person's own session", () => {
    expect(loadDesktopConfig({ SPACE_DESKTOP_VIRTUAL: "1", SPACE_DESKTOP_VIRTUAL_SIZE: "2560x1440" }, "linux")).toMatchObject({ config: { virtual: true, virtualSize: { width: 2560, height: 1440 } }, warnings: [] });
    const mac = loadDesktopConfig({ SPACE_DESKTOP_VIRTUAL: "1" }, "darwin");
    expect(mac.config.virtual).toBe(false);
    expect(mac.warnings.join()).toContain("SPACE_DESKTOP_VIRTUAL is Linux only");
    for (const bad of ["big", "1920", "100x100", "9000x1080", "1921x1080"]) {
      const r = loadDesktopConfig({ SPACE_DESKTOP_VIRTUAL: "1", SPACE_DESKTOP_VIRTUAL_SIZE: bad }, "linux");
      expect(r.config.virtualSize).toEqual({ width: 1920, height: 1080 });
      expect(r.warnings.join()).toContain("SPACE_DESKTOP_VIRTUAL_SIZE");
    }
    expect(loadDesktopConfig({ SPACE_DESKTOP_VIRTUAL_SIZE: "1280 × 800" }, "linux").config.virtualSize).toEqual({ width: 1280, height: 800 });
    const unlock = loadDesktopConfig({ SPACE_DESKTOP_VIRTUAL: "1", SPACE_DESKTOP_UNLOCK: "1" }, "linux");
    expect(unlock.config.unlock).toBe(true);
    expect(unlock.warnings).toEqual([]);
  });

  test("the sources a viewer may pick", () => {
    expect(loadDesktopConfig({ SPACE_DESKTOP_SOURCES: "displays" }).config.sources).toEqual(["displays"]);
    expect(loadDesktopConfig({ SPACE_DESKTOP_SOURCES: "windows, displays" }).config.sources).toEqual(["windows", "displays"]);
    // Set and empty: the main display only.
    expect(loadDesktopConfig({ SPACE_DESKTOP_SOURCES: "" }).config.sources).toEqual([]);
    const bad = loadDesktopConfig({ SPACE_DESKTOP_SOURCES: "screens" });
    expect(bad.config.sources).toEqual(["displays", "windows"]);
    expect(bad.warnings.join()).toContain("SPACE_DESKTOP_SOURCES");
  });

  test("the helper's list reaches the viewer bounded, with only what the host offers", () => {
    const e = {
      type: "sources",
      displays: [{ id: 1, name: "Built-in\u0007 Display", width: 1512, height: 982, pixelWidth: 3024, pixelHeight: 1964, main: true }, { id: 1, name: "again" }, { id: 2.5 }, { id: 3, name: "x".repeat(300), width: -4, main: "yes" }],
      windows: [...Array.from({ length: 250 }, (_, i) => ({ id: 1000 + i, app: "Mail", title: "t".repeat(500), width: 800, height: 600, onScreen: true })), { id: "7" }],
      windowsNeed: "screen",
      windowsError: 42,
    };
    const all = boundSources(e, ["displays", "windows"]);
    expect(all.displays).toEqual([
      { id: 1, name: "Built-in Display", width: 1512, height: 982, pixelWidth: 3024, pixelHeight: 1964, main: true },
      { id: 3, name: "x".repeat(80), width: 0, height: 0, pixelWidth: 0, pixelHeight: 0, main: false },
    ]);
    expect(all.windows).toHaveLength(200);
    expect(all.windows![0]!.title).toHaveLength(200);
    expect(all).toMatchObject({ windowsNeed: "screen" });
    expect(all).not.toHaveProperty("windowsError");
    // Displays only: no windows, not even the reason there are none.
    const displays = boundSources(e, ["displays"]);
    expect(displays).not.toHaveProperty("windows");
    expect(displays).not.toHaveProperty("windowsNeed");
    // Windows only: the main display stays, the way back.
    expect(boundSources(e, ["windows"]).displays.map((d) => d.id)).toEqual([1]);
    expect(boundSources({ displays: "none", windows: null }, ["displays", "windows"])).toEqual({ type: "sources", displays: [], windows: [] });
  });

  test("the helper's cursor events reach the viewer checked", () => {
    expect(cursorEvent({ type: "cursorAt", x: 0.5, y: 1.2 })).toEqual({ type: "cursorAt", x: 0.5, y: 1.2 });
    expect(cursorEvent({ type: "cursorAt", x: "0.5", y: 0 })).toBeUndefined();
    expect(cursorEvent({ type: "cursorAt", x: Number.NaN, y: 0 })).toBeUndefined();
    const shape = { type: "cursor" as const, id: "ff00", width: 19.2, height: 18.3, hotX: 9.6, hotY: 9.2 };
    expect(cursorEvent({ ...shape, extra: "dropped" })).toEqual(shape);
    expect(cursorEvent({ ...shape, image: "iVBORw0=", imageWidth: 46, imageHeight: 44 })).toEqual({ ...shape, image: "iVBORw0=", imageWidth: 46, imageHeight: 44 });
    // An image that is not base64, or too big, is left out; the shape still counts.
    expect(cursorEvent({ ...shape, image: "<svg onload=x>", imageWidth: 46, imageHeight: 44 })).toEqual(shape);
    expect(cursorEvent({ ...shape, image: "A".repeat(200_000), imageWidth: 46, imageHeight: 44 })).toEqual(shape);
    expect(cursorEvent({ ...shape, id: "../x" })).toBeUndefined();
    expect(cursorEvent({ ...shape, width: 5000 })).toBeUndefined();
    expect(cursorEvent({ ...shape, hotX: -1 })).toBeUndefined();
  });

  test("a frame in chunks comes back whole; a chunk that never came abandons its frame and says how many were lost", () => {
    const frame = (n: number, size: number) => encodeFrame({ kind: KIND_VIDEO, key: n === 1, num: n, time: 1, data: new Uint8Array(size).fill(n) });
    const r = new Reassembler();
    const one = chunkFrame(1, frame(1, 150_000));
    expect(one).toHaveLength(3);
    expect(r.push(one[0]!)).toEqual({ lost: 0 });
    expect(r.push(one[1]!)).toEqual({ lost: 0 });
    const whole = r.push(one[2]!);
    expect(decodeFrame(whole.frame!)).toMatchObject({ num: 1, key: true });
    expect(decodeFrame(whole.frame!)!.data.byteLength).toBe(150_000);
    // Frame 2 loses its second chunk; frame 3 arrives: 2 was lost.
    const two = chunkFrame(2, frame(2, 70_000));
    expect(r.push(two[0]!).lost).toBe(0);
    const three = r.push(chunkFrame(3, frame(3, 10))[0]!);
    expect(three.lost).toBe(1);
    expect(decodeFrame(three.frame!)!.num).toBe(3);
    // A late chunk of an abandoned frame, or a frame already done, is ignored; 4 and 5 never came.
    expect(r.push(two[1]!)).toEqual({ lost: 0 });
    expect(r.push(chunkFrame(6, frame(6, 10))[0]!).lost).toBe(2);
    expect(r.push(new Uint8Array(3))).toEqual({ lost: 0 });
  });

  test("bitrates", () => {
    expect(parseBitrate("8M")).toBe(8000);
    expect(parseBitrate("1500k")).toBe(1500);
    expect(parseBitrate("900")).toBe(900);
    expect(parseBitrate("100k")).toBeUndefined();
    expect(parseBitrate("fast")).toBeUndefined();
  });

  test("a frame round-trips, and the codec string comes from the SPS", () => {
    const data = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x28, 9, 9]);
    const f = decodeFrame(encodeFrame({ kind: KIND_VIDEO, key: true, num: 7, time: 1234.5, data }))!;
    expect(f).toMatchObject({ kind: KIND_VIDEO, key: true, num: 7, time: 1234.5 });
    expect([...f.data]).toEqual([...data]);
    expect(codecFromAnnexB(f.data)).toBe("avc1.42C028");
    expect(codecFromAnnexB(new Uint8Array([0, 0, 1, 0x41, 1, 2, 3]))).toBeUndefined();
    expect(decodeFrame(new Uint8Array(3))).toBeUndefined();
  });
});

describe("on this machine", () => {
  let server: ReturnType<typeof Bun.serve>;
  let base = "";
  let service: DesktopService;
  let dir = "";
  let logFile = "";
  let db: Database;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "desktop-test-"));
    logFile = join(dir, "helper.log");
    db = new Database(":memory:");
    // Stats every 200 ms rather than every second: a test waiting for them waits less.
    service = new DesktopService({ config: { ...CONFIG, passphrase: "desk-pass-1" }, dataDir: dir, store: new DesktopStore(db), probe: PROBE, helperArgv: FAKE, env: { ...process.env, FAKE_HELPER_LOG: logFile }, log: quiet, screen: UNLOCKED, platform: "linux", statsMs: 200 });
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createDesktopRoutes({ service, name: "workstation" }), websocket: terminalWebSocket, fetch: () => new Response("404", { status: 404 }) });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => {
    service.stop();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("the status says what this host offers", async () => {
    const s = await j(await fetch(`${base}/api/desktop`));
    expect(s).toMatchObject({ ok: true, enabled: true, source: "portal", encoder: "x264enc", modes: ["video", "pictures"], passphrase: true, platform: "linux", supported: true, locked: false, unlock: false, qualities: ["auto", "sharp", "balanced", "smooth"], machines: [{ name: "workstation", enabled: true, health: "ok" }] });
  });

  test("a session needs the same origin and the passphrase, and its ticket works once", async () => {
    expect((await post(base, "/api/desktop/sessions", { origin: "https://evil.example.com", [DESKTOP_PASSPHRASE_HEADER]: "desk-pass-1" })).status).toBe(403);
    expect((await post(base, "/api/desktop/sessions", { origin: base })).status).toBe(401);
    expect((await post(base, "/api/desktop/sessions", { origin: base, [DESKTOP_PASSPHRASE_HEADER]: "wrong-pass" })).status).toBe(401);
    const t = await j(await post(base, "/api/desktop/sessions", { origin: base, [DESKTOP_PASSPHRASE_HEADER]: "desk-pass-1" }));
    expect(t.ok).toBe(true);
    expect(t.modes).toEqual(["video", "pictures"]);
    expect(t.quality).toBe("auto");
    const v = view(wsUrl(base, "/api/desktop/ws", t.ticket!));
    await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
    const again = view(wsUrl(base, "/api/desktop/ws", t.ticket!));
    expect((await again.closed).code).not.toBe(1000);
    v.ws.close();
    await v.closed;
  });

  test("video frames arrive numbered, a keyframe first, with the channel's settings only through a hub", async () => {
    writeFileSync(logFile, "");
    const t = await j(await post(base, "/api/desktop/sessions", { origin: base, [DESKTOP_PASSPHRASE_HEADER]: "desk-pass-1" }));
    const v = view(wsUrl(base, "/api/desktop/ws", t.ticket!));
    const ready = await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
    expect(ready).toMatchObject({ mode: "video", modes: ["video", "pictures"], width: 1280, height: 720, encoder: "x264enc", input: true, quality: "auto", path: "local", unlocked: false });
    await v.until(() => v.frames.length >= 5, "frames");
    expect(v.frames[0]).toMatchObject({ kind: KIND_VIDEO, key: true, num: 1 });
    expect(codecFromAnnexB(v.frames[0]!.data)).toBe("avc1.42E01F");
    expect(v.frames.slice(1, 5).every((f) => f!.kind === KIND_VIDEO && !f!.key)).toBe(true);
    expect(v.frames.map((f) => f!.num).slice(0, 5)).toEqual([1, 2, 3, 4, 5]);
    // The stats tick runs from the helper's start, so a slow start sends one before any frame (fps 0). The
    // first stats after the first frame closes the window that frame was sent in: the socket keeps order.
    const stats = await v.until(() => v.controls.find((c, i) => c.type === "stats" && v.framesAt[i]! > 0), "stats after a frame");
    expect(stats.fps).toBeGreaterThan(0);
    expect(typeof stats.delayMs).toBe("number");
    expect(stats.targetKbps).toBe(8000);

    // Input reaches the helper, cleaned; pictures on request, a keyframe on request.
    v.send({ type: "pointer", x: 0.5, y: 2, buttons: 1, extra: "dropped" });
    v.send({ type: "key", code: "KeyA", key: "a", down: true });
    v.send({ type: "mode", mode: "pictures" });
    await v.until(() => v.controls.find((c) => c.type === "mode" && c.mode === "pictures"), "mode change");
    const n = v.frames.length;
    await v.until(() => v.frames.length > n + 3, "pictures");
    expect(v.frames.at(-1)!.kind).toBe(KIND_PICTURE);
    const lines = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toContainEqual({ type: "pointer", x: 0.5, y: 1, buttons: 1 });
    expect(lines).toContainEqual({ type: "key", code: "KeyA", key: "a", down: true });
    expect(lines).toContainEqual({ type: "mode", mode: "pictures" });
    expect(lines.some((l) => l.type === "hold")).toBe(false);

    const id = t.id!;
    expect((await fetch(`${base}/api/desktop/sessions/${id}`, { method: "DELETE", headers: { origin: base } })).status).toBe(200);
    expect((await v.closed).reason).toBe("killed");
    const rec = (await j(await fetch(`${base}/api/desktop`))).recent as { id: string; reason: string; path: string; frames: number }[];
    expect(rec.find((r) => r.id === id)).toMatchObject({ reason: "killed", path: "local" });
    expect(rec.find((r) => r.id === id)!.frames).toBeGreaterThan(5);
  });

  test("a viewer that stops acknowledging holds the helper, and acknowledging lets it go", async () => {
    writeFileSync(logFile, "");
    // 200 kbit/s: one second is 25 KB, under the budget's floor of 128 KB (a keyframe must fit): 14 frames of 10 KB.
    const slow = new DesktopService({ config: { ...CONFIG, bitrateKbps: 200 }, dataDir: dir, probe: PROBE, helperArgv: FAKE, env: { ...process.env, FAKE_HELPER_LOG: logFile, FAKE_HELPER_FRAME: "10000" }, log: quiet, screen: UNLOCKED });
    const s2 = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createDesktopRoutes({ service: slow, name: "workstation" }), websocket: terminalWebSocket, fetch: () => new Response("404", { status: 404 }) });
    const b2 = `http://127.0.0.1:${s2.port}`;
    try {
      const t = await j(await post(b2, "/api/desktop/sessions", { origin: b2 }));
      const v = view(wsUrl(b2, "/api/desktop/ws", t.ticket!), { ack: false });
      await v.until(() => readFileSync(logFile, "utf8").includes('"hold"'), "hold");
      const held = v.frames.length;
      expect(held).toBeGreaterThanOrEqual(13);
      expect(held).toBeLessThan(20);
      await Bun.sleep(200);
      expect(v.frames.length).toBeLessThanOrEqual(held + 2);
      v.send({ type: "ack", num: v.frames.at(-1)!.num, bytes: 0 });
      await v.until(() => readFileSync(logFile, "utf8").includes('"go"'), "go");
      await v.until(() => v.frames.length > held + 3, "more frames");
      v.ws.close();
      await v.closed;
    } finally {
      slow.stop();
      s2.stop(true);
    }
  });

  test("a helper that fails ends the session with its reason", async () => {
    const failing = new DesktopService({ config: CONFIG, dataDir: dir, probe: PROBE, helperArgv: FAKE, env: { ...process.env, FAKE_HELPER_FAIL: "screen sharing was declined on the machine" }, log: quiet, screen: UNLOCKED });
    const s3 = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createDesktopRoutes({ service: failing, name: "workstation" }), websocket: terminalWebSocket, fetch: () => new Response("404", { status: 404 }) });
    const b3 = `http://127.0.0.1:${s3.port}`;
    try {
      const t = await j(await post(b3, "/api/desktop/sessions", { origin: b3 }));
      const v = view(wsUrl(b3, "/api/desktop/ws", t.ticket!));
      const closed = await v.closed;
      expect(closed.reason).toContain("declined");
      expect(v.controls).toContainEqual({ type: "error", error: "screen sharing was declined on the machine" });
    } finally {
      failing.stop();
      s3.stop(true);
    }
  });

  test("the status names the system and whether it has a desktop host, also with the desktop off", async () => {
    const off = (platform: string) => new DesktopService({ config: { ...CONFIG, enabled: false }, dataDir: dir, log: quiet, screen: UNLOCKED, platform });
    const get = async (service: DesktopService) => {
      const routes = createDesktopRoutes({ service, name: "workstation" });
      return j(await (routes["/api/desktop"] as { GET: (req: Request) => Promise<Response> }).GET(new Request("http://host.test/api/desktop")));
    };
    // A Mac that has not probed names the program this version asks the grants for; Linux needs none.
    expect(await get(off("darwin"))).toMatchObject({ enabled: false, platform: "darwin", supported: true, missing: [], program: "AI Space Screen" });
    expect(await get(off("linux"))).toMatchObject({ enabled: false, platform: "linux", supported: true });
    expect(await get(off("linux"))).not.toHaveProperty("program");
    expect(await get(off("win32"))).toMatchObject({ enabled: false, platform: "win32", supported: false });
  });

  test("a check still running is answered as such, not waited for", async () => {
    let done!: (p: HostProbe) => void;
    const service = new DesktopService({ config: CONFIG, dataDir: dir, probe: new Promise<HostProbe>((r) => { done = r; }), log: quiet, screen: UNLOCKED });
    const routes = createDesktopRoutes({ service, name: "workstation" }) as Record<string, Record<string, (req: Request) => Promise<Response>>>;
    const status = async () => j(await routes["/api/desktop"]!.GET!(new Request("http://host.test/api/desktop")));
    try {
      const open = routes["/api/desktop/sessions"]!.POST!(new Request("http://host.test/api/desktop/sessions", { method: "POST" }));
      expect(await status()).toMatchObject({ enabled: false, probing: true });
      expect((await open).status).toBe(503);
      done(PROBE);
      expect(await status()).toMatchObject({ enabled: true, probing: false });
    } finally {
      service.stop();
    }
  });

  test("a host with nothing to capture has the routes and says why", async () => {
    // A probe that throws says why; it neither takes the Server down nor fails every status after it.
    const thrown = new DesktopService({ config: CONFIG, dataDir: dir, probe: Promise.reject(new Error("EACCES: run/desktop")), log: quiet, screen: UNLOCKED });
    await thrown.ready();
    expect(thrown.status()).toMatchObject({ enabled: false, probing: false, missing: ["the check of this machine's screen failed: EACCES: run/desktop"] });
    thrown.stop();
    const none = new DesktopService({ config: CONFIG, dataDir: dir, probe: { capture: false, missing: ["pipewiresrc (gstreamer1.0-pipewire)"] }, log: quiet, screen: UNLOCKED });
    const routes = createDesktopRoutes({ service: none, name: "workstation" });
    const s4 = Bun.serve({ port: 0, hostname: "127.0.0.1", routes, websocket: terminalWebSocket, fetch: () => new Response("404", { status: 404 }) });
    const b4 = `http://127.0.0.1:${s4.port}`;
    try {
      expect(await j(await fetch(`${b4}/api/desktop`))).toMatchObject({ enabled: false, missing: ["pipewiresrc (gstreamer1.0-pipewire)"], modes: [] });
      const r = await post(b4, "/api/desktop/sessions", { origin: b4 });
      expect(r.status).toBe(404);
      expect((await j(r)).error).toContain("pipewiresrc");
    } finally {
      none.stop();
      s4.stop(true);
    }
  });
});

describe("a locked screen, paste and the bitrate", () => {
  let dir = "";
  let logFile = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "desktop-lock-test-"));
    logFile = join(dir, "helper.log");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const helperStarted = () => logLines(logFile).some((l) => l.type === "args");

  test("a locked screen is refused when unlocking is off, and the helper never starts", async () => {
    writeFileSync(logFile, "");
    const fake = fakeScreen({ locked: true });
    const h = host(logFile, dir, { screen: fake.screen });
    try {
      expect(await j(await fetch(`${h.base}/api/desktop`))).toMatchObject({ locked: true, unlock: false });
      const { v } = await h.open();
      expect((await v.closed).reason).toBe("screen locked");
      expect(v.controls.find((c) => c.type === "error")).toBeDefined();
      expect(fake.calls).not.toContain("unlock");
      expect(helperStarted()).toBe(false);
    } finally {
      h.stop();
    }
  });

  test("with unlocking on, a session unlocks the screen and the last one out locks it again", async () => {
    writeFileSync(logFile, "");
    const fake = fakeScreen({ locked: true });
    const h = host(logFile, dir, { screen: fake.screen, config: { unlock: true } });
    try {
      const a = await h.open();
      expect(await a.v.until(() => a.v.controls.find((c) => c.type === "ready"), "ready")).toMatchObject({ unlocked: true });
      expect(fake.calls).toContain("unlock");
      expect(fake.isLocked()).toBe(false);
      // A second session finds the screen unlocked: it did not unlock it, and it keeps it open after the first leaves.
      const b = await h.open();
      expect(await b.v.until(() => b.v.controls.find((c) => c.type === "ready"), "ready")).toMatchObject({ unlocked: false });
      a.v.ws.close();
      await a.v.closed;
      await Bun.sleep(50);
      expect(fake.calls).not.toContain("lock");
      b.v.ws.close();
      await b.v.closed;
      await b.v.until(() => fake.calls.includes("lock") || undefined, "lock again");
      expect(fake.isLocked()).toBe(true);
    } finally {
      h.stop();
    }
  });

  test("a screen that was unlocked when the session came is never locked by it", async () => {
    const fake = fakeScreen({ locked: false });
    const h = host(logFile, dir, { screen: fake.screen, config: { unlock: true } });
    try {
      const { v } = await h.open();
      await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      v.ws.close();
      await v.closed;
      h.stop();
      await Bun.sleep(50);
      expect(fake.calls).not.toContain("lock");
    } finally {
      h.stop();
    }
  });

  test("an unlock that fails ends the session with its own reason", async () => {
    writeFileSync(logFile, "");
    const fake = fakeScreen({ locked: true, unlockOk: false });
    const h = host(logFile, dir, { screen: fake.screen, config: { unlock: true } });
    try {
      const { v } = await h.open();
      expect((await v.closed).reason).toBe("screen locked: unlock failed");
      expect(helperStarted()).toBe(false);
      expect(fake.calls).not.toContain("lock");
    } finally {
      h.stop();
    }
  });

  test("a viewer that leaves while the screen unlocks: no helper, and the screen locks again", async () => {
    writeFileSync(logFile, "");
    const fake = fakeScreen({ locked: true, unlockMs: 300 });
    const h = host(logFile, dir, { screen: fake.screen, config: { unlock: true } });
    try {
      const { v } = await h.open();
      await v.until(() => fake.calls.includes("unlock") || undefined, "unlocking");
      v.ws.close();
      await v.closed;
      await v.until(() => fake.calls.includes("lock") || undefined, "lock again", 3000);
      expect(fake.isLocked()).toBe(true);
      await Bun.sleep(100);
      expect(helperStarted()).toBe(false);
      expect(h.service.list()).toEqual([]);
    } finally {
      h.stop();
    }
  });

  test("a reconnection that asks for its new session first keeps the screen unlocked in between", async () => {
    const fake = fakeScreen({ locked: true });
    const h = host(logFile, dir, { screen: fake.screen, config: { unlock: true } });
    try {
      const a = await h.open();
      await a.v.until(() => a.v.controls.find((c) => c.type === "ready"), "ready");
      // The viewer's order on a quality change: the new ticket, then the old socket closed, then the new one.
      const t = await j(await post(h.base, "/api/desktop/sessions", { origin: h.base }, { quality: "smooth" }));
      a.v.ws.close();
      await a.v.closed;
      await Bun.sleep(50);
      expect(fake.calls.filter((c) => c === "lock")).toEqual([]);
      const b = view(wsUrl(h.base, "/api/desktop/ws", t.ticket!));
      await b.until(() => b.controls.find((c) => c.type === "ready"), "ready");
      expect(fake.calls.filter((c) => c === "unlock")).toEqual(["unlock"]);
      b.ws.close();
      await b.closed;
      await Bun.sleep(50);
      expect(fake.calls.filter((c) => c === "lock")).toEqual(["lock"]);
    } finally {
      h.stop();
    }
  });

  test("a quality change says bye after its new ticket: no lock between the two sessions", async () => {
    const fake = fakeScreen({ locked: true });
    const h = host(logFile, dir, { screen: fake.screen, config: { unlock: true, relockGraceMs: 60_000 } });
    try {
      const a = await h.open();
      await a.v.until(() => a.v.controls.find((c) => c.type === "ready"), "ready");
      // Desktop.tsx on a quality change: the new ticket first, then bye and close on the old socket.
      const t = await j(await post(h.base, "/api/desktop/sessions", { origin: h.base }, { quality: "smooth" }));
      await a.v.leave();
      await Bun.sleep(50);
      expect(fake.calls.filter((c) => c === "lock")).toEqual([]);
      const b = view(wsUrl(h.base, "/api/desktop/ws", t.ticket!));
      expect(await b.until(() => b.controls.find((c) => c.type === "ready"), "ready")).toMatchObject({ quality: "smooth", unlocked: false });
      expect(fake.calls.filter((c) => c === "unlock")).toEqual(["unlock"]);
      // The new session's own deliberate end locks at once, the grace notwithstanding.
      await b.leave();
      await b.until(() => fake.calls.includes("lock") || undefined, "lock after bye");
    } finally {
      h.stop();
    }
  });

  test("a ticket never redeemed does not keep an unlocked screen open: its drop locks it", async () => {
    const fake = fakeScreen({ locked: true });
    const h = host(logFile, dir, { screen: fake.screen, config: { unlock: true } });
    try {
      const a = await h.open();
      await a.v.until(() => a.v.controls.find((c) => c.type === "ready"), "ready");
      const t = await j(await post(h.base, "/api/desktop/sessions", { origin: h.base }, {}));
      a.v.ws.close();
      await a.v.closed;
      await Bun.sleep(50);
      expect(fake.calls).not.toContain("lock");
      expect(h.service.kill(String(t.id))).toBe(true);
      expect(fake.calls.filter((c) => c === "lock")).toEqual(["lock"]);
    } finally {
      h.stop();
    }
  });

  test("stopping the service locks a screen a session unlocked", async () => {
    const fake = fakeScreen({ locked: true });
    const h = host(logFile, dir, { screen: fake.screen, config: { unlock: true } });
    const { v } = await h.open();
    await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
    h.stop();
    await v.closed;
    expect(fake.calls.filter((c) => c === "lock")).toEqual(["lock"]);
  });

  test("the viewer can lock the screen, unless the host is view-only", async () => {
    const fake = fakeScreen({ locked: false });
    const h = host(logFile, dir, { screen: fake.screen });
    try {
      const { v } = await h.open();
      await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      v.send({ type: "lock" });
      expect((await v.closed).reason).toBe("locked by the viewer");
      expect(v.controls).toContainEqual({ type: "closed", reason: "locked by the viewer" });
      expect(fake.calls.filter((c) => c === "lock")).toEqual(["lock"]);
    } finally {
      h.stop();
    }
    const watch = fakeScreen({ locked: false });
    const w = host(logFile, dir, { screen: watch.screen, config: { viewOnly: true } });
    try {
      const { v } = await w.open();
      await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      v.send({ type: "lock" });
      await Bun.sleep(100);
      expect(watch.calls).not.toContain("lock");
      expect(w.service.list()).toHaveLength(1);
    } finally {
      w.stop();
    }
  });

  test("a host that cannot lock its screen says so and does not end a session as locked", async () => {
    const fake = fakeScreen({ locked: false, canLock: false });
    const h = host(logFile, dir, { screen: fake.screen });
    try {
      expect(h.service.status().lockable).toBe(false);
      const { v } = await h.open();
      await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      v.send({ type: "lock" });
      await Bun.sleep(100);
      expect(fake.calls).not.toContain("lock");
      expect(h.service.list()).toHaveLength(1);
    } finally {
      h.stop();
    }
    const linux = host(logFile, dir, { screen: fakeScreen().screen });
    try {
      expect(linux.service.status().lockable).toBe(true);
    } finally {
      linux.stop();
    }
  });

  test("a virtual screen: brought up before the helper, which captures it through Mutter; nothing unlocked or locked", async () => {
    writeFileSync(logFile, "");
    // Nobody is logged in at the machine, so there is no lock either, with unlocking on.
    const fake = fakeScreen({ nobody: true });
    let ensured = 0;
    const virtual = { ensure: async () => (ensured++, { ok: true as const, started: ensured === 1 }) };
    const h = host(logFile, dir, { screen: fake.screen, virtual, probe: { capture: true, source: "virtual", encoder: "x264enc", missing: [] }, config: { virtual: true, unlock: true } });
    try {
      expect(await j(await fetch(`${h.base}/api/desktop`))).toMatchObject({ enabled: true, source: "virtual", locked: null, unlock: false, lockable: false });
      const { v } = await h.open();
      expect(await v.until(() => v.controls.find((c) => c.type === "ready"), "ready")).toMatchObject({ unlocked: false, input: true });
      expect(ensured).toBe(1);
      const args = logLines(logFile).find((l) => l.type === "args")!.args as string[];
      expect(args.slice(args.indexOf("--source"), args.indexOf("--source") + 2)).toEqual(["--source", "mutter"]);
      // Nothing to lock: the viewer's lock is ignored and the session goes on.
      v.send({ type: "lock" });
      await Bun.sleep(100);
      expect(h.service.list()).toHaveLength(1);
      await v.leave();
      await Bun.sleep(50);
      expect(fake.calls.filter((c) => c !== "state")).toEqual([]);
    } finally {
      h.stop();
    }
  });

  test("a person logged in has their own screen shown instead of the virtual one, as the next session finds it", async () => {
    writeFileSync(logFile, "");
    let type: "x11" | "wayland" | undefined = "x11";
    let ensured = 0;
    const seats: string[] = [];
    const h = host(logFile, dir, {
      screen: { ...UNLOCKED, state: async () => (type ? { locked: false, type } : null) },
      virtual: { ensure: async () => (ensured++, { ok: true as const, started: true }) },
      seatEnv: async (t, base) => (seats.push(t), base),
      probe: { capture: true, source: "virtual", encoder: "x264enc", missing: [] },
      config: { virtual: true },
    });
    const source = async () => {
      const { v } = await h.open();
      await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      await v.leave();
      return (logLines(logFile).filter((l) => l.type === "args").pop()!.args as string[]).includes("mutter") ? "virtual" : "own";
    };
    try {
      expect(await j(await fetch(`${h.base}/api/desktop`))).toMatchObject({ enabled: true, source: "x11", locked: false, lockable: true });
      expect(await source()).toBe("own");
      type = "wayland";
      expect(await source()).toBe("own");
      expect(h.service.status()).toMatchObject({ source: "portal" });
      expect(ensured).toBe(0);
      // They logged out.
      type = undefined;
      expect(await source()).toBe("virtual");
      expect(h.service.status()).toMatchObject({ source: "virtual", lockable: false });
      expect(ensured).toBe(1);
      expect(seats).toEqual(["x11", "wayland"]);
    } finally {
      h.stop();
    }
  });

  test("a locked X11 screen is shown for the viewer to type the password, and locked again after", async () => {
    writeFileSync(logFile, "");
    const x11 = async (_t: string, base: Record<string, string | undefined>) => base;
    const fake = fakeScreen({ locked: true, type: "x11" });
    const h = host(logFile, dir, { screen: fake.screen, seatEnv: x11 });
    try {
      expect(await j(await fetch(`${h.base}/api/desktop`))).toMatchObject({ locked: true, unlock: false, lockShown: true });
      const { v } = await h.open();
      expect(await v.until(() => v.controls.find((c) => c.type === "ready"), "ready")).toMatchObject({ unlocked: false });
      expect(fake.calls).not.toContain("unlock");
      await v.leave();
      await Bun.sleep(50);
      expect(fake.calls.filter((c) => c === "lock")).toEqual(["lock"]);
    } finally {
      h.stop();
    }
    // Nothing can be typed in view only, and Wayland's portal shows no locked screen: refused, as before.
    for (const o of [{ type: "x11" as const, viewOnly: true }, { type: "wayland" as const, viewOnly: false }]) {
      const w = host(logFile, dir, { screen: fakeScreen({ locked: true, type: o.type }).screen, seatEnv: x11, config: { viewOnly: o.viewOnly } });
      try {
        const { v } = await w.open();
        expect((await v.closed).reason).toBe("screen locked");
        expect(w.service.status().lockShown).toBe(false);
      } finally {
        w.stop();
      }
    }
  });

  test("a virtual screen that cannot come up ends the session with its reason, and no helper starts", async () => {
    writeFileSync(logFile, "");
    const error = "this machine has a real GNOME session for this user; turn SPACE_DESKTOP_VIRTUAL off";
    const virtual = { ensure: async () => ({ ok: false as const, error }) };
    const h = host(logFile, dir, { screen: fakeScreen({ nobody: true }).screen, virtual, probe: { capture: true, source: "virtual", encoder: "x264enc", missing: [] }, config: { virtual: true } });
    try {
      const { v } = await h.open();
      expect((await v.closed).reason).toBe(error.slice(0, 120));
      expect(v.controls).toContainEqual({ type: "error", error });
      expect(helperStarted()).toBe(false);
    } finally {
      h.stop();
    }
  });

  test("a paste reaches the helper as text, cleaned and bounded", async () => {
    writeFileSync(logFile, "");
    const h = host(logFile, dir);
    try {
      const { v } = await h.open();
      await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      v.send({ type: "text", text: "one\r\ntwo\tthree\u0007\u001b[0m\u0085 中文" });
      v.send({ type: "text", text: "x".repeat(5000) });
      v.send({ type: "text", text: "\u0001\u0002" });
      v.send({ type: "text", text: 42 });
      await v.until(() => logLines(logFile).filter((l) => l.type === "text").length >= 2 || undefined, "text lines");
      await Bun.sleep(50);
      const texts = logLines(logFile).filter((l) => l.type === "text");
      expect(texts).toEqual([
        { type: "text", text: "one\ntwo\tthree[0m 中文" },
        { type: "text", text: "x".repeat(2000) },
      ]);
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });

  test("a path that queues lowers the encoder's bitrate", async () => {
    writeFileSync(logFile, "");
    // 2 Mbit/s: a 250 KB budget, 5 frames of 50 KB; the viewer never acknowledges, so the next stats tick sees a hold.
    const h = host(logFile, dir, { statsMs: 100, config: { bitrateKbps: 2000 }, env: { FAKE_HELPER_FRAME: "50000" } });
    try {
      const { v } = await h.open({}, { ack: false });
      const stats = await v.until(() => v.controls.find((c) => c.type === "stats" && c.targetKbps === 1400), "a lower target", 4000);
      expect(stats.held).toBeGreaterThan(0.25);
      // The helper is another process: its log line can land after the viewer hears of the new target.
      await v.until(() => logLines(logFile).some((l) => l.type === "bitrate" && l.kbps === 1400) || undefined, "the helper told 1400");
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });
});

describe("a dropped viewer, a hidden page, native pixels", () => {
  let dir = "";
  let logFile = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "desktop-grace-test-"));
    logFile = join(dir, "helper.log");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const ready = (v: Viewer) => v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
  const locks = (calls: string[]) => calls.filter((c) => c === "lock").length;

  test("a viewer that says bye locks the screen at once, whatever the grace", async () => {
    const fake = fakeScreen({ locked: true });
    const h = host(logFile, dir, { screen: fake.screen, config: { unlock: true, relockGraceMs: 60_000 } });
    try {
      const { v } = await h.open();
      await ready(v);
      await v.leave();
      await v.until(() => locks(fake.calls) === 1 || undefined, "lock at once");
    } finally {
      h.stop();
    }
  });

  test("a dropped viewer leaves the screen unlocked for the grace, then it locks", async () => {
    const fake = fakeScreen({ locked: true });
    const h = host(logFile, dir, { screen: fake.screen, config: { unlock: true, relockGraceMs: 400 } });
    try {
      const { v } = await h.open();
      await ready(v);
      v.ws.close();
      await v.closed;
      await Bun.sleep(150);
      expect(locks(fake.calls)).toBe(0);
      expect(fake.isLocked()).toBe(false);
      await v.until(() => locks(fake.calls) === 1 || undefined, "lock after the grace", 2000);
    } finally {
      h.stop();
    }
  });

  test("a viewer back within the grace keeps the screen unlocked; its own end locks it", async () => {
    const fake = fakeScreen({ locked: true });
    const h = host(logFile, dir, { screen: fake.screen, config: { unlock: true, relockGraceMs: 400 } });
    try {
      const a = await h.open();
      await ready(a.v);
      a.v.ws.close();
      await a.v.closed;
      await Bun.sleep(100);
      // The reconnection: a new ticket within the grace cancels the pending lock.
      const b = await h.open();
      expect(await ready(b.v)).toMatchObject({ unlocked: false });
      await Bun.sleep(600);
      expect(locks(fake.calls)).toBe(0);
      expect(fake.calls.filter((c) => c === "unlock")).toEqual(["unlock"]);
      // The screen stays ours to lock: the second session's deliberate leave locks it.
      await b.v.leave();
      await b.v.until(() => locks(fake.calls) === 1 || undefined, "lock after bye");
    } finally {
      h.stop();
    }
  });

  test("ai-space stopping during the grace locks at once", async () => {
    const fake = fakeScreen({ locked: true });
    const h = host(logFile, dir, { screen: fake.screen, config: { unlock: true, relockGraceMs: 60_000 } });
    const { v } = await h.open();
    await ready(v);
    v.ws.close();
    await v.closed;
    await Bun.sleep(50);
    expect(locks(fake.calls)).toBe(0);
    h.stop();
    expect(locks(fake.calls)).toBe(1);
  });

  test("the cursor: offered only by a helper that says so, its shape and position passed on checked", async () => {
    writeFileSync(logFile, "");
    const h = host(logFile, dir, { env: { FAKE_HELPER_CURSOR: "1" } });
    try {
      const { v } = await h.open();
      const r = await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      expect(r.cursor).toBe(true);
      v.send({ type: "cursor", local: true });
      await v.until(() => v.controls.find((c) => c.type === "cursorAt"), "cursorAt");
      await Bun.sleep(50);
      expect(logLines(logFile).filter((l) => l.type === "cursor")).toEqual([{ type: "cursor", local: true }]);
      const shapes = v.controls.filter((c) => c.type === "cursor");
      // The one with the bad id never reaches the viewer.
      expect(shapes).toEqual([{ type: "cursor", id: "a1b2", width: 14, height: 22, hotX: 1, hotY: 1, image: expect.any(String), imageWidth: 28, imageHeight: 44 }]);
      expect(v.controls.find((c) => c.type === "cursorAt")).toEqual({ type: "cursorAt", x: 0.25, y: 0.5 });
      // Anything but true puts the pointer back into the picture.
      v.send({ type: "cursor", local: "yes" });
      await v.until(() => logLines(logFile).filter((l) => l.type === "cursor").length >= 2 || undefined, "the second cursor line");
      expect(logLines(logFile).filter((l) => l.type === "cursor")[1]).toEqual({ type: "cursor", local: false });
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });

  test("a helper that does not offer the cursor is never asked, and says nothing of it", async () => {
    writeFileSync(logFile, "");
    const h = host(logFile, dir);
    try {
      const { v } = await h.open();
      const r = await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      expect(r).not.toHaveProperty("cursor");
      v.send({ type: "cursor", local: true });
      v.send({ type: "ping" });
      await v.until(() => v.controls.find((c) => c.type === "pong"), "pong");
      await Bun.sleep(50);
      expect(logLines(logFile).filter((l) => l.type === "cursor")).toEqual([]);
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });

  test("the UDP path: a data channel from the viewer carries the frames in chunks, acknowledged on it; closed, back to the socket", async () => {
    const { RTCPeerConnection } = await import("werift");
    const h = host(logFile, dir, { config: { udp: true } });
    // The servers the host's ready names (none), as Desktop.tsx passes them: werift otherwise asks
    // stun.l.google.com, and its gathering completes only when the last of those queries is answered or
    // times out at 5 s (seen on this Mac too): as long as the wait below.
    const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false });
    try {
      const { v } = await h.open({}, { ack: true });
      const r = await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      expect(r.udp).toEqual({ iceServers: [], input: true });
      const dc = pc.createDataChannel("desktop", { ordered: true, maxPacketLifeTime: 300 });
      const typing = pc.createDataChannel("input", { ordered: true });
      const chunks = new Reassembler();
      const onUdp: NonNullable<ReturnType<typeof decodeFrame>>[] = [];
      dc.onMessage.subscribe((m) => {
        if (typeof m === "string") return;
        const got = chunks.push(new Uint8Array(m));
        const f = got.frame && decodeFrame(got.frame);
        if (!f) return;
        onUdp.push(f);
        dc.send(JSON.stringify({ type: "ack", num: f.num, bytes: f.data.byteLength }));
      });
      await pc.setLocalDescription(await pc.createOffer());
      await v.until(() => pc.iceGatheringState === "complete" || undefined, "the viewer's candidates");
      v.send({ type: "rtc", sdp: pc.localDescription!.sdp });
      const answer = await v.until(() => v.controls.find((c) => c.type === "rtc"), "the answer", 8000);
      await pc.setRemoteDescription({ type: "answer", sdp: String(answer.sdp) });
      await v.until(() => v.controls.find((c) => c.type === "via" && c.via === "udp"), "via udp", 12_000);
      // A second offer in the same session is ignored.
      v.send({ type: "rtc", sdp: pc.localDescription!.sdp });
      const onSocket = v.frames.length;
      await v.until(() => onUdp.length >= 20 || undefined, "frames on the data channel", 8000);
      // From a keyframe, numbered on from the socket's, and acknowledged there: the helper is not held.
      expect(onUdp[0]!.key).toBe(true);
      expect(onUdp[0]!.num).toBeGreaterThan(v.frames.at(-1)?.num ?? 0);
      expect(v.frames.length - onSocket).toBeLessThanOrEqual(2);
      expect(v.controls.filter((c) => c.type === "rtc")).toHaveLength(1);
      expect(logLines(logFile).filter((l) => l.type === "hold")).toEqual([]);
      // Input comes on its own channel; anything else there is not taken.
      await v.until(() => typing.readyState === "open" || undefined, "the input channel");
      typing.send(JSON.stringify({ type: "mode", mode: "pictures" }));
      typing.send(JSON.stringify({ type: "key", code: "KeyA", key: "a", down: true }));
      await v.until(() => logLines(logFile).some((l) => l.type === "key") || undefined, "the key");
      expect(logLines(logFile).filter((l) => l.type === "mode")).toEqual([]);
      // The viewer's channel goes: the host says so and the frames come on the socket again, from a keyframe.
      void pc.close();
      const back = await v.until(() => v.controls.find((c) => c.type === "via" && c.via === "ws"), "back on the socket", 12_000);
      expect(String(back.reason)).toStartWith("udp: ");
      const from = v.framesAt[v.controls.indexOf(back)]!;
      await v.until(() => v.frames.length > from + 5 || undefined, "frames on the socket again");
      expect(v.frames[from]!.key).toBe(true);
      // The key's release was to come on the channel that is gone: the host let go of it.
      expect(logLines(logFile).filter((l) => l.type === "key").map((l) => l.down)).toEqual([true, false]);
      expect(h.service.list()).toHaveLength(1);
      v.ws.close();
      await v.closed;
    } finally {
      void pc.close();
      h.stop();
    }
  }, 30_000);

  test("keys that belong together arrive as one message and reach the helper in order", async () => {
    const h = host(logFile, dir);
    try {
      const { v } = await h.open();
      const r = await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      expect(r.keys).toBe(true);
      const before = logLines(logFile).length;
      v.send({ type: "keys", keys: [{ code: "Digit5", key: "5", down: true }, { code: "Digit5", key: "5", down: false }] });
      const seen = await v.until(() => { const l = logLines(logFile).slice(before).filter((x) => x.type === "key"); return l.length >= 2 ? l : undefined; }, "both");
      expect(seen.map((l) => [l.code, l.key, l.down])).toEqual([["Digit5", "5", true], ["Digit5", "5", false]]);
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });

  test("Caps Lock with its state goes to the helper as it is, held by nobody; without one it is a key", async () => {
    const h = host(logFile, dir);
    const before = logLines(logFile).length;
    const keys = () => logLines(logFile).slice(before).filter((l) => l.type === "key").map((l) => [l.code, l.down, l.caps]);
    try {
      const { v } = await h.open({}, { channel: true });
      await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      v.send({ type: "key", code: "CapsLock", key: "", down: true, repeats: true, caps: true });
      v.send({ type: "key", code: "KeyA", key: "A", down: true, caps: true });
      v.send({ type: "key", code: "KeyA", key: "A", down: false });
      // Longer than a held key is waited for: no release of the lock comes between.
      await Bun.sleep(700);
      v.send({ type: "key", code: "CapsLock", key: "", down: false, caps: false });
      v.send({ type: "key", code: "CapsLock", key: "", down: true, caps: "x" });
      await v.until(() => keys().length >= 5 || undefined, "five keys");
      expect(keys()).toEqual([["CapsLock", true, true], ["KeyA", true, undefined], ["KeyA", false, undefined], ["CapsLock", false, false], ["CapsLock", true, undefined]]);
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });

  test("across a channel a key whose release is late is let go before the desktop repeats it, and a held key repeats by the viewer's own", async () => {
    const h = host(logFile, dir);
    const before = logLines(logFile).length;
    const keys = () => logLines(logFile).slice(before).filter((l) => l.type === "key").map((l) => `${l.down ? "down" : "up"} ${l.code}`);
    try {
      const { v } = await h.open({}, { channel: true });
      await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      v.send({ type: "key", code: "ShiftLeft", key: "", down: true, repeats: true });
      v.send({ type: "key", code: "Digit5", key: "5", down: true, repeats: true });
      await v.until(() => keys().includes("up Digit5") || undefined, "let go by the host");
      // The viewer still holds it: each repeat is one more press; its own release then has nothing left to do.
      v.send({ type: "key", code: "Digit5", key: "5", down: true, repeats: true });
      v.send({ type: "key", code: "Digit5", key: "5", down: false });
      v.send({ type: "key", code: "ShiftLeft", key: "", down: false });
      await v.until(() => keys().includes("up ShiftLeft") || undefined, "shift let go");
      expect(keys()).toEqual(["down ShiftLeft", "down Digit5", "up Digit5", "down Digit5", "up Digit5", "up ShiftLeft"]);
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });

  test("the UDP path is not offered unless the host turns it on, and an offer is then ignored", async () => {
    let asked = 0;
    const h = host(logFile, dir, { udp: async () => { asked++; throw new Error("not to be called"); } });
    try {
      const { v } = await h.open();
      const r = await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      expect(r).not.toHaveProperty("udp");
      v.send({ type: "rtc", sdp: "v=0" });
      v.send({ type: "ping" });
      await v.until(() => v.controls.find((c) => c.type === "pong"), "pong");
      expect(asked).toBe(0);
      expect(v.controls.filter((c) => c.type === "rtc" || c.type === "via")).toEqual([]);
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });

  test("a UDP path that stops delivering is left for the socket without the viewer doing anything", async () => {
    let closedWith = "";
    // A path that opens, takes every chunk and delivers none of them.
    const udp: DesktopServiceOptions["udp"] = async (_sdp, _stun, ev) => {
      setTimeout(ev.onOpen, 50);
      return { answer: "v=0 fake", send: () => true, buffered: () => 0, route: () => "udp fake", close: () => void (closedWith = "closed") };
    };
    const h = host(logFile, dir, { config: { udp: true, stun: ["stun:stun.example.net:3478"] }, udp, statsMs: 200 });
    try {
      const { v } = await h.open();
      const r = await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
      expect(r.udp).toEqual({ iceServers: [{ urls: "stun:stun.example.net:3478" }], input: true });
      v.send({ type: "rtc", sdp: "v=0 viewer" });
      await v.until(() => v.controls.find((c) => c.type === "via" && c.via === "udp"), "via udp");
      const back = await v.until(() => v.controls.find((c) => c.type === "via" && c.via === "ws"), "back on the socket", 8000);
      expect(back.reason).toBe("udp: stalled");
      expect(closedWith).toBe("closed");
      const from = v.framesAt[v.controls.indexOf(back)]!;
      await v.until(() => v.frames.length > from + 3 || undefined, "frames on the socket again");
      expect(v.frames[from]!.key).toBe(true);
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  }, 20_000);

  test("an unknown message is ignored, as an older host ignores visible and bye", async () => {
    const h = host(logFile, dir);
    try {
      const { v } = await h.open();
      await ready(v);
      v.send({ type: "something-new", x: 1 });
      await Bun.sleep(100);
      expect(h.service.list()).toHaveLength(1);
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });

  test("a hidden page drops the helper to 2 fps and keeps the bitrate; shown again, the full rate and a keyframe", async () => {
    writeFileSync(logFile, "");
    // 2 Mbit/s and 300 KB frames never acknowledged: one frame fills the 250 KB budget and holds the helper, and
    // a shown page's next tick would step the bitrate down. The fake sends nothing before the page is hidden
    // (its first `fps` line), so every tick that sees the full path is a hidden one.
    const h = host(logFile, dir, { statsMs: 100, config: { bitrateKbps: 2000 }, env: { FAKE_HELPER_FRAME: "300000", FAKE_HELPER_WAIT_FPS: "1" } });
    try {
      const { v } = await h.open({}, { ack: false });
      await ready(v);
      v.send({ type: "visible", visible: false });
      await v.until(() => logLines(logFile).some((l) => l.type === "fps" && l.fps === 2) || undefined, "fps 2");
      await v.until(() => v.controls.filter((c) => c.type === "stats" && (c.held as number) > 0.25).length >= 3 || undefined, "three ticks held past the step threshold");
      expect(logLines(logFile).some((l) => l.type === "bitrate")).toBe(false);
      expect(v.controls.filter((c) => c.type === "stats").every((c) => c.targetKbps === 2000)).toBe(true);
      v.send({ type: "visible", visible: true });
      await v.until(() => logLines(logFile).some((l) => l.type === "fps" && l.fps === 30) || undefined, "fps 30");
      // The next line of the helper's log, which it may not have written yet.
      await v.until(() => logLines(logFile).some((l) => l.type === "keyframe") || undefined, "a keyframe");
      const after = logLines(logFile);
      expect(after.findIndex((l) => l.type === "keyframe")).toBeGreaterThan(after.findIndex((l) => l.type === "fps" && l.fps === 30));
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });

  test("full is offered once the host knows its screen is wider than sharp, and sends its own pixels", async () => {
    writeFileSync(logFile, "");
    const h = host(logFile, dir, { env: { FAKE_HELPER_SOURCE: "2880x1800" } });
    try {
      expect(h.service.status().qualities).toEqual(["auto", "sharp", "balanced", "smooth"]);
      const a = await h.open();
      expect(await ready(a.v)).toMatchObject({ sourceWidth: 2880, sourceHeight: 1800 });
      expect(h.service.status().qualities).toEqual(["auto", "full", "sharp", "balanced", "smooth"]);
      a.v.ws.close();
      await a.v.closed;
      writeFileSync(logFile, "");
      const b = await h.open({ quality: "full" });
      expect(await ready(b.v)).toMatchObject({ quality: "full" });
      const args = (logLines(logFile).find((l) => l.type === "args")!.args as string[]).join(" ");
      expect(args).toContain("--max-width 3840");
      expect(args).toContain("--pictures-max-width 1920");
      expect(args).toContain("--bitrate 8000");
      b.v.ws.close();
      await b.v.closed;
    } finally {
      h.stop();
    }
    // A Mac's probe knows the screen before any session; an operator's explicit width keeps full away when it is sharp's.
    const mac = host(logFile, dir, { probe: { ...PROBE, screenWidth: 2880, screenHeight: 1800 } });
    const capped = host(logFile, dir, { probe: { ...PROBE, screenWidth: 2880, screenHeight: 1800 }, config: { widthCap: 1920 } });
    const narrow = host(logFile, dir, { probe: { ...PROBE, screenWidth: 1920, screenHeight: 1080 } });
    try {
      expect(mac.service.status().qualities).toContain("full");
      expect(capped.service.status().qualities).not.toContain("full");
      expect(narrow.service.status().qualities).not.toContain("full");
    } finally {
      mac.stop();
      capped.stop();
      narrow.stop();
    }
  });

  test("a frame over the path's limit is never sent: a keyframe is asked for at a lower bitrate, then pictures, then the end", async () => {
    writeFileSync(logFile, "");
    // 1.1 MB frames: over a channel's 1 MiB per message, under the local socket's 4 MB.
    const h = host(logFile, dir, { env: { FAKE_HELPER_FRAME: String(1_100_000) } });
    try {
      const ch = await h.open({ quality: "sharp" }, { channel: true });
      await ready(ch.v);
      await ch.v.until(() => logLines(logFile).some((l) => l.type === "bitrate" && l.kbps === 1500) || undefined, "a lower bitrate");
      // The helper logs the keyframe request as its own line, after the bitrate's.
      await ch.v.until(() => logLines(logFile).some((l) => l.type === "keyframe") || undefined, "a keyframe asked for");
      // Every keyframe too big: halved down to the floor, then pictures (said with the reason), which are too big as well.
      expect(await ch.v.until(() => ch.v.controls.find((c) => c.type === "mode"), "pictures")).toEqual({ type: "mode", mode: "pictures", reason: REASON_TOO_LARGE });
      expect(logLines(logFile).filter((l) => l.type === "bitrate").map((l) => l.kbps)).toEqual([1500, 750, 375, 300]);
      expect(await ch.v.closed).toMatchObject({ reason: REASON_TOO_LARGE });
      expect(ch.v.controls.at(-1)).toEqual({ type: "closed", reason: REASON_TOO_LARGE });
      expect(ch.v.frames).toHaveLength(0);
      expect(h.service.list()).toHaveLength(0);
      const local = await h.open();
      await local.v.until(() => local.v.frames.length >= 1, "a large frame on the local path");
      local.v.ws.close();
      await local.v.closed;
    } finally {
      h.stop();
    }
  });

  test("a host without pictures ends a session whose keyframes never fit, saying why", async () => {
    const h = host(logFile, dir, { config: { modes: ["video"] }, env: { FAKE_HELPER_FRAME: String(1_100_000) } });
    try {
      const ch = await h.open({ quality: "smooth" }, { channel: true });
      await ready(ch.v);
      expect(await ch.v.closed).toMatchObject({ reason: REASON_TOO_LARGE });
      expect(ch.v.controls.some((c) => c.type === "mode")).toBe(false);
    } finally {
      h.stop();
    }
  });

  test("the status says when the panel asking is on this very machine", async () => {
    const service = new DesktopService({ config: CONFIG, dataDir: dir, probe: PROBE, helperArgv: FAKE, log: quiet, screen: UNLOCKED });
    const get = async (localViewer?: (req: Request, server: unknown) => boolean) => {
      const routes = createDesktopRoutes({ service, name: "workstation", ...(localViewer ? { localViewer } : {}) });
      return j(await (routes["/api/desktop"] as { GET: (req: Request, server: unknown) => Promise<Response> }).GET(new Request("http://host.test/api/desktop"), undefined));
    };
    try {
      expect((await get()).here).toBe(false);
      expect((await get(() => true)).here).toBe(true);
      expect((await get(() => false)).here).toBe(false);
    } finally {
      service.stop();
    }
  });
});

describe("sources: displays and windows", () => {
  let dir = "";
  let logFile = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "desktop-sources-test-"));
    logFile = join(dir, "helper.log");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const ready = (v: Viewer) => v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
  const sent = (type: string) => logLines(logFile).filter((l) => l.type === type);
  const mac = (o: Parameters<typeof host>[2] = {}) => host(logFile, dir, { probe: MAC_PROBE, ...o });
  /** The service's clock, moved on by hand: the gap between two switches passes without waiting it out. */
  const clock = () => {
    let skew = 0;
    return { now: () => Date.now() + skew, skip: (ms: number) => void (skew += ms) };
  };
  /**
   * Everything the viewer sent before is through: the helper logs a `keyframe` asked for last (its stdin keeps
   * order) and the service answers a `ping` last (the socket keeps order). Nothing sent before can arrive after.
   */
  const settled = async (v: Viewer) => {
    const keyframes = sent("keyframe").length;
    const pongs = v.controls.filter((c) => c.type === "pong").length;
    v.send({ type: "keyframe" });
    v.send({ type: "ping" });
    await v.until(() => (sent("keyframe").length > keyframes && v.controls.filter((c) => c.type === "pong").length > pongs) || undefined, "the viewer's messages through");
  };

  test("the status offers sources only where the helper switches, as the operator narrows them", () => {
    const linux = host(logFile, dir, { platform: "linux" });
    const full = mac();
    const displays = mac({ config: { sources: ["displays"] } });
    const none = mac({ config: { sources: [] } });
    try {
      expect(linux.service.status()).not.toHaveProperty("sources");
      expect(linux.service.status()).not.toHaveProperty("program");
      expect(full.service.status()).toMatchObject({ sources: ["displays", "windows"], program: "AI Space Screen" });
      expect(displays.service.status().sources).toEqual(["displays"]);
      expect(none.service.status()).not.toHaveProperty("sources");
    } finally {
      for (const h of [linux, full, displays, none]) h.stop();
    }
  });

  test("the viewer lists the sources and switches; each switch says the new size and a keyframe follows", async () => {
    writeFileSync(logFile, "");
    const time = clock();
    const h = mac({ now: time.now });
    try {
      const { v } = await h.open();
      expect(await ready(v)).toMatchObject({ display: 1, sourceWidth: 1280 });
      v.send({ type: "sources" });
      const list = await v.until(() => v.controls.find((c) => c.type === "sources"), "the list");
      expect((list.displays as { id: number }[]).map((d) => d.id)).toEqual([1, 2]);
      expect((list.windows as { id: number; title: string }[]).map((w) => [w.id, w.title])).toEqual([
        [101, "Shopping list"],
        [102, "Closes soon"],
      ]);
      v.send({ type: "source", display: 2 });
      const to2 = await v.until(() => v.controls.find((c) => c.type === "source"), "the switch");
      // 2880x1800 pixels, sent at the session's 1920.
      expect(to2).toEqual({ type: "source", display: 2, width: 1920, height: 1200, sourceWidth: 2880, sourceHeight: 1800 });
      const at = v.framesAt[v.controls.indexOf(to2)]!;
      await v.until(() => v.frames.length > at, "a frame of the new source");
      expect(v.frames[at]!.key).toBe(true);
      time.skip(300);
      v.send({ type: "source", window: 101 });
      expect(await v.until(() => v.controls.filter((c) => c.type === "source")[1], "the window")).toMatchObject({ window: 101, width: 800, height: 600 });
      expect(sent("source")).toEqual([
        { type: "source", display: 2 },
        { type: "source", window: 101 },
      ]);
      // A window does not change what the host says about its screen.
      expect(h.service.status().qualities).not.toContain("full");
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });

  test("a window that closes falls back to the main display with the reason, and the session goes on", async () => {
    const h = mac({ env: { FAKE_HELPER_CLOSE_MS: "50" } });
    try {
      const { v } = await h.open();
      await ready(v);
      v.send({ type: "source", window: 102 });
      const back = await v.until(() => v.controls.find((c) => c.type === "source" && c.reason), "the fallback");
      expect(back).toMatchObject({ display: 1, reason: "window closed", sourceWidth: 1280 });
      const n = v.frames.length;
      await v.until(() => v.frames.length > n + 2, "frames after the fallback");
      expect(h.service.list()).toHaveLength(1);
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });

  test("asking for the list is bounded; bad ids and kinds the host does not offer never reach the helper", async () => {
    writeFileSync(logFile, "");
    const h = mac({ config: { sources: ["displays"] } });
    try {
      const { v } = await h.open();
      await ready(v);
      v.send({ type: "sources" });
      v.send({ type: "sources" });
      v.send({ type: "sources" });
      const list = await v.until(() => v.controls.find((c) => c.type === "sources"), "the list");
      expect(list).not.toHaveProperty("windows");
      for (const bad of [{ window: 101 }, { display: "2" }, { display: 1.5 }, { display: -1 }, { display: 2 ** 33 }, {}]) v.send({ type: "source", ...bad });
      await settled(v);
      expect(sent("sources")).toHaveLength(1);
      expect(sent("source")).toEqual([]);
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
    // A host whose helper cannot switch (Linux) passes nothing on.
    writeFileSync(logFile, "");
    const linux = host(logFile, dir);
    try {
      const { v } = await linux.open();
      expect(await ready(v)).not.toHaveProperty("display");
      v.send({ type: "sources" });
      v.send({ type: "source", display: 2 });
      await settled(v);
      expect(sent("sources")).toEqual([]);
      expect(sent("source")).toEqual([]);
      expect(v.controls.some((c) => c.type === "sources" || c.type === "source")).toBe(false);
      v.ws.close();
      await v.closed;
    } finally {
      linux.stop();
    }
  });

  test("windows only: the main display is still the way back", async () => {
    writeFileSync(logFile, "");
    const time = clock();
    const h = mac({ now: time.now, config: { sources: ["windows"] } });
    try {
      const { v } = await h.open();
      await ready(v);
      v.send({ type: "source", display: 2 });
      // Past the switch gap: were display 2 passed on, the window would still go through.
      time.skip(300);
      v.send({ type: "source", window: 101 });
      await v.until(() => v.controls.find((c) => c.type === "source"), "the window");
      time.skip(300);
      v.send({ type: "source", display: 1 });
      await v.until(() => v.controls.filter((c) => c.type === "source")[1], "back to the main display");
      expect(sent("source")).toEqual([
        { type: "source", window: 101 },
        { type: "source", display: 1 },
      ]);
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });

  test("a session can begin on a remembered display; one that is gone falls back to the main display", async () => {
    writeFileSync(logFile, "");
    const h = mac({ probe: { ...MAC_PROBE, screenWidth: 1280, screenHeight: 720 } });
    try {
      const a = await h.open({ display: 2 });
      expect(await ready(a.v)).toMatchObject({ display: 2, sourceWidth: 2880 });
      expect((sent("args")[0]!.args as string[]).join(" ")).toContain("--display 2");
      // Display 2's size is not the main screen's: full stays off the list.
      expect(h.service.status().qualities).not.toContain("full");
      a.v.ws.close();
      await a.v.closed;
      const b = await h.open({ display: 9 });
      expect(await ready(b.v)).toMatchObject({ display: 1 });
      b.v.ws.close();
      await b.v.closed;
      const c = await h.open({ window: 101 });
      expect(await ready(c.v)).toMatchObject({ window: 101, width: 800 });
      c.v.ws.close();
      await c.v.closed;
    } finally {
      h.stop();
    }
  });

  test("without Screen Recording for windows the list says so", async () => {
    const h = mac({ env: { FAKE_HELPER_NO_WINDOWS: "1" } });
    try {
      const { v } = await h.open();
      await ready(v);
      v.send({ type: "sources" });
      expect(await v.until(() => v.controls.find((c) => c.type === "sources"), "the list")).toMatchObject({ windows: [], windowsNeed: "screen" });
      v.ws.close();
      await v.closed;
    } finally {
      h.stop();
    }
  });
});

describe("through a hub", () => {
  let peerServer: ReturnType<typeof Bun.serve>;
  let hubServer: ReturnType<typeof Bun.serve>;
  let hub = "";
  let peerService: DesktopService;
  let hubService: DesktopService;
  let peers: PeerHub;
  let dir = "";
  let logFile = "";

  const gone = () => Response.json({ ok: false, error: "none" }, { status: 404 });
  const lists = {
    "/api/apps": { GET: () => Response.json({ ok: true, apps: [] }) },
    "/api/services": { GET: () => Response.json({ ok: true, services: [] }) },
    "/api/widgets": { GET: () => Response.json({ ok: true, widgets: [] }) },
    "/api/agents": { GET: () => Response.json({ ok: true, agents: [] }) },
    "/api/apps/:app": { DELETE: gone },
    "/api/apps/:app/icon": { GET: gone },
    "/api/agents/:app/:agent/avatar": { GET: gone },
    "/api/widgets/:app/:name/embed": { GET: gone },
    "/api/agents/:app/:agent/chat": { POST: gone },
    "/api/agents/:app/:agent/warm": { POST: gone },
    "/api/agents/:app/:agent/sessions": { GET: gone },
    "/api/agents/:app/:agent/sessions/:sid": { GET: gone },
    "/api/agents/:app/:agent/sessions/:sid/image": { GET: gone },
    "/api/agents/:app/:agent/sessions/:sid/file": { GET: gone },
    "/api/agents/runs": { GET: gone },
    "/api/agents/:app/:agent/runs": { GET: gone },
    "/api/agents/:app/:agent/runs/:id": { GET: gone },
    "/api/agents/:app/:agent/runs/:id/events": { GET: gone },
    "/api/agents/:app/:agent/runs/:id/stop": { POST: gone },
    "/api/agents/:app/:agent/runs/:id/steer": { POST: gone },
    "/api/agents/:app/:agent/runs/:id/approvals/:rid": { POST: gone },
    "/api/agents/:app/:agent/watch": { GET: gone },
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "desktop-hub-test-"));
    logFile = join(dir, "helper.log");
    peerService = new DesktopService({ config: { ...CONFIG, passphrase: "peer-pass-1" }, dataDir: dir, probe: { ...PROBE, sources: true }, helperArgv: FAKE, env: { ...process.env, FAKE_HELPER_LOG: logFile }, log: quiet, screen: UNLOCKED });
    const peerDesktop = createDesktopRoutes({ service: peerService, name: "david" });
    peerServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: { ...peerDesktop, ...createPeerServeRoutes({ token: "s3cret", name: "david", panel: lists, agents: lists, desktop: peerDesktop }) },
      websocket: terminalWebSocket,
      fetch: () => new Response("404", { status: 404 }),
    });
    const peerBase = `http://127.0.0.1:${peerServer.port}`;
    hubService = new DesktopService({ config: { ...CONFIG, enabled: false }, dataDir: dir, log: quiet, screen: UNLOCKED });
    peers = new PeerHub([{ name: "david", url: peerBase, token: "s3cret", headers: {}, refreshMs: 10_000 }]);
    await peers.refreshAll();
    hubServer = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createDesktopRoutes({ service: hubService, name: "hub", hub: peers }), websocket: terminalWebSocket, fetch: () => new Response("404", { status: 404 }) });
    hub = `http://127.0.0.1:${hubServer.port}`;
  });
  afterAll(() => {
    peers.stop();
    peerService.stop();
    peerServer.stop(true);
    hubServer.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("the machine list shows the peer's screen", async () => {
    const s = await j(await fetch(`${hub}/api/desktop`));
    expect(s.machines).toEqual([
      { name: "hub", enabled: false, health: "ok" },
      { name: "david", peer: "david", enabled: true, health: "ok" },
    ]);
  });

  test("each peer carries the link it is reached over, when one is known", async () => {
    const asked: string[] = [];
    const listing = async (link: (peer: string) => "mesh-direct" | "mesh-relay" | "hub" | undefined) => {
      const routes = createDesktopRoutes({ service: hubService, name: "hub", hub: peers, link });
      const get = routes["/api/desktop"] as { GET: (req: Request) => Promise<Response> };
      return (await j(await get.GET(new Request("http://hub.test/api/desktop")))).machines as Record<string, unknown>[];
    };
    expect(await listing((p) => { asked.push(p); return "mesh-relay"; })).toEqual([
      { name: "hub", enabled: false, health: "ok" },
      { name: "david", peer: "david", enabled: true, health: "ok", link: "mesh-relay" },
    ]);
    expect(asked).toEqual(["david"]);
    // Not known (an incoming connection, a mesh node not reported now): no field, not a guess.
    expect((await listing(() => undefined))[1]).not.toHaveProperty("link");
  });

  test("a session on the peer, bridged by the hub, starts at the channel's bitrate", async () => {
    writeFileSync(logFile, "");
    expect((await post(hub, "/api/peers/david/desktop/sessions", { origin: hub })).status).toBe(401);
    const t = await j(await post(hub, "/api/peers/david/desktop/sessions", { origin: hub, [DESKTOP_PASSPHRASE_HEADER]: "peer-pass-1" }));
    expect(t.ok).toBe(true);
    const v = view(wsUrl(hub, "/api/peers/david/desktop/ws", t.ticket!));
    const ready = await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
    expect(ready).toMatchObject({ mode: "video", quality: "auto", path: "channel", unlocked: false });
    // Auto on the channel: the host's width, a start of 1.5 Mbit/s under its 8 Mbit/s ceiling.
    const args = (logLines(logFile).find((l) => l.type === "args")!.args as string[]).join(" ");
    expect(args).toContain("--max-width 1920");
    expect(args).toContain("--bitrate 1500");
    await v.until(() => v.frames.length >= 3, "frames over the bridge");
    v.send({ type: "key", code: "Enter", key: "", down: true });
    await v.until(() => readFileSync(logFile, "utf8").includes('"Enter"'), "input over the bridge");
    const rec = (await j(await fetch(`${hub}/api/peers/david/desktop`))).sessions as { path: string }[];
    expect(rec[0]!.path).toBe("channel");
    v.ws.close();
    await v.closed;
  });

  test("the viewer's quality reaches the peer through the hub", async () => {
    writeFileSync(logFile, "");
    const t = await j(await post(hub, "/api/peers/david/desktop/sessions", { origin: hub, [DESKTOP_PASSPHRASE_HEADER]: "peer-pass-1" }, { quality: "smooth" }));
    expect(t).toMatchObject({ ok: true, quality: "smooth" });
    const v = view(wsUrl(hub, "/api/peers/david/desktop/ws", t.ticket!));
    expect(await v.until(() => v.controls.find((c) => c.type === "ready"), "ready")).toMatchObject({ quality: "smooth", path: "channel" });
    const args = (logLines(logFile).find((l) => l.type === "args")!.args as string[]).join(" ");
    expect(args).toContain("--max-width 1280");
    expect(args).toContain("--fps 20");
    expect(args).toContain("--bitrate 800");
    v.ws.close();
    await v.closed;
  });

  test("a peer's sources work through the hub: the body is forwarded, the socket bridged", async () => {
    writeFileSync(logFile, "");
    const t = await j(await post(hub, "/api/peers/david/desktop/sessions", { origin: hub, [DESKTOP_PASSPHRASE_HEADER]: "peer-pass-1" }, { display: 2 }));
    const v = view(wsUrl(hub, "/api/peers/david/desktop/ws", t.ticket!));
    expect(await v.until(() => v.controls.find((c) => c.type === "ready"), "ready")).toMatchObject({ display: 2, path: "channel" });
    v.send({ type: "sources" });
    expect(await v.until(() => v.controls.find((c) => c.type === "sources"), "the list over the bridge")).toMatchObject({ displays: [{ id: 1 }, { id: 2 }] });
    v.send({ type: "source", window: 101 });
    expect(await v.until(() => v.controls.find((c) => c.type === "source"), "the switch over the bridge")).toMatchObject({ window: 101 });
    v.ws.close();
    await v.closed;
  });
});
