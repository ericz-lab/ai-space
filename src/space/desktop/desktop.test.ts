import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PeerHub } from "../peers/hub.ts";
import { createPeerServeRoutes } from "../peers/serve.ts";
import { terminalWebSocket } from "../terminal/api.ts";
import { DESKTOP_PASSPHRASE_HEADER, createDesktopRoutes } from "./api.ts";
import { type DesktopConfig, loadDesktopConfig, parseBitrate } from "./config.ts";
import { KIND_PICTURE, KIND_VIDEO, codecFromAnnexB, decodeFrame, encodeFrame } from "./protocol.ts";
import { DesktopService } from "./service.ts";
import { DesktopStore } from "./store.ts";

// The routes a browser uses, with a fake host helper (fake_helper.ts) in place of the screen, then through a hub.

const FAKE = [process.execPath, join(import.meta.dir, "fake_helper.ts")];
const CONFIG: DesktopConfig = { enabled: true, modes: ["video", "pictures"], maxWidth: 1920, fps: 30, bitrateKbps: 8000, viewOnly: false, passphrase: "", idleMs: 0, maxSessions: 2 };
const PROBE = { capture: true, source: "portal" as const, encoder: "x264enc", missing: [] };
const quiet = () => {};

type Viewer = {
  ws: WebSocket;
  frames: ReturnType<typeof decodeFrame>[];
  controls: Record<string, unknown>[];
  send: (m: unknown) => void;
  until: <T>(probe: () => T | undefined, what: string, ms?: number) => Promise<T>;
  closed: Promise<{ code: number; reason: string }>;
};

function view(url: string, opts: { ack?: boolean } = {}): Viewer {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const frames: Viewer["frames"] = [];
  const controls: Record<string, unknown>[] = [];
  ws.onmessage = (e) => {
    if (typeof e.data === "string") return void controls.push(JSON.parse(e.data) as Record<string, unknown>);
    const f = decodeFrame(e.data as ArrayBuffer);
    frames.push(f);
    if (f && opts.ack !== false) ws.send(JSON.stringify({ type: "ack", num: f.num, bytes: f.data.byteLength }));
  };
  const closed = new Promise<{ code: number; reason: string }>((res) => (ws.onclose = (e) => res({ code: e.code, reason: e.reason })));
  return {
    ws,
    frames,
    controls,
    send: (m) => ws.send(JSON.stringify(m)),
    until: async (probe, what, ms = 5000) => {
      const t0 = Date.now();
      for (;;) {
        const v = probe();
        if (v !== undefined && v !== false) return v as never;
        if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}; controls: ${JSON.stringify(controls)}; frames ${frames.length}`);
        await Bun.sleep(15);
      }
    },
    closed,
  };
}

const j = async (r: Response) => (await r.json()) as Record<string, unknown> & { ok: boolean; error?: string; ticket?: string; id?: string; modes?: string[] };
const post = (base: string, path: string, headers: Record<string, string> = {}) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
const wsUrl = (base: string, path: string, ticket: string) => `${base.replace(/^http/, "ws")}${path}?ticket=${encodeURIComponent(ticket)}`;

describe("config and protocol", () => {
  test("off by default, with safe defaults", () => {
    const { config, warnings } = loadDesktopConfig({});
    expect(config).toEqual({ enabled: false, modes: ["video", "pictures"], maxWidth: 1920, fps: 30, bitrateKbps: 8000, viewOnly: false, passphrase: "", idleMs: 30 * 60_000, maxSessions: 2 });
    expect(warnings).toEqual([]);
  });

  test("reads the variables and warns on the bad ones", () => {
    const { config, warnings } = loadDesktopConfig({ SPACE_DESKTOP_ENABLED: "1", SPACE_DESKTOP_MODES: "pictures", SPACE_DESKTOP_BITRATE: "1.5M", SPACE_DESKTOP_FPS: "500", SPACE_DESKTOP_VIEW_ONLY: "yes", SPACE_DESKTOP_IDLE: "soon" });
    expect(config).toMatchObject({ enabled: true, modes: ["pictures"], bitrateKbps: 1500, fps: 30, viewOnly: true, idleMs: 30 * 60_000 });
    expect(warnings.join("\n")).toContain("SPACE_DESKTOP_FPS");
    expect(warnings.join("\n")).toContain("SPACE_DESKTOP_IDLE");
    expect(loadDesktopConfig({ SPACE_DESKTOP_MODES: "video,audio" }).warnings.join()).toContain("SPACE_DESKTOP_MODES");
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
    service = new DesktopService({ config: { ...CONFIG, passphrase: "desk-pass-1" }, dataDir: dir, store: new DesktopStore(db), probe: PROBE, helperArgv: FAKE, env: { ...process.env, FAKE_HELPER_LOG: logFile }, log: quiet });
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
    expect(s).toMatchObject({ ok: true, enabled: true, source: "portal", encoder: "x264enc", modes: ["video", "pictures"], passphrase: true, machines: [{ name: "workstation", enabled: true, health: "ok" }] });
  });

  test("a session needs the same origin and the passphrase, and its ticket works once", async () => {
    expect((await post(base, "/api/desktop/sessions", { origin: "https://evil.example.com", [DESKTOP_PASSPHRASE_HEADER]: "desk-pass-1" })).status).toBe(403);
    expect((await post(base, "/api/desktop/sessions", { origin: base })).status).toBe(401);
    expect((await post(base, "/api/desktop/sessions", { origin: base, [DESKTOP_PASSPHRASE_HEADER]: "wrong-pass" })).status).toBe(401);
    const t = await j(await post(base, "/api/desktop/sessions", { origin: base, [DESKTOP_PASSPHRASE_HEADER]: "desk-pass-1" }));
    expect(t.ok).toBe(true);
    expect(t.modes).toEqual(["video", "pictures"]);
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
    expect(ready).toMatchObject({ mode: "video", modes: ["video", "pictures"], width: 1280, height: 720, encoder: "x264enc", input: true });
    await v.until(() => v.frames.length >= 5, "frames");
    expect(v.frames[0]).toMatchObject({ kind: KIND_VIDEO, key: true, num: 1 });
    expect(codecFromAnnexB(v.frames[0]!.data)).toBe("avc1.42E01F");
    expect(v.frames.slice(1, 5).every((f) => f!.kind === KIND_VIDEO && !f!.key)).toBe(true);
    expect(v.frames.map((f) => f!.num).slice(0, 5)).toEqual([1, 2, 3, 4, 5]);
    const stats = await v.until(() => v.controls.find((c) => c.type === "stats"), "stats", 3000);
    expect(stats.fps).toBeGreaterThan(0);
    expect(typeof stats.delayMs).toBe("number");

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
    // 200 kbit/s: a one-second budget of 25 KB, a dozen 2 KB frames.
    const slow = new DesktopService({ config: { ...CONFIG, bitrateKbps: 200 }, dataDir: dir, probe: PROBE, helperArgv: FAKE, env: { ...process.env, FAKE_HELPER_LOG: logFile }, log: quiet });
    const s2 = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createDesktopRoutes({ service: slow, name: "workstation" }), websocket: terminalWebSocket, fetch: () => new Response("404", { status: 404 }) });
    const b2 = `http://127.0.0.1:${s2.port}`;
    try {
      const t = await j(await post(b2, "/api/desktop/sessions", { origin: b2 }));
      const v = view(wsUrl(b2, "/api/desktop/ws", t.ticket!), { ack: false });
      await v.until(() => readFileSync(logFile, "utf8").includes('"hold"'), "hold");
      const held = v.frames.length;
      expect(held).toBeGreaterThanOrEqual(12);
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
    const failing = new DesktopService({ config: CONFIG, dataDir: dir, probe: PROBE, helperArgv: FAKE, env: { ...process.env, FAKE_HELPER_FAIL: "screen sharing was declined on the machine" }, log: quiet });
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

  test("a host with nothing to capture has the routes and says why", async () => {
    const none = new DesktopService({ config: CONFIG, dataDir: dir, probe: { capture: false, missing: ["pipewiresrc (gstreamer1.0-pipewire)"] }, log: quiet });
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
    "/api/panel/appcolor": { GET: gone },
    "/api/agents/:app/:agent/avatar": { GET: gone },
    "/api/widgets/:app/:name/embed": { GET: gone },
    "/api/agents/:app/:agent/chat": { POST: gone },
    "/api/agents/:app/:agent/sessions": { GET: gone },
    "/api/agents/:app/:agent/sessions/:sid": { GET: gone },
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
    peerService = new DesktopService({ config: { ...CONFIG, passphrase: "peer-pass-1" }, dataDir: dir, probe: PROBE, helperArgv: FAKE, env: { ...process.env, FAKE_HELPER_LOG: logFile }, log: quiet });
    const peerDesktop = createDesktopRoutes({ service: peerService, name: "david" });
    peerServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: { ...peerDesktop, ...createPeerServeRoutes({ token: "s3cret", name: "david", panel: lists, agents: lists, desktop: peerDesktop }) },
      websocket: terminalWebSocket,
      fetch: () => new Response("404", { status: 404 }),
    });
    const peerBase = `http://127.0.0.1:${peerServer.port}`;
    hubService = new DesktopService({ config: { ...CONFIG, enabled: false }, dataDir: dir, log: quiet });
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

  test("a session on the peer, bridged by the hub, takes the channel's settings", async () => {
    writeFileSync(logFile, "");
    expect((await post(hub, "/api/peers/david/desktop/sessions", { origin: hub })).status).toBe(401);
    const t = await j(await post(hub, "/api/peers/david/desktop/sessions", { origin: hub, [DESKTOP_PASSPHRASE_HEADER]: "peer-pass-1" }));
    expect(t.ok).toBe(true);
    const v = view(wsUrl(hub, "/api/peers/david/desktop/ws", t.ticket!));
    const ready = await v.until(() => v.controls.find((c) => c.type === "ready"), "ready");
    expect(ready).toMatchObject({ mode: "video" });
    // The helper was started with the channel's width and bitrate.
    const args = (JSON.parse(readFileSync(logFile, "utf8").split("\n")[0]!) as { args: string[] }).args.join(" ");
    expect(args).toContain("--max-width 1280");
    expect(args).toContain("--bitrate 1000");
    await v.until(() => v.frames.length >= 3, "frames over the bridge");
    v.send({ type: "key", code: "Enter", key: "", down: true });
    await v.until(() => readFileSync(logFile, "utf8").includes('"Enter"'), "input over the bridge");
    const rec = (await j(await fetch(`${hub}/api/peers/david/desktop`))).sessions as { path: string }[];
    expect(rec[0]!.path).toBe("channel");
    v.ws.close();
    await v.closed;
  });
});
