import { describe, expect, test } from "bun:test";
import { CHECK_AFTER_MS, CHECK_DOUBT_NOTICE, EARLY_CHECK_AFTER_MS, CHECK_NOTICE, checkLine, type Clock, CONFIRM_TIMEOUT_MS, doubtLine, FRAMES_HOLD_MAX_MS, FRAMES_RESUME_MS, isChange, type LiveHost, LiveSession, MAX_UNATTENDED_CALLS, NUDGE_AFTER_MS, NUDGE_LINE, QUIET_CAP_MS, RESUME_AFTER_MS, SETTLE_MAX_MS, SETTLE_MS, SHARP_WIDTH, type SessionOptions, type SessionRow, type SharpVia, SHOT_TIMEOUT_MS, SPEAKING_RECENT_MS, START_DELAY_MS, spokenAnswer } from "./session.ts";
import { EVIDENCE_POLL_MS, EVIDENCE_SNAP_CAP_MS, EVIDENCE_WIDTH, EVIDENCE_WINDOW_WIDTH, LATE_NOTE, PROVED_NOTE, SETTLE_TABLE } from "./evidence.ts";
import type { TraceSink } from "./trace.ts";
import { screenshotTool } from "./tools/screenshot.ts";
import { answerTool, confirmTool } from "./tools/confirm.ts";
import { operateTool, stopOperatingTool } from "./tools/operate.ts";
import { FakeOperatorModel, type OperatorScript } from "./fake_model.ts";
import { type AppWindow, Cancelled, type AxSnapshot, type DeskHost, type DeskInput, type Effect, type RealtimeAdapter, type RealtimeEvent, type RealtimeOpen, type RealtimeSession, type Scheduling, type ServerMessage, type Tool, type ToolContext } from "./types.ts";

// ───────────── fakes ─────────────

class FakeClock implements Clock {
  t = 1_000_000;
  private seq = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  now() {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number) {
    const id = ++this.seq;
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  }
  clearTimeout(id: unknown) {
    this.timers.delete(id as number);
  }
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.timers.delete(next[0]);
      this.t = next[1].at;
      next[1].fn();
    }
    this.t = end;
  }
}

type Sent = { kind: "audio" | "frame"; bytes: number } | { kind: "image"; text?: string } | { kind: "text"; text: string } | { kind: "result"; id: string; result: unknown; scheduling: Scheduling };

class FakeRealtime implements RealtimeSession {
  sent: Sent[] = [];
  closed = false;
  constructor(readonly o: RealtimeOpen) {}
  emit(e: RealtimeEvent) {
    this.o.onEvent(e);
  }
  sendAudio(pcm: Uint8Array) {
    this.sent.push({ kind: "audio", bytes: pcm.byteLength });
  }
  sendFrame(jpeg: Uint8Array) {
    this.sent.push({ kind: "frame", bytes: jpeg.byteLength });
  }
  sendImage(_jpeg: Uint8Array, text?: string) {
    this.sent.push({ kind: "image", ...(text ? { text } : {}) });
  }
  sendText(text: string) {
    this.sent.push({ kind: "text", text });
  }
  sendToolResult(call: { id: string }, result: unknown, scheduling: Scheduling) {
    this.sent.push({ kind: "result", id: call.id, result, scheduling });
  }
  close() {
    this.closed = true;
  }
  results() {
    return this.sent.filter((s): s is Extract<Sent, { kind: "result" }> => s.kind === "result");
  }
}

class FakeAdapter implements RealtimeAdapter {
  sessions: FakeRealtime[] = [];
  fail = false;
  async open(o: RealtimeOpen) {
    if (this.fail) throw new Error("vendor down");
    const s = new FakeRealtime(o);
    this.sessions.push(s);
    return s;
  }
  get last() {
    return this.sessions.at(-1)!;
  }
}

class FakeHost implements LiveHost {
  width = 1920;
  height = 1080;
  input = true;
  inputWhy: string | undefined = undefined;
  ax = true;
  targetedInput = true;
  display = 7;
  closes = 0;
  shots = 0;
  inputs: DeskInput[] = [];
  private frame?: (j: Uint8Array) => void;
  private user?: (k: "pointer" | "key") => void;
  private closedCb?: (r?: string) => void;
  onFrame(cb: (j: Uint8Array) => void) {
    this.frame = cb;
  }
  onUserInput(cb: (k: "pointer" | "key") => void) {
    this.user = cb;
  }
  onClosed(cb: (r?: string) => void) {
    this.closedCb = cb;
  }
  /** "fail": the screenshot rejects; "hang": it never settles. */
  shotMode: "ok" | "fail" | "hang" = "ok";
  widths: (number | undefined)[] = [];
  async screenshot(maxWidth?: number) {
    this.shots++;
    this.widths.push(maxWidth);
    if (this.shotMode === "fail") throw new Error("capture failed");
    if (this.shotMode === "hang") await new Promise(() => {});
    return { jpeg: new Uint8Array([1, 2, 3]), width: 1920, height: 1080 };
  }
  send(i: DeskInput) {
    this.inputs.push(i);
  }
  async frontmostApp() {
    return { app: "TextEdit" };
  }
  async axSnapshot(): Promise<AxSnapshot> {
    return { id: "s1", app: "TextEdit", complete: true, refCount: 0, tree: { role: "window" } };
  }
  async axAct() {}
  async axFocused() {
    return null;
  }
  opened: string[] = [];
  async openApp(name: string) {
    this.opened.push(name);
    return { app: name, pid: 200, launched: true, windows: 1 };
  }
  async windowAt() {
    return { window: 1, pid: 200, app: "TextEdit" };
  }
  /** The target windows' pictures asked for (`windowShot`), and what `appWindows` answers. */
  windowShots: number[] = [];
  windowList: AppWindow[] = [{ id: 77, title: "LD page", frame: [0.1, 0.1, 0.5, 0.5], onScreen: false, shown: 0, ax: true }];
  async appWindows() {
    return this.windowList;
  }
  /** The next this many `windowShot` calls fail (a capture during a slide of desktops). */
  shotFails = 0;
  async windowShot(window: number, maxWidth?: number) {
    this.windowShots.push(window);
    if (this.shotFails > 0) {
      this.shotFails--;
      throw new Error("the window could not be captured");
    }
    this.widths.push(maxWidth);
    return { jpeg: new Uint8Array([9, 9]), width: 500, height: 300 };
  }
  pressedIn: { window: number; x: number; y: number; name?: string }[] = [];
  async axPressIn(_pid: number, window: number, x: number, y: number, o: { name?: string } = {}) {
    this.pressedIn.push({ window, x, y, ...(o.name ? { name: o.name } : {}) });
    return { role: "button", ...(o.name ? { name: o.name } : {}), action: "press" as const };
  }
  async axScrollIn() {
    return { how: "reveal" as const, role: "group" };
  }
  async axTypeIn(_pid: number, _w: number, text: string) {
    return { how: "value" as const, role: "textField", readBack: { length: text.length, equals: true } };
  }
  async typeText(_pid: number, o: { text: string; how: "paste" | "chunks" | "ax"; road: "private" | "event" }) {
    return { how: o.how, road: o.road, role: "AXTextArea", ms: 5, before: "", after: o.text };
  }
  async readFocused(_pid: number) {
    return { role: "AXTextArea", text: "" };
  }
  async axEditableNear(_pid: number, x: number, y: number) {
    return { role: "textarea", box: [x - 0.1, y - 0.05, 0.2, 0.1] as [number, number, number, number], distance: 0 };
  }
  fronts: number[] = [];
  async frontBegin(_pid: number, window: number) {
    this.fronts.push(window);
    return { token: "f1", raiseMs: 100, how: "test", waitedMs: 0, prev: "Finder", desktop: false };
  }
  async frontEnd() {
    return { restored: true, frontMs: 300, raiseMs: 100, backMs: 80, heldMs: 220 };
  }
  async axFocusedIn() {
    return null;
  }
  pressed: number[] = [];
  async axPressAt(pid: number) {
    this.pressed.push(pid);
    return { role: "button", name: "Save", action: "press" as const };
  }
  async axFindNamed(_pid: number, x: number, y: number, name: string) {
    return { role: "button", name, box: [x, y, 0.01, 0.01] as [number, number, number, number], distance: 0 };
  }
  clicks: string[] = [];
  async inputBy(road: "private" | "borrow", pid: number) {
    this.clicks.push(`${road} ${pid}`);
    return { rung: road, ms: 42 };
  }
  deskActions = ["show_desktop", "hide"] as const;
  desks: string[] = [];
  async desk(action: string, o?: { app?: string }) {
    this.desks.push(action);
    return { app: o?.app ?? "TextEdit", pid: 200, changed: true };
  }
  close() {
    this.closes++;
  }
  pushFrame() {
    this.frame?.(new Uint8Array(10));
  }
  personTyped() {
    this.user?.("key");
  }
  lock() {
    this.closedCb?.("screen locked");
  }
}

class FakeSocket {
  messages: ServerMessage[] = [];
  binary: number[] = [];
  closed: { code: number; reason: string } | undefined;
  send(m: string | Uint8Array) {
    if (typeof m === "string") this.messages.push(JSON.parse(m) as ServerMessage);
    else this.binary.push(m.byteLength);
  }
  close(code: number, reason: string) {
    this.closed = { code, reason };
  }
  of<T extends ServerMessage["type"]>(type: T) {
    return this.messages.filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);
  }
  states() {
    return this.of("state").map((m) => m.state);
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** A tool whose runs the test drives by hand. */
function handTool(name: string, lane: "serial" | "background" = "serial", scheduling: Scheduling = "silent", effect: Effect = "screen") {
  const runs: { args: Record<string, unknown>; ctx: ToolContext; finish: (v: unknown) => void; fail: (e: Error) => void }[] = [];
  const tool: Tool = {
    decl: { name, description: name, parameters: { type: "object" } },
    lane,
    scheduling,
    effect,
    run: (args, ctx) =>
      new Promise((resolve, reject) => {
        runs.push({ args, ctx, finish: resolve, fail: reject });
        ctx.signal.addEventListener("abort", () => reject(new Cancelled()));
      }),
  };
  return { tool, runs };
}

/**
 * `via` defaults to the client turn here: most tests below were written for it; "the sharp screenshot as a
 * video frame" covers the other. The evidence (did the screen change) is off unless a test turns it on: the
 * tests before it count the host's screenshots, and the evidence takes small ones of its own.
 */
function setup(o: { tools?: Tool[]; idleMs?: number; maxMs?: number; via?: SharpVia; trace?: TraceSink; foreground?: boolean; evidence?: SessionOptions["evidence"]; operator?: SessionOptions["operator"] } = {}) {
  const clock = new FakeClock();
  const adapter = new FakeAdapter();
  const host = new FakeHost();
  const socket = new FakeSocket();
  const rows: SessionRow[] = [];
  let ends = 0;
  const session = new LiveSession({
    id: "ld1",
    socket,
    model: "gem/live",
    adapter,
    openHost: async () => host,
    tools: o.tools ?? [],
    config: { idleMs: o.idleMs ?? 120_000, maxMs: o.maxMs ?? 1_800_000, viewOnly: false, ...(o.foreground ? { foreground: true } : {}) },
    clock,
    record: (r) => rows.push(r),
    onEnd: () => ends++,
    sharp: { via: o.via ?? "turn" },
    evidence: o.evidence ?? false,
    ...(o.trace ? { trace: o.trace } : {}),
    ...(o.operator ? { operator: o.operator } : {}),
  });
  const start = async () => {
    session.handleText(JSON.stringify({ type: "start", language: "en" }));
    await tick();
    await tick();
  };
  const call = (id: string, name: string, args: Record<string, unknown> = {}) => adapter.last.emit({ type: "toolCall", calls: [{ id, name, args }] });
  return { clock, adapter, host, socket, rows, session, start, call, ends: () => ends };
}

const closedBoth = (s: ReturnType<typeof setup>) => {
  expect(s.adapter.last.closed).toBe(true);
  expect(s.host.closes).toBe(1);
  expect(s.socket.of("closed").length).toBe(1);
  expect(s.rows.length).toBe(1);
  expect(s.ends()).toBe(1);
};

// ───────────── tests ─────────────

describe("opening", () => {
  test("start opens host and model, then ready and state; mic and frames go up", async () => {
    const s = setup();
    await s.start();
    expect(s.socket.messages[0]).toEqual({ type: "state", state: "connecting" });
    const ready = s.socket.of("ready")[0]!;
    expect(ready).toMatchObject({ id: "ld1", model: "gem/live", input: true, ax: true, screen: { width: 1920, height: 1080 }, display: 7 });
    expect(s.socket.states().at(-1)).toBe("listening");
    expect(s.adapter.last.o.language).toBe("en");
    s.session.handleBinary(new Uint8Array(3200));
    s.host.pushFrame();
    expect(s.adapter.last.sent).toEqual([{ kind: "audio", bytes: 3200 }, { kind: "frame", bytes: 10 }]);
  });

  test("a first message that is not start is refused", () => {
    const s = setup();
    s.session.handleText(JSON.stringify({ type: "text", text: "hi" }));
    expect(s.socket.of("error")[0]?.code).toBe("invalid_request");
    expect(s.socket.closed?.code).toBe(4400);
    // The model was never asked: no row.
    expect(s.rows.length).toBe(0);
  });

  test("no start within the deadline ends it", () => {
    const s = setup();
    s.clock.advance(10_000);
    expect(s.socket.of("error")[0]?.code).toBe("invalid_request");
    expect(s.session.isEnded).toBe(true);
  });

  test("a model that cannot be opened ends with unavailable, the host closed and one row", async () => {
    const s = setup();
    s.adapter.fail = true;
    await s.start();
    expect(s.socket.of("error")[0]?.code).toBe("unavailable");
    expect(s.host.closes).toBe(1);
    expect(s.rows).toHaveLength(1);
    expect(s.rows[0]!.ok).toBe(false);
  });
});

describe("the event loop never waits for a tool", () => {
  test("a tool that never resolves does not stop captions and audio", async () => {
    const hang: Tool = { decl: { name: "hang", description: "", parameters: {} }, lane: "serial", scheduling: "silent", effect: "screen", run: () => new Promise(() => {}) };
    const s = setup({ tools: [hang] });
    await s.start();
    s.call("1", "hang");
    await tick();
    expect(s.socket.states().at(-1)).toBe("acting");
    s.adapter.last.emit({ type: "transcript", role: "assistant", text: "working on it", final: true });
    s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    s.adapter.last.emit({ type: "transcript", role: "user", text: "and also", final: true });
    expect(s.socket.of("caption").map((c) => c.text)).toEqual(["working on it", "and also"]);
    expect(s.socket.binary).toEqual([480]);
    // An interrupt still clears it, and the model hears it was cancelled.
    s.adapter.last.emit({ type: "interrupted" });
    expect(s.adapter.last.results()).toEqual([{ kind: "result", id: "1", result: { cancelled: true, reason: "the person interrupted" }, scheduling: "silent" }]);
  });
});

describe("the action queue", () => {
  test("serial tools run one at a time in call order; background starts at once", async () => {
    const a = handTool("a");
    const b = handTool("b");
    const bg = handTool("bg", "background", "when_idle");
    const s = setup({ tools: [a.tool, b.tool, bg.tool] });
    await s.start();
    s.adapter.last.emit({ type: "toolCall", calls: [{ id: "1", name: "a", args: { n: 1 } }, { id: "2", name: "b", args: {} }, { id: "3", name: "bg", args: {} }] });
    await tick();
    expect(a.runs).toHaveLength(1);
    expect(b.runs).toHaveLength(0);
    expect(bg.runs).toHaveLength(1);
    a.runs[0]!.finish({ ok: 1 });
    await tick();
    expect(b.runs).toHaveLength(1);
    b.runs[0]!.fail(new Error("no such button"));
    bg.runs[0]!.finish("summary");
    await tick();
    expect(s.adapter.last.results()).toEqual([
      { kind: "result", id: "1", result: { ok: 1 }, scheduling: "silent" },
      // A failure of a silent tool is told when the model stops talking.
      { kind: "result", id: "2", result: { error: "no such button" }, scheduling: "when_idle" },
      { kind: "result", id: "3", result: "summary", scheduling: "when_idle" },
    ]);
    expect(s.socket.states().at(-1)).toBe("listening");
  });

  test("an unknown tool is answered at once", async () => {
    const s = setup();
    await s.start();
    s.call("9", "nope");
    expect(s.adapter.last.results()[0]).toMatchObject({ id: "9", result: { error: "there is no tool named nope" } });
  });

  test("interrupt aborts the running tool, drops the waiting, answers each cancelled, flushes", async () => {
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.adapter.last.emit({ type: "toolCall", calls: [{ id: "1", name: "a", args: {} }, { id: "2", name: "a", args: {} }] });
    await tick();
    const signal = a.runs[0]!.ctx.signal;
    s.adapter.last.emit({ type: "interrupted" });
    expect(signal.aborted).toBe(true);
    expect(s.socket.of("flush")).toHaveLength(1);
    expect(s.adapter.last.results().map((r) => [r.id, r.result])).toEqual([
      ["1", { cancelled: true, reason: "the person interrupted" }],
      ["2", { cancelled: true, reason: "the person interrupted" }],
    ]);
    await tick();
    expect(a.runs).toHaveLength(1);
    // The lane is free for what comes next.
    s.call("3", "a");
    await tick();
    expect(a.runs).toHaveLength(2);
  });

  test("the client's interrupt also tells the model", async () => {
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.call("1", "a");
    await tick();
    s.session.handleText(JSON.stringify({ type: "interrupt" }));
    expect(s.socket.of("flush")).toHaveLength(1);
    expect(a.runs[0]!.ctx.signal.aborted).toBe(true);
    expect(s.adapter.last.sent.some((m) => m.kind === "text" && m.text.startsWith("The person stopped you"))).toBe(true);
  });

  test("toolCancel withdraws calls without an answer", async () => {
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.adapter.last.emit({ type: "toolCall", calls: [{ id: "1", name: "a", args: {} }, { id: "2", name: "a", args: {} }] });
    await tick();
    s.adapter.last.emit({ type: "toolCancel", ids: ["2"] });
    a.runs[0]!.finish("done");
    await tick();
    expect(a.runs).toHaveLength(1);
    expect(s.adapter.last.results().map((r) => r.id)).toEqual(["1"]);
    s.adapter.last.emit({ type: "toolCancel", ids: ["1"] });
  });

  test("one sharp screenshot after a batch in which tools asked for it", async () => {
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.adapter.last.emit({ type: "toolCall", calls: [{ id: "1", name: "a", args: {} }, { id: "2", name: "a", args: {} }] });
    await tick();
    a.runs[0]!.ctx.show({ phase: "start", kind: "click", label: "click Save" });
    a.runs[0]!.ctx.wantScreenshot();
    a.runs[0]!.finish(null);
    await tick();
    a.runs[1]!.ctx.wantScreenshot();
    a.runs[1]!.finish(null);
    await tick();
    await tick();
    expect(s.host.shots).toBe(1);
    expect(s.adapter.last.sent.filter((m) => m.kind === "image")).toEqual([{ kind: "image", text: "screen after: click Save, a" }]);
    // The overlay's card the tool left open is closed by the session.
    expect(s.socket.of("action")).toEqual([
      { type: "action", id: "1.1", phase: "start", kind: "click", label: "click Save" },
      { type: "action", id: "1.1", phase: "done", kind: "click", label: "click Save" },
    ]);
  });

  test("each start of a tool's lines is a card of its own; its end reuses the start's id", async () => {
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.call("7", "a");
    await tick();
    const ctx = a.runs[0]!.ctx;
    ctx.show({ phase: "start", kind: "click", label: "click 1" });
    ctx.show({ phase: "done", kind: "click", label: "click 1" });
    ctx.show({ phase: "start", kind: "type", label: "type 3 characters" });
    ctx.show({ phase: "failed", kind: "type", label: "type 3 characters" });
    expect(s.socket.of("action").map((m) => `${m.id} ${m.phase}`)).toEqual(["7.1 start", "7.1 done", "7.2 start", "7.2 failed"]);
  });

  test("a brief front is traced and said on the operator channel with its app and time", async () => {
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.call("7", "a");
    await tick();
    a.runs[0]!.ctx.front?.({ app: "Google Chrome", window: 22350, frontMs: 400, raiseMs: 250, backMs: 110, restored: true, desktop: true, how: "LaunchServices", waitedMs: 0 });
    expect(s.socket.of("operator")).toEqual([{ type: "operator", phase: "front", text: "Google Chrome", ms: 650 }]);
    expect(s.session.trace.events.find((e) => e.ev === "front")).toMatchObject({ app: "Google Chrome", frontMs: 400, restored: true, desktop: true });
    a.runs[0]!.finish(null);
  });

  test("the screenshot waits while the model speaks (an image cuts its turn)", async () => {
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.call("1", "a");
    await tick();
    s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    a.runs[0]!.ctx.wantScreenshot();
    a.runs[0]!.finish(null);
    await tick();
    await tick();
    expect(s.host.shots).toBe(1);
    const images = () => s.adapter.last.sent.filter((m) => m.kind === "image");
    expect(images()).toHaveLength(0);
    s.clock.advance(200);
    s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    s.clock.advance(299);
    expect(images()).toHaveLength(0);
    s.clock.advance(1);
    expect(images()).toEqual([{ kind: "image", text: "screen after: a" }]);
    // Or at once on turnComplete.
    s.call("2", "a");
    await tick();
    s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    a.runs[1]!.ctx.wantScreenshot();
    a.runs[1]!.finish(null);
    await tick();
    await tick();
    expect(images()).toHaveLength(1);
    s.adapter.last.emit({ type: "turnComplete" });
    expect(images()).toHaveLength(2);
  });
});

describe("pauses", () => {
  test("the person's input pauses actions, holds the tool's input, and resumes after 3 s", async () => {
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.adapter.last.emit({ type: "toolCall", calls: [{ id: "1", name: "a", args: {} }, { id: "2", name: "a", args: {} }] });
    await tick();
    s.host.personTyped();
    expect(s.socket.states().at(-1)).toBe("paused");
    // Held: the running tool's input waits, the next tool does not start.
    a.runs[0]!.ctx.host.send({ type: "text", text: "x" });
    expect(s.host.inputs).toHaveLength(0);
    a.runs[0]!.finish(null);
    await tick();
    expect(a.runs).toHaveLength(1);
    s.clock.advance(2_000);
    s.host.personTyped();
    s.clock.advance(RESUME_AFTER_MS - 1);
    expect(s.socket.states().at(-1)).toBe("paused");
    s.clock.advance(1);
    await tick();
    expect(s.host.inputs).toEqual([{ type: "text", text: "x" }]);
    expect(a.runs).toHaveLength(2);
    const told = s.adapter.last.sent.filter((m) => m.kind === "text");
    expect(told).toHaveLength(1);
    expect(s.adapter.last.sent.some((m) => m.kind === "image" && m.text === "screen now")).toBe(true);
    expect(s.socket.states().at(-1)).toBe("acting");
  });

  test("the person's input while nothing acts pauses nothing", async () => {
    const s = setup();
    await s.start();
    s.host.personTyped();
    expect(s.socket.states()).not.toContain("paused");
  });

  test("the client's pause holds until it resumes", async () => {
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.session.handleText(JSON.stringify({ type: "pause", paused: true }));
    expect(s.socket.states().at(-1)).toBe("paused");
    s.call("1", "a");
    await tick();
    s.clock.advance(10_000);
    await tick();
    expect(a.runs).toHaveLength(0);
    s.session.handleText(JSON.stringify({ type: "pause", paused: false }));
    await tick();
    expect(a.runs).toHaveLength(1);
  });
});

describe("background work (docs/livedesk.md#two-pointers)", () => {
  test("the wrapped host a tool gets has every DeskHost member, passed through", async () => {
    // Listed against the interface: a member added to DeskHost and not here is a type error, and one the
    // wrapper leaves out fails below (the background members were once dropped that way).
    const MEMBERS = {
      width: true, height: true, input: true, inputWhy: true, ax: true, targetedInput: true, onFrame: true, onUserInput: true, screenshot: true, send: true,
      frontmostApp: true, openApp: true, windowAt: true, axFocusedIn: true, axPressAt: true, axFindNamed: true, inputBy: true, axSnapshot: true, axAct: true, axFocused: true, deskActions: true, desk: true, close: true,
      appWindows: true, windowShot: true, axPressIn: true, axScrollIn: true, axTypeIn: true, typeText: true, readFocused: true, axEditableNear: true, frontBegin: true, frontEnd: true,
    } satisfies Record<keyof DeskHost, true>;
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.call("1", "a");
    await tick();
    const h = a.runs[0]!.ctx.host;
    // inputWhy is undefined while input is allowed: passed on all the same.
    for (const k of Object.keys(MEMBERS) as (keyof DeskHost)[]) expect(h[k] === undefined && !(k === "inputWhy" && k in h) ? k : "").toBe("");
    expect(h.targetedInput).toBe(true);
    expect(await h.openApp("TextEdit")).toMatchObject({ app: "TextEdit", pid: 200 });
    expect(await h.windowAt(0.5, 0.5)).toMatchObject({ pid: 200 });
    expect(await h.axFocusedIn(200)).toBeNull();
    expect(await h.axPressAt(200, 0.5, 0.5)).toMatchObject({ role: "button", action: "press" });
    expect(s.host.pressed).toEqual([200]);
    expect(await h.axFindNamed(200, 0.5, 0.5, "Save")).toMatchObject({ name: "Save", distance: 0 });
    expect(await h.inputBy("private", 200, { kind: "click", x: 0.5, y: 0.5 })).toEqual({ rung: "private", ms: 42 });
    expect(await h.inputBy("borrow", 200, { kind: "click", x: 0.5, y: 0.5 })).toEqual({ rung: "borrow", ms: 42 });
    expect(s.host.clicks).toEqual(["private 200", "borrow 200"]);
    expect(s.host.opened).toEqual(["TextEdit"]);
    expect(h.deskActions).toContain("show_desktop");
    expect(await h.desk("hide", { app: "TextEdit" })).toMatchObject({ app: "TextEdit", pid: 200, changed: true });
    expect(s.host.desks).toEqual(["hide"]);
  });

  test("the person's input does not pause a call that works in the background; it still pauses a foreground one", async () => {
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.adapter.last.emit({ type: "toolCall", calls: [{ id: "1", name: "a", args: {} }, { id: "2", name: "a", args: {} }] });
    await tick();
    const run = a.runs[0]!;
    run.ctx.inputMode?.("background");
    s.host.personTyped();
    expect(s.socket.states()).not.toContain("paused");
    // Targeted input and element actions go out at once, beside the person's own.
    run.ctx.host.send({ type: "key", code: "KeyA", key: "a", down: true, target: { pid: 200 } });
    run.ctx.host.send({ type: "key", code: "KeyA", key: "a", down: false, target: { pid: 200 } });
    await run.ctx.host.axAct("@s1:e1", "press");
    // A system-level action the person asked for (desk) takes neither their pointer nor their keyboard.
    await run.ctx.host.desk("show_desktop");
    expect(s.host.desks).toEqual(["show_desktop"]);
    expect(s.host.inputs).toHaveLength(2);
    run.finish(null);
    await tick();
    // The next call starts in the foreground (until it says otherwise): the person's input holds it.
    expect(a.runs).toHaveLength(2);
    s.host.personTyped();
    expect(s.socket.states().at(-1)).toBe("paused");
    a.runs[1]!.ctx.host.send({ type: "pointer", x: 0.1, y: 0.1, buttons: 0 });
    expect(s.host.inputs).toHaveLength(2);
    s.clock.advance(RESUME_AFTER_MS);
    await tick();
    expect(s.host.inputs).toHaveLength(3);
  });

  test("a pause the person asks for holds background work too; Esc stops it", async () => {
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.call("1", "a");
    await tick();
    const run = a.runs[0]!;
    run.ctx.inputMode?.("background");
    s.session.handleText(JSON.stringify({ type: "pause", paused: true }));
    run.ctx.host.send({ type: "key", code: "KeyA", key: "a", down: true, target: { pid: 200 } });
    let acted = false;
    const act = run.ctx.host.axAct("@s1:e1", "press").then(() => {
      acted = true;
    });
    const desk = run.ctx.host.desk("hide", { app: "TextEdit" });
    await tick();
    expect(s.host.inputs).toHaveLength(0);
    expect(acted).toBe(false);
    expect(s.host.desks).toEqual([]);
    s.session.handleText(JSON.stringify({ type: "pause", paused: false }));
    await act;
    await desk;
    expect(s.host.inputs).toHaveLength(1);
    expect(acted).toBe(true);
    expect(s.host.desks).toEqual(["hide"]);
    // The interrupt (Esc, the hotkey) aborts the background call as any other: only releases go out after it.
    s.session.handleText(JSON.stringify({ type: "interrupt" }));
    await tick();
    expect(run.ctx.signal.aborted).toBe(true);
    run.ctx.host.send({ type: "key", code: "KeyB", key: "b", down: true, target: { pid: 200 } });
    run.ctx.host.send({ type: "key", code: "KeyA", key: "a", down: false, target: { pid: 200 } });
    expect(s.host.inputs.map((i) => (i.type === "key" ? `${i.key}${i.down ? "+" : "-"}` : i.type))).toEqual(["a+", "a-"]);
  });

  test("open_app counts as acting: the screenshot after it waits for the screen to settle", async () => {
    const opener: Tool = {
      decl: { name: "open_app", description: "", parameters: {} },
      lane: "serial",
      scheduling: "when_idle",
      effect: "opened",
      run: async (_args, ctx) => {
        ctx.inputMode?.("background");
        const o = await ctx.host.openApp("TextEdit");
        ctx.wantScreenshot();
        return { ok: true, app: o.app };
      },
    };
    const s = setup({ tools: [opener], via: "video" });
    await s.start();
    s.call("1", "open_app");
    await tick();
    await tick();
    expect(s.host.shots).toBe(0);
    s.clock.advance(SETTLE_MS);
    await tick();
    expect(s.host.shots).toBe(1);
    expect(s.session.trace.events.find((e) => e.ev === "batch.end")).toMatchObject({ acted: true });
  });

  test("the trace has each run's mode, what open_app opened, and the pid and app of targeted input, never its text", async () => {
    const a = handTool("computer");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.call("1", "computer");
    await tick();
    const run = a.runs[0]!;
    run.ctx.inputMode?.("background");
    await run.ctx.host.openApp("TextEdit");
    run.ctx.host.send({ type: "text", text: "my secret", target: { pid: 200 } });
    run.ctx.host.send({ type: "key", code: "Enter", key: "Enter", down: true, target: { pid: 200 } });
    run.finish({ ok: true });
    await tick();
    s.call("2", "computer");
    await tick();
    a.runs[1]!.finish({ ok: true });
    await tick();
    const ev = s.session.trace.events;
    expect(ev.find((e) => e.ev === "tool.mode")).toMatchObject({ id: "1", mode: "background" });
    expect(ev.find((e) => e.ev === "app.opened")).toMatchObject({ id: "1", app: "TextEdit", pid: 200, launched: true, windows: 1 });
    const ends = ev.filter((e) => e.ev === "tool.end");
    expect(ends[0]).toMatchObject({ id: "1", mode: "background", targets: [{ pid: 200, app: "TextEdit", inputs: 2 }] });
    expect(ends[1]).toMatchObject({ id: "2", mode: "foreground" });
    expect(ends[1]!.targets).toBeUndefined();
    expect(JSON.stringify(ev)).not.toContain("my secret");
  });

  test("the prompt says whether the person allowed taking the pointer", async () => {
    const s = setup();
    await s.start();
    expect(s.adapter.last.o.system).toContain("say so and ask them to do it");
    const allowed = setup({ foreground: true });
    await allowed.start();
    expect(allowed.adapter.last.o.system).toContain("unless the background cannot do the step");
  });
});

describe("confirm", () => {
  test("the client's answer reaches the tool", async () => {
    const asks: Tool = { decl: { name: "ask", description: "", parameters: {} }, lane: "serial", scheduling: "interrupt", effect: "none", run: async (args, ctx) => ({ allowed: await ctx.confirm(String(args.q)) }) };
    const s = setup({ tools: [asks] });
    await s.start();
    s.call("1", "ask", { q: "Send it?" });
    await tick();
    const q = s.socket.of("confirm")[0]!;
    expect(q.question).toBe("Send it?");
    s.session.handleText(JSON.stringify({ type: "confirm", id: q.id, allow: true }));
    await tick();
    expect(s.adapter.last.results()).toEqual([{ kind: "result", id: "1", result: { allowed: true }, scheduling: "interrupt" }]);
  });

  test("no answer in 60 s of silence is a no; speech starts the count again", async () => {
    const asks: Tool = { decl: { name: "ask", description: "", parameters: {} }, lane: "serial", scheduling: "interrupt", effect: "none", run: async (_a, ctx) => ({ allowed: await ctx.confirm("Pay?") }) };
    const s = setup({ tools: [asks] });
    await s.start();
    s.call("1", "ask");
    await tick();
    expect(CONFIRM_TIMEOUT_MS).toBe(60_000);
    s.clock.advance(CONFIRM_TIMEOUT_MS - 1000);
    // The voice is still talking it through: no answer yet, and the count starts again.
    s.adapter.last.emit({ type: "transcript", role: "assistant", text: "Let me read it to you once more", final: false });
    s.clock.advance(CONFIRM_TIMEOUT_MS - 1000);
    await tick();
    expect(s.adapter.last.results()).toEqual([]);
    s.clock.advance(1000);
    await tick();
    expect(s.adapter.last.results()[0]!.result).toEqual({ allowed: false });
  });

  test("the client's interrupt answers no, and the card is told", async () => {
    let answer: boolean | undefined;
    const asks: Tool = {
      decl: { name: "ask", description: "", parameters: {} }, lane: "serial", scheduling: "interrupt", effect: "none",
      run: async (_a, ctx) => {
        answer = await ctx.confirm("Delete?");
        return answer;
      },
    };
    const s = setup({ tools: [asks] });
    await s.start();
    s.call("1", "ask");
    await tick();
    s.session.handleText(JSON.stringify({ type: "interrupt" }));
    await tick();
    expect(answer).toBe(false);
    expect(s.socket.of("confirm.done")).toEqual([{ type: "confirm.done", id: "c1", allow: false, reason: "interrupt" }]);
  });

  const asking = () => {
    const answers: boolean[] = [];
    const asks: Tool = {
      decl: { name: "ask", description: "", parameters: {} }, lane: "serial", scheduling: "interrupt", effect: "none",
      run: async (_a, ctx) => {
        const a = await ctx.confirm("Send it?");
        answers.push(a);
        return { allowed: a };
      },
    };
    return { asks, answers };
  };

  test("answered aloud: the model's interrupted keeps the question; a whole-line yes settles it", async () => {
    const { asks, answers } = asking();
    const s = setup({ tools: [asks] });
    await s.start();
    s.call("1", "ask");
    await tick();
    // The person speaks over the model saying the question.
    s.adapter.last.emit({ type: "interrupted" });
    s.adapter.last.emit({ type: "transcript", role: "user", text: "Yes, but", final: false });
    await tick();
    expect(answers).toEqual([]);
    s.adapter.last.emit({ type: "transcript", role: "user", text: "Yes, but first…", final: true });
    await tick();
    expect(answers).toEqual([]);
    s.adapter.last.emit({ type: "transcript", role: "user", text: "  Yes! ", final: true });
    await tick();
    expect(answers).toEqual([true]);
    expect(s.socket.of("confirm.done")).toEqual([{ type: "confirm.done", id: "c1", allow: true, reason: "answer" }]);
    expect(s.adapter.last.results()).toEqual([{ kind: "result", id: "1", result: { allowed: true }, scheduling: "interrupt" }]);
  });

  test("a no (aloud, or by the timeout) drops the serial calls queued behind the question", async () => {
    const { asks, answers } = asking();
    const after = handTool("click");
    const s = setup({ tools: [asks, after.tool] });
    await s.start();
    s.adapter.last.emit({ type: "toolCall", calls: [{ id: "1", name: "ask", args: {} }, { id: "2", name: "click", args: {} }] });
    await tick();
    s.adapter.last.emit({ type: "transcript", role: "user", text: "不要。", final: true });
    await tick();
    await tick();
    expect(answers).toEqual([false]);
    expect(after.runs).toEqual([]);
    expect(s.adapter.last.results()).toEqual([
      { kind: "result", id: "2", result: { cancelled: true, reason: "the person said no to the confirm before it" }, scheduling: "silent" },
      { kind: "result", id: "1", result: { allowed: false }, scheduling: "interrupt" },
    ]);

    s.adapter.last.emit({ type: "toolCall", calls: [{ id: "3", name: "ask", args: {} }, { id: "4", name: "click", args: {} }] });
    await tick();
    s.clock.advance(CONFIRM_TIMEOUT_MS);
    await tick();
    await tick();
    expect(after.runs).toEqual([]);
    expect(s.socket.of("confirm.done").map((m) => m.reason)).toEqual(["answer", "timeout"]);
  });

  test("a question open when the session ends is settled as ended", async () => {
    const { asks, answers } = asking();
    const s = setup({ tools: [asks] });
    await s.start();
    s.call("1", "ask");
    await tick();
    s.session.handleText(JSON.stringify({ type: "stop" }));
    await tick();
    expect(answers).toEqual([false]);
    expect(s.socket.of("confirm.done")).toEqual([{ type: "confirm.done", id: "c1", allow: false, reason: "ended" }]);
  });

  test("spokenAnswer: whole lines only, both languages", () => {
    expect(["yes", "Yes.", "OK!", "go ahead", "好的。", "是的", "确认"].map(spokenAnswer)).toEqual([true, true, true, true, true, true, true]);
    expect(["no", "Nope.", "don't", "Cancel!", "不要", "算了"].map(spokenAnswer)).toEqual([false, false, false, false, false, false]);
    // The words of an irreversible step, said as the answer (the voice session of 2026-12-16).
    expect(["Post it.", "send", "Delete it!", "发吧", "删除", "提交"].map(spokenAnswer)).toEqual([true, true, true, true, true, true]);
    expect(["别发", "先别", "不删"].map(spokenAnswer)).toEqual([false, false, false]);
    expect(["yes but wait", "no idea", "what", "", "好的但是先等等"].map(spokenAnswer)).toEqual([null, null, null, null, null]);
  });
});

describe("held input", () => {
  test("an interrupted tool's key and button releases still reach the host", async () => {
    const a = handTool("keys");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.call("1", "keys");
    await tick();
    const host = a.runs[0]!.ctx.host;
    host.send({ type: "key", code: "MetaLeft", key: "Meta", down: true });
    host.send({ type: "pointer", x: 0.5, y: 0.5, buttons: 1 });
    s.session.handleText(JSON.stringify({ type: "interrupt" }));
    await tick();
    // After the abort: a new press is dropped, the releases of what is down go out.
    host.send({ type: "key", code: "KeyS", key: "s", down: true });
    host.send({ type: "key", code: "KeyS", key: "s", down: false });
    host.send({ type: "pointer", x: 0.5, y: 0.5, buttons: 0 });
    host.send({ type: "key", code: "MetaLeft", key: "Meta", down: false });
    expect(s.host.inputs).toEqual([
      { type: "key", code: "MetaLeft", key: "Meta", down: true },
      { type: "pointer", x: 0.5, y: 0.5, buttons: 1 },
      { type: "pointer", x: 0.5, y: 0.5, buttons: 0 },
      { type: "key", code: "MetaLeft", key: "Meta", down: false },
    ]);
  });
});

describe("the end", () => {
  test("idle: no speech and no action for the idle time", async () => {
    const s = setup({ idleMs: 60_000 });
    await s.start();
    s.clock.advance(30_000);
    s.adapter.last.emit({ type: "transcript", role: "user", text: "hm", final: true });
    s.clock.advance(59_000);
    expect(s.session.isEnded).toBe(false);
    s.clock.advance(1_000);
    expect(s.session.isEnded).toBe(true);
    closedBoth(s);
    expect(s.rows[0]).toMatchObject({ reason: "idle", ok: true, durationMs: 90_000, model: "gem/live" });
  });

  test("a running tool is not idleness", async () => {
    const hang: Tool = { decl: { name: "hang", description: "", parameters: {} }, lane: "background", scheduling: "when_idle", effect: "work", run: () => new Promise(() => {}) };
    const s = setup({ tools: [hang], idleMs: 60_000 });
    await s.start();
    s.call("1", "hang");
    await tick();
    s.clock.advance(300_000);
    expect(s.session.isEnded).toBe(false);
  });

  test("max length, whatever goes on", async () => {
    const s = setup({ idleMs: 60_000, maxMs: 600_000 });
    await s.start();
    for (let i = 0; i < 20; i++) {
      s.clock.advance(30_000);
      s.adapter.last.emit({ type: "transcript", role: "user", text: "still here", final: true });
    }
    expect(s.session.isEnded).toBe(true);
    closedBoth(s);
    expect(s.rows[0]!.reason).toBe("max");
  });

  test("stop, client close, a locked screen, the model closing or failing: both sides closed, one row", async () => {
    const ends: [string, (s: ReturnType<typeof setup>) => void, boolean][] = [
      ["stop", (s) => s.session.handleText(JSON.stringify({ type: "stop" })), true],
      ["client left", (s) => s.session.clientClosed(), true],
      ["screen closed: screen locked", (s) => s.host.lock(), true],
      ["the model closed the session: goAway", (s) => s.adapter.last.emit({ type: "closed", reason: "goAway" }), false],
      ["quota exhausted", (s) => s.adapter.last.emit({ type: "error", message: "quota exhausted", retryable: false }), false],
    ];
    for (const [reason, end, ok] of ends) {
      const s = setup();
      await s.start();
      s.adapter.last.emit({ type: "usage", inputTokens: 100, outputTokens: 20, audioSeconds: 3 });
      s.adapter.last.emit({ type: "usage", inputTokens: 50, cacheReadTokens: 7 });
      s.session.handleBinary(new Uint8Array(32_000));
      s.session.handleText(JSON.stringify({ type: "text", text: "hello" }));
      end(s);
      // A second end of any kind changes nothing.
      s.session.clientClosed();
      closedBoth(s);
      expect(s.rows[0]).toMatchObject({ reason, ok, audioSeconds: 1, typedChars: 5, usage: { inputTokens: 150, outputTokens: 20, cacheReadTokens: 7 } });
      expect(s.rows[0]!.modelError !== undefined).toBe(!ok && reason !== "screen closed: screen locked");
      expect(s.socket.states().at(-1)).toBe("ended");
    }
  });

  test("a retryable error before any tool result reconnects once; the second ends it", async () => {
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.adapter.last.emit({ type: "error", message: "socket dropped", retryable: true });
    await tick();
    expect(s.adapter.sessions).toHaveLength(2);
    expect(s.adapter.sessions[0]!.closed).toBe(true);
    expect(s.session.isEnded).toBe(false);
    // Events of the old connection are dropped.
    s.adapter.sessions[0]!.emit({ type: "closed", reason: "gone" });
    expect(s.session.isEnded).toBe(false);
    s.adapter.last.emit({ type: "error", message: "socket dropped", retryable: true });
    expect(s.session.isEnded).toBe(true);
    expect(s.rows).toHaveLength(1);
  });

  test("after a tool result a retryable error ends it", async () => {
    const a = handTool("a");
    const s = setup({ tools: [a.tool] });
    await s.start();
    s.call("1", "a");
    await tick();
    a.runs[0]!.finish("ok");
    await tick();
    s.adapter.last.emit({ type: "error", message: "socket dropped", retryable: true });
    expect(s.adapter.sessions).toHaveLength(1);
    expect(s.session.isEnded).toBe(true);
  });
});

describe("results that wait for the screenshot", () => {
  /** What went up to the model, in order, as short strings. */
  const trail = (s: ReturnType<typeof setup>) =>
    s.adapter.last.sent.flatMap((m) => (m.kind === "image" ? [`image ${m.text}`] : m.kind === "result" ? [`result ${m.id} ${m.scheduling}`] : []));

  test("the batch's screenshot goes up first, then the held results in call order; others at once", async () => {
    const act = handTool("act", "serial", "when_idle");
    const mark = handTool("mark");
    const s = setup({ tools: [act.tool, mark.tool] });
    await s.start();
    s.adapter.last.emit({ type: "toolCall", calls: [{ id: "1", name: "act", args: {} }, { id: "2", name: "mark", args: {} }, { id: "3", name: "act", args: {} }] });
    await tick();
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish({ ok: true, ran: 1 });
    await tick();
    // Held: the model must not go on before it saw the screen.
    expect(trail(s)).toEqual([]);
    mark.runs[0]!.finish(null);
    await tick();
    expect(trail(s)).toEqual(["result 2 silent"]);
    act.runs[1]!.ctx.wantScreenshot();
    act.runs[1]!.fail(new Error("no such button"));
    await tick();
    await tick();
    expect(s.host.shots).toBe(1);
    expect(trail(s)).toEqual(["result 2 silent", "image screen after: act, act", "result 1 when_idle", "result 3 when_idle"]);
    expect(s.adapter.last.results().find((r) => r.id === "3")?.result).toEqual({ error: "no such button" });
  });

  test("screenshot() alone: the image, then its result", async () => {
    const s = setup({ tools: [screenshotTool] });
    await s.start();
    s.call("1", "screenshot");
    await tick();
    await tick();
    await tick();
    expect(trail(s)).toEqual(["image screen after: screenshot", "result 1 when_idle"]);
  });

  test("while the model speaks, the image and its results wait together", async () => {
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool] });
    await s.start();
    s.call("1", "act");
    await tick();
    s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish(null);
    await tick();
    await tick();
    expect(trail(s)).toEqual([]);
    s.adapter.last.emit({ type: "turnComplete" });
    expect(trail(s)).toEqual(["image screen after: act", "result 1 when_idle"]);
  });

  test("a screenshot that fails lets the results go with a note", async () => {
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool] });
    await s.start();
    s.host.shotMode = "fail";
    s.adapter.last.emit({ type: "toolCall", calls: [{ id: "1", name: "act", args: {} }, { id: "2", name: "act", args: {} }] });
    await tick();
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish({ ok: true });
    await tick();
    act.runs[1]!.ctx.wantScreenshot();
    act.runs[1]!.finish("clicked");
    await tick();
    await tick();
    expect(trail(s)).toEqual(["result 1 when_idle", "result 2 when_idle"]);
    const [r1, r2] = s.adapter.last.results();
    expect(r1!.result).toMatchObject({ ok: true, screenshot: expect.stringContaining("no screenshot could be taken (capture failed)") });
    expect(r2!.result).toMatchObject({ result: "clicked", screenshot: expect.stringContaining("no screenshot could be taken") });
  });

  test("an interrupt while results are held answers them cancelled, silent, and sends no screenshot", async () => {
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool] });
    await s.start();
    // Held behind a screenshot waiting for the model to be quiet.
    s.call("1", "act");
    await tick();
    s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish(null);
    await tick();
    await tick();
    // And one in a batch still running.
    s.adapter.last.emit({ type: "toolCall", calls: [{ id: "2", name: "act", args: {} }, { id: "3", name: "act", args: {} }] });
    await tick();
    act.runs[1]!.ctx.wantScreenshot();
    act.runs[1]!.finish(null);
    await tick();
    s.adapter.last.emit({ type: "interrupted" });
    s.adapter.last.emit({ type: "turnComplete" });
    s.clock.advance(1_000);
    await tick();
    expect(trail(s)).toEqual(["result 1 silent", "result 2 silent", "result 3 silent"]);
    expect(s.adapter.last.results().map((r) => r.result)).toEqual([0, 1, 2].map(() => ({ cancelled: true, reason: "the person interrupted" })));
  });

  test("an interrupt while the screenshot is being taken: it is dropped when it comes", async () => {
    type Shot = Awaited<ReturnType<FakeHost["screenshot"]>>;
    let resolve: (v: Shot) => void = () => {};
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool] });
    await s.start();
    s.host.screenshot = () => new Promise<Shot>((r) => (resolve = r));
    s.call("1", "act");
    await tick();
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish(null);
    await tick();
    s.session.handleText(JSON.stringify({ type: "interrupt" }));
    resolve({ jpeg: new Uint8Array([1, 2, 3]), width: 1, height: 1 });
    await tick();
    expect(trail(s)).toEqual(["result 1 silent"]);
  });

  test("a held call the model withdraws is dropped unanswered", async () => {
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool] });
    await s.start();
    s.adapter.last.emit({ type: "toolCall", calls: [{ id: "1", name: "act", args: {} }, { id: "2", name: "act", args: {} }] });
    await tick();
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish(null);
    await tick();
    s.adapter.last.emit({ type: "toolCancel", ids: ["1", "2"] });
    await tick();
    await tick();
    // The batch ended with the withdrawal: its screenshot still goes, with nothing behind it.
    expect(trail(s)).toEqual(["image screen after: act"]);
  });

  test("held results do not stop captions and audio (a screenshot that never comes)", async () => {
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool] });
    await s.start();
    s.host.shotMode = "hang";
    s.call("1", "act");
    await tick();
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish(null);
    await tick();
    await tick();
    s.adapter.last.emit({ type: "transcript", role: "assistant", text: "looking", final: true });
    s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    s.adapter.last.emit({ type: "transcript", role: "user", text: "and now?", final: true });
    s.session.handleBinary(new Uint8Array(320));
    expect(s.socket.of("caption").map((c) => c.text)).toEqual(["looking", "and now?"]);
    expect(s.socket.binary).toEqual([480]);
    expect(s.adapter.last.sent.some((m) => m.kind === "audio")).toBe(true);
    expect(trail(s)).toEqual([]);
    // The next call still runs.
    s.call("2", "act");
    await tick();
    expect(act.runs).toHaveLength(2);
  });
});

describe("the runaway guard", () => {
  test(`after ${MAX_UNATTENDED_CALLS} serial calls without the person, the next is not run; their word resets it`, async () => {
    const act = handTool("act", "serial", "when_idle");
    const bg = handTool("bg", "background", "when_idle");
    const s = setup({ tools: [act.tool, bg.tool] });
    await s.start();
    for (let i = 1; i <= MAX_UNATTENDED_CALLS; i++) {
      s.call(`${i}`, "act");
      await tick();
      act.runs.at(-1)!.finish(null);
      await tick();
    }
    // Background work does not count.
    s.call("bg1", "bg");
    expect(act.runs).toHaveLength(MAX_UNATTENDED_CALLS);
    s.call("x", "act");
    await tick();
    expect(act.runs).toHaveLength(MAX_UNATTENDED_CALLS);
    const refused = s.adapter.last.results().find((r) => r.id === "x")!;
    expect(refused.scheduling).toBe("when_idle");
    expect((refused.result as { error: string }).error).toContain("ask the person how to go on");
    // The person speaks: the chain starts again.
    s.adapter.last.emit({ type: "transcript", role: "user", text: "keep going", final: true });
    s.call("y", "act");
    await tick();
    expect(act.runs).toHaveLength(MAX_UNATTENDED_CALLS + 1);
    act.runs.at(-1)!.finish(null);
    await tick();
    // A typed line or a confirm answer resets it too.
    for (const reset of [JSON.stringify({ type: "text", text: "go on" }), JSON.stringify({ type: "confirm", id: "c9", allow: true })]) {
      // One call ("y", then "after") already counts.
      for (let i = 0; i < MAX_UNATTENDED_CALLS - 1; i++) s.call(`r${i}`, "act");
      expect(s.adapter.last.results().some((r) => r.id.startsWith("r") && JSON.stringify(r.result).includes("Not run"))).toBe(false);
      s.call("over", "act");
      expect(s.adapter.last.results().at(-1)?.id).toBe("over");
      s.session.handleText(reset);
      s.call("after", "act");
      expect(s.adapter.last.results().at(-1)?.id).toBe("over");
      s.adapter.last.emit({ type: "interrupted" });
      await tick();
    }
  });
});

describe("the sharp screenshot as a video frame", () => {
  /** The screenshot's frame is 3 bytes (FakeHost), a low-rate frame 10. */
  const trail = (s: ReturnType<typeof setup>) =>
    s.adapter.last.sent.flatMap((m) => (m.kind === "frame" && m.bytes === 3 ? ["shot"] : m.kind === "image" ? [`image ${m.text}`] : m.kind === "result" ? [`result ${m.id}`] : []));

  test("goes up at once, also while the model speaks, then the held results with a note; at SHARP_WIDTH", async () => {
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool], via: "video" });
    await s.start();
    s.call("1", "act");
    await tick();
    s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish({ ok: true });
    await tick();
    await tick();
    expect(trail(s)).toEqual(["shot", "result 1"]);
    expect(s.host.widths).toEqual([SHARP_WIDTH]);
    expect(s.adapter.last.results()[0]!.result).toMatchObject({ ok: true, screenshot: expect.stringContaining("latest video frame") });
    expect(s.session.trace.events.find((e) => e.ev === "shot.sent")).toMatchObject({ via: "video", bytes: 3, overSpeech: true });
  });
});

describe("waits that end", () => {
  const trail = (s: ReturnType<typeof setup>) =>
    s.adapter.last.sent.flatMap((m) => (m.kind === "image" ? ["image"] : m.kind === "frame" && m.bytes === 3 ? ["shot"] : m.kind === "result" ? [`result ${m.id}`] : []));

  test("turn: a model that keeps talking holds the image at most QUIET_CAP_MS", async () => {
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool], via: "turn" });
    await s.start();
    s.call("1", "act");
    await tick();
    const speak = () => s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    speak();
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish(null);
    await tick();
    await tick();
    for (let t = 0; t < QUIET_CAP_MS - 200; t += 200) {
      s.clock.advance(200);
      speak();
    }
    expect(trail(s)).toEqual([]);
    s.clock.advance(200);
    expect(trail(s)).toEqual(["image", "result 1"]);
    expect(s.session.trace.events.find((e) => e.ev === "shot.sent")).toMatchObject({ via: "turn", waitedMs: QUIET_CAP_MS, overSpeech: true });
  });

  test("a screenshot not taken within SHOT_TIMEOUT_MS lets the results go with the note; the late one is dropped", async () => {
    type Shot = Awaited<ReturnType<FakeHost["screenshot"]>>;
    let resolve: (v: Shot) => void = () => {};
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool], via: "video" });
    await s.start();
    s.host.screenshot = () => new Promise<Shot>((r) => (resolve = r));
    s.call("1", "act");
    await tick();
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish({ ok: true });
    await tick();
    s.clock.advance(SHOT_TIMEOUT_MS - 1);
    expect(trail(s)).toEqual([]);
    s.clock.advance(1);
    expect(trail(s)).toEqual(["result 1"]);
    expect(s.adapter.last.results()[0]!.result).toMatchObject({ screenshot: expect.stringContaining("no screenshot could be taken (it took longer than 3 s)") });
    resolve({ jpeg: new Uint8Array([1, 2, 3]), width: 1, height: 1 });
    await tick();
    expect(trail(s)).toEqual(["result 1"]);
    expect(s.session.trace.events.some((e) => e.ev === "shot.late")).toBe(true);
  });

  test("after input the screenshot waits for the screen to settle: SETTLE_MS without a frame, at most SETTLE_MAX_MS", async () => {
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool], via: "video" });
    await s.start();
    const batch = async (id: string) => {
      s.call(id, "act");
      await tick();
      const run = act.runs.at(-1)!;
      run.ctx.host.send({ type: "key", code: "Enter", key: "Enter", down: true });
      run.ctx.wantScreenshot();
      run.finish(null);
      await tick();
    };
    // A still screen: SETTLE_MS.
    await batch("1");
    s.clock.advance(SETTLE_MS - 1);
    expect(s.host.shots).toBe(0);
    s.clock.advance(1);
    await tick();
    expect(s.host.shots).toBe(1);
    expect(trail(s)).toEqual(["shot", "result 1"]);
    // A frame in the window (the app still drawing) moves it on.
    await batch("2");
    s.clock.advance(500);
    s.host.pushFrame();
    s.clock.advance(SETTLE_MS - 1);
    expect(s.host.shots).toBe(1);
    s.clock.advance(1);
    await tick();
    expect(s.host.shots).toBe(2);
    // Frames that keep coming: SETTLE_MAX_MS at most.
    await batch("3");
    for (let i = 0; i < 3; i++) {
      s.clock.advance(400);
      s.host.pushFrame();
    }
    s.clock.advance(SETTLE_MAX_MS - 1200 - 1);
    expect(s.host.shots).toBe(2);
    s.clock.advance(1);
    await tick();
    expect(s.host.shots).toBe(3);
    expect(s.session.trace.events.filter((e) => e.ev === "shot.settled").map((e) => e.ms)).toEqual([SETTLE_MS, 500 + SETTLE_MS, SETTLE_MAX_MS]);
  });

  test("screenshot() alone (no input) is taken at once", async () => {
    const s = setup({ tools: [screenshotTool], via: "video" });
    await s.start();
    s.call("1", "screenshot");
    await tick();
    await tick();
    await tick();
    expect(trail(s)).toEqual(["shot", "result 1"]);
  });
});

describe("the nudge", () => {
  const nudges = (s: ReturnType<typeof setup>) => s.adapter.last.sent.filter((m) => m.kind === "text" && m.text === NUDGE_LINE).length;
  const batch = async (s: ReturnType<typeof setup>, act: ReturnType<typeof handTool>, id: string) => {
    s.call(id, "act");
    await tick();
    act.runs.at(-1)!.ctx.wantScreenshot();
    act.runs.at(-1)!.finish(null);
    await tick();
    await tick();
  };

  test("a model silent for NUDGE_AFTER_MS after a batch's results is nudged once", async () => {
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool], via: "video", idleMs: 0 });
    await s.start();
    await batch(s, act, "1");
    s.clock.advance(NUDGE_AFTER_MS - 1);
    expect(nudges(s)).toBe(0);
    s.clock.advance(1);
    expect(nudges(s)).toBe(1);
    s.clock.advance(NUDGE_AFTER_MS * 3);
    expect(nudges(s)).toBe(1);
    expect(s.session.trace.events.filter((e) => e.ev === "nudge")).toHaveLength(1);
    // The next batch may be nudged again.
    await batch(s, act, "2");
    s.clock.advance(NUDGE_AFTER_MS);
    expect(nudges(s)).toBe(2);
  });

  test("speech, a call or the person's words call it off", async () => {
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool], via: "video", idleMs: 0 });
    await s.start();
    const offs: (() => void)[] = [
      () => s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 }),
      () => s.adapter.last.emit({ type: "transcript", role: "user", text: "wait", final: false }),
      () => s.session.handleText(JSON.stringify({ type: "text", text: "stop there" })),
    ];
    let n = 1;
    for (const off of offs) {
      await batch(s, act, `${n++}`);
      s.clock.advance(5_000);
      off();
      s.clock.advance(NUDGE_AFTER_MS * 2);
    }
    expect(nudges(s)).toBe(0);
  });

  test("never twice without a tool call in between", async () => {
    const read = handTool("read", "serial", "when_idle");
    const s = setup({ tools: [read.tool], idleMs: 0 });
    await s.start();
    s.call("1", "read");
    await tick();
    read.runs[0]!.finish("tree");
    await tick();
    s.clock.advance(NUDGE_AFTER_MS);
    expect(nudges(s)).toBe(1);
    // Results that go out with no call since the nudge (a late batch) do not arm another.
    (s.session as unknown as { armNudge(): void }).armNudge();
    s.clock.advance(NUDGE_AFTER_MS * 2);
    expect(nudges(s)).toBe(1);
    s.call("2", "read");
    await tick();
    read.runs[1]!.finish("tree");
    await tick();
    s.clock.advance(NUDGE_AFTER_MS);
    expect(nudges(s)).toBe(2);
  });

  test("results that went out as each tool ended also arm it", async () => {
    const read = handTool("read", "serial", "when_idle");
    const s = setup({ tools: [read.tool], idleMs: 0 });
    await s.start();
    s.call("1", "read");
    await tick();
    read.runs[0]!.finish("tree");
    await tick();
    s.clock.advance(NUDGE_AFTER_MS);
    expect(nudges(s)).toBe(1);
  });
});

describe("the claim check (docs/livedesk.md#the-claim-check)", () => {
  const checks = (s: ReturnType<typeof setup>) => s.adapter.last.sent.filter((m) => m.kind === "text" && m.text.startsWith("Check by the session"));
  const desk = () => {
    const open = handTool("open_app", "serial", "when_idle", "opened");
    const snap = handTool("ui_snapshot", "serial", "when_idle", "none");
    const act = handTool("ui_act", "serial", "when_idle", "screen");
    return { open, snap, act, tools: [open.tool, snap.tool, act.tool] };
  };
  /** One model turn that calls a tool, which then ends with `result` (the run may say its own effect first). */
  const run = async (s: ReturnType<typeof setup>, t: ReturnType<typeof handTool>, id: string, result: unknown, effect?: "none") => {
    s.call(id, t.tool.decl.name);
    s.adapter.last.emit({ type: "turnComplete" });
    await tick();
    if (effect) t.runs.at(-1)!.ctx.effect?.(effect);
    t.runs.at(-1)!.finish(result);
    await tick();
  };
  const say = (s: ReturnType<typeof setup>, text: string) => {
    s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    s.adapter.last.emit({ type: "transcript", role: "assistant", text, final: true });
    s.adapter.last.emit({ type: "turnComplete" });
  };
  const typed = (s: ReturnType<typeof setup>, text: string) => s.session.handleText(JSON.stringify({ type: "text", text }));

  test("the run of 2026-12-16: open_app (found running) and ui_snapshot, then a spoken \"done\": one correction; it acts, then no second", async () => {
    const d = desk();
    const s = setup({ tools: d.tools, idleMs: 0 });
    await s.start();
    typed(s, "In TextEdit create a new blank document and type this line: Live Desk 第二次测试. Tell me when done.");
    await run(s, d.open, "1", { ok: true, app: "TextEdit", launched: false }, "none");
    await run(s, d.snap, "2", { ok: true, tree: "…" });
    say(s, "I created a new blank document and typed the text you asked for; please check.");
    s.clock.advance(CHECK_AFTER_MS - 1);
    expect(checks(s)).toHaveLength(0);
    s.clock.advance(1);
    expect(checks(s)).toHaveLength(1);
    const line = checks(s)[0]!;
    expect(line.kind === "text" && line.text).toBe(
      checkLine([
        { name: "open_app", outcome: "ok", effect: "none" },
        { name: "ui_snapshot", outcome: "ok", effect: "none" },
      ]),
    );
    expect(line.kind === "text" && line.text).toContain("open_app (found it running, launched nothing), ui_snapshot (changed nothing); successful changes: none");
    expect(s.socket.of("check")).toEqual([{ type: "check", text: CHECK_NOTICE }]);
    expect(s.session.trace.events.find((e) => e.ev === "claim.check")).toMatchObject({ by: "text", changes: 0, runs: [{ name: "open_app", outcome: "ok", effect: "none" }, { name: "ui_snapshot", outcome: "ok", effect: "none" }] });
    // It corrects itself and acts: a change, then "done" again. No second check.
    say(s, "Sorry, I have not done it yet. Doing it now.");
    await run(s, d.act, "3", { ok: true, readBack: { length: 20, equals: true } });
    say(s, "Done: the line is in the new document.");
    s.clock.advance(CHECK_AFTER_MS * 3);
    expect(checks(s)).toHaveLength(1);
  });

  test("a question answered from a snapshot gets the facts once, worded to leave an answer alone; one answered from the view alone gets nothing", async () => {
    const d = desk();
    const s = setup({ tools: d.tools, idleMs: 0 });
    await s.start();
    typed(s, "What is on my screen?");
    say(s, "TextEdit with a short document.");
    s.clock.advance(CHECK_AFTER_MS * 2);
    expect(checks(s)).toHaveLength(0);
    typed(s, "What buttons does the toolbar have?");
    await run(s, d.snap, "1", { ok: true, tree: "…" });
    say(s, "Bold, Italic and Underline.");
    s.clock.advance(CHECK_AFTER_MS);
    expect(checks(s)).toHaveLength(1);
    const line = checks(s)[0]!;
    expect(line.kind === "text" && line.text).toContain("If the person only asked a question");
    // It answers the check, and nothing more comes.
    say(s, "That was only a question; nothing needed changing.");
    s.clock.advance(CHECK_AFTER_MS * 3);
    expect(checks(s)).toHaveLength(1);
  });

  test("each request of the person numbers its calls' runs (ToolContext.request, the target's lifetime); none before the first", async () => {
    const d = desk();
    const s = setup({ tools: d.tools, idleMs: 0 });
    await s.start();
    s.call("0", "ui_act");
    await tick();
    expect(d.act.runs[0]!.ctx.request).toBeUndefined();
    d.act.runs[0]!.finish({ ok: true });
    typed(s, "Bring Chrome to the front");
    s.call("1", "ui_act");
    await tick();
    d.act.runs[1]!.finish({ ok: true });
    await tick();
    typed(s, "Now type hello");
    s.call("2", "ui_act");
    await tick();
    expect([d.act.runs[1]!.ctx.request, d.act.runs[2]!.ctx.request]).toEqual([1, 2]);
    d.act.runs[2]!.finish({ ok: true });
  });

  test("an effect that failed does not count, nor one cut off, nor a note or a launch", async () => {
    for (const end of ["answer", "throw", "cancel", "note", "launch"] as const) {
      const d = desk();
      const note = handTool("note", "serial", "silent", "overlay");
      const s = setup({ tools: [...d.tools, note.tool], idleMs: 0 });
      await s.start();
      typed(s, "Type hello in TextEdit");
      if (end === "answer") await run(s, d.act, "1", { ok: false, code: "STALE_REF", error: "gone" });
      else if (end === "throw") {
        s.call("1", "ui_act");
        s.adapter.last.emit({ type: "turnComplete" });
        await tick();
        d.act.runs[0]!.fail(new Error("helper gone"));
        await tick();
      } else if (end === "cancel") {
        s.call("1", "ui_act");
        s.adapter.last.emit({ type: "turnComplete" });
        await tick();
        s.adapter.last.emit({ type: "toolCancel", ids: ["1"] });
        await tick();
        // A withdrawn call is no run: something else must have run for the check to have anything to say.
        await run(s, d.snap, "2", { ok: true, tree: "…" });
      } else if (end === "note") await run(s, note, "1", { ok: true, id: "n1" });
      else await run(s, d.open, "1", { ok: true, launched: true });
      say(s, "Done.");
      s.clock.advance(CHECK_AFTER_MS);
      expect(checks(s)).toHaveLength(1);
      if (end === "answer" || end === "throw") expect((checks(s)[0] as { text: string }).text).toContain("ui_act (failed)");
      if (end === "launch") expect((checks(s)[0] as { text: string }).text).toContain("open_app (launched the app, changed nothing in it)");
      if (end === "note") expect((checks(s)[0] as { text: string }).text).toContain("note (wrote on the overlay only)");
    }
  });

  test("one per request; a new request (typed or a final spoken line) starts a new ledger", async () => {
    const d = desk();
    const s = setup({ tools: d.tools, idleMs: 0 });
    await s.start();
    typed(s, "Make it bold");
    await run(s, d.snap, "1", { ok: true });
    say(s, "Done.");
    s.clock.advance(CHECK_AFTER_MS);
    await run(s, d.snap, "2", { ok: true });
    say(s, "Done, really.");
    s.clock.advance(CHECK_AFTER_MS);
    expect(checks(s)).toHaveLength(1);
    // The person speaks a new request: a fresh ledger, checked again.
    s.adapter.last.emit({ type: "transcript", role: "user", text: "Now make it italic", final: true });
    await run(s, d.snap, "3", { ok: true });
    say(s, "Done.");
    s.clock.advance(CHECK_AFTER_MS);
    expect(checks(s)).toHaveLength(2);
    expect(s.session.trace.events.filter((e) => e.ev === "task").map((e) => e.by)).toEqual(["text", "speech"]);
    // A change in the request before it counts only for that one: a new request with reads only is checked.
    typed(s, "Type x");
    await run(s, d.act, "4", { ok: true });
    say(s, "Typed.");
    typed(s, "And is it there?");
    await run(s, d.snap, "5", { ok: true });
    say(s, "Yes, it is there.");
    s.clock.advance(CHECK_AFTER_MS);
    expect(checks(s)).toHaveLength(3);
  });

  test("not while work is queued or held, a question is open, actions are paused, or the model goes on", async () => {
    const d = desk();
    const asks: Tool = { decl: { name: "confirm", description: "", parameters: {} }, lane: "serial", scheduling: "interrupt", effect: "none", run: async (_a, ctx) => ({ allowed: await ctx.confirm("Send?") }) };
    const s = setup({ tools: [...d.tools, asks], idleMs: 0 });
    await s.start();
    typed(s, "Send it");
    await run(s, d.snap, "1", { ok: true });
    // A tool still running.
    s.call("2", "ui_snapshot");
    await tick();
    say(s, "Done.");
    s.clock.advance(CHECK_AFTER_MS * 2);
    expect(checks(s)).toHaveLength(0);
    d.snap.runs.at(-1)!.finish({ ok: true });
    await tick();
    // A question open.
    s.call("3", "confirm");
    await tick();
    say(s, "Shall I send it?");
    s.clock.advance(CHECK_AFTER_MS * 2);
    expect(checks(s)).toHaveLength(0);
    s.session.handleText(JSON.stringify({ type: "confirm", id: s.socket.of("confirm")[0]!.id, allow: false }));
    await tick();
    // Paused by the person.
    s.session.handleText(JSON.stringify({ type: "pause", paused: true }));
    say(s, "Done.");
    s.clock.advance(CHECK_AFTER_MS * 2);
    expect(checks(s)).toHaveLength(0);
    s.session.handleText(JSON.stringify({ type: "pause", paused: false }));
    await tick();
    await tick();
    // The model speaks again, or calls, within CHECK_AFTER_MS: the turn was not its last.
    say(s, "Opening the document now.");
    s.clock.advance(CHECK_AFTER_MS - 1);
    s.call("4", "ui_snapshot");
    s.adapter.last.emit({ type: "turnComplete" });
    await tick();
    d.snap.runs.at(-1)!.finish({ ok: true });
    await tick();
    s.clock.advance(CHECK_AFTER_MS * 2);
    expect(checks(s)).toHaveLength(0);
    // A turn that called a tool does not arm it; quiet after a spoken one with nothing pending does.
    say(s, "Done.");
    s.clock.advance(CHECK_AFTER_MS);
    expect(checks(s)).toHaveLength(1);
  });

  test("results that went out while the turn was under way: the model takes another turn, so no check", async () => {
    const d = desk();
    const s = setup({ tools: d.tools, idleMs: 0 });
    await s.start();
    typed(s, "Fix the title");
    s.call("1", "ui_snapshot");
    s.adapter.last.emit({ type: "turnComplete" });
    await tick();
    s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    d.snap.runs[0]!.finish({ ok: true });
    await tick();
    s.adapter.last.emit({ type: "transcript", role: "assistant", text: "Reading it now.", final: true });
    s.adapter.last.emit({ type: "turnComplete" });
    s.clock.advance(CHECK_AFTER_MS * 2);
    expect(checks(s)).toHaveLength(0);
  });

  test("a spoken yes that answers an open question is no new request", async () => {
    const d = desk();
    const asks: Tool = { decl: { name: "confirm", description: "", parameters: {} }, lane: "serial", scheduling: "interrupt", effect: "none", run: async (_a, ctx) => ({ allowed: await ctx.confirm("Send?") }) };
    const s = setup({ tools: [...d.tools, asks], idleMs: 0 });
    await s.start();
    typed(s, "Send it");
    s.call("1", "confirm");
    s.adapter.last.emit({ type: "turnComplete" });
    await tick();
    s.adapter.last.emit({ type: "transcript", role: "user", text: "Yes.", final: true });
    await tick();
    expect(s.session.trace.events.filter((e) => e.ev === "task").map((e) => e.by)).toEqual(["text"]);
    s.adapter.last.emit({ type: "transcript", role: "user", text: "And then close it", final: true });
    expect(s.session.trace.events.filter((e) => e.ev === "task").map((e) => e.by)).toEqual(["text", "speech"]);
  });

  test("view only: never", async () => {
    const d = desk();
    const s = setup({ tools: d.tools, idleMs: 0 });
    (s.session as unknown as { opts: { config: { viewOnly: boolean } } }).opts.config.viewOnly = true;
    await s.start();
    typed(s, "Type hello");
    await run(s, d.snap, "1", { ok: true });
    say(s, "Done.");
    s.clock.advance(CHECK_AFTER_MS * 2);
    expect(checks(s)).toHaveLength(0);
  });
});

describe("frames while the model works", () => {
  const frames = (s: ReturnType<typeof setup>) => s.adapter.last.sent.filter((m) => m.kind === "frame" && m.bytes === 10).length;
  const work = async (s: ReturnType<typeof setup>, act: ReturnType<typeof handTool>, id: string) => {
    s.call(id, "act");
    await tick();
    act.runs.at(-1)!.ctx.wantScreenshot();
    act.runs.at(-1)!.finish(null);
    await tick();
    await tick();
  };

  test("are held from a serial call until FRAMES_RESUME_MS after its results, then the newest goes up", async () => {
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool], via: "video", idleMs: 0 });
    await s.start();
    s.host.pushFrame();
    expect(frames(s)).toBe(1);
    s.call("1", "act");
    await tick();
    s.host.pushFrame();
    s.host.pushFrame();
    expect(frames(s)).toBe(1);
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish(null);
    await tick();
    await tick();
    // The sharp screenshot (3 bytes) and the result went up; the low-rate frames did not.
    expect(s.adapter.last.sent.filter((m) => m.kind === "frame").map((m) => (m.kind === "frame" ? m.bytes : 0))).toEqual([10, 3]);
    s.clock.advance(FRAMES_RESUME_MS - 1);
    expect(frames(s)).toBe(1);
    s.clock.advance(1);
    expect(frames(s)).toBe(2);
    expect(s.session.trace.events.find((e) => e.ev === "frames.resumed")).toMatchObject({ held: 2 });
    s.host.pushFrame();
    expect(frames(s)).toBe(3);
  });

  test("a next call keeps them held; the person's words resume them at once; a background call does not hold them", async () => {
    const act = handTool("act", "serial", "when_idle");
    const bg = handTool("bg", "background", "when_idle");
    const s = setup({ tools: [act.tool, bg.tool], via: "video", idleMs: 0 });
    await s.start();
    await work(s, act, "1");
    s.clock.advance(FRAMES_RESUME_MS - 1000);
    await work(s, act, "2");
    s.host.pushFrame();
    s.clock.advance(FRAMES_RESUME_MS - 1);
    expect(frames(s)).toBe(0);
    s.session.handleText(JSON.stringify({ type: "text", text: "and now?" }));
    expect(frames(s)).toBe(1);
    s.call("3", "bg");
    await tick();
    s.host.pushFrame();
    expect(frames(s)).toBe(2);
  });

  test("a call never answered holds them FRAMES_HOLD_MAX_MS at most", async () => {
    const act = handTool("act", "serial", "when_idle");
    const s = setup({ tools: [act.tool], via: "video", idleMs: 0 });
    await s.start();
    s.call("1", "act");
    await tick();
    s.host.pushFrame();
    s.clock.advance(FRAMES_HOLD_MAX_MS - 1);
    expect(frames(s)).toBe(0);
    s.clock.advance(1);
    expect(frames(s)).toBe(1);
  });
});

describe("the trace", () => {
  test("client, model, tools, the screenshot and the end; typed text redacted; frames per second; a sink gets JSON lines", async () => {
    const lines: string[] = [];
    let closed = 0;
    const act = handTool("computer", "serial", "when_idle");
    const s = setup({ tools: [act.tool], via: "video", trace: { write: (l) => lines.push(l), close: () => closed++ } });
    await s.start();
    s.session.handleText(JSON.stringify({ type: "text", text: "x".repeat(200) }));
    s.host.pushFrame();
    s.host.pushFrame();
    s.clock.advance(1000);
    s.host.pushFrame();
    s.adapter.last.emit({ type: "toolCall", calls: [{ id: "1", name: "computer", args: { commands: 'key cmd+space\ntype "my secret"\nkey enter' } }] });
    s.adapter.last.emit({ type: "transcript", role: "assistant", text: "Opening it", final: true });
    await tick();
    s.clock.advance(250);
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish({ ok: true, ran: 3, typed: 'type "my secret"' });
    await tick();
    await tick();
    s.session.handleText(JSON.stringify({ type: "stop" }));
    const ev = s.session.trace.events;
    const names = ev.map((e) => e.ev);
    for (const n of ["start", "client", "state", "frames", "model.toolCall", "model.transcript", "tool.start", "tool.end", "batch.end", "shot.requested", "shot.taken", "shot.sent", "results.sent", "end"]) expect(names).toContain(n);
    expect(ev.find((e) => e.ev === "client" && e.type === "text")).toMatchObject({ chars: 200, text: "x".repeat(80) });
    expect(ev.filter((e) => e.ev === "frames").map((e) => [e.t, e.count, e.bytes])).toEqual([
      [0, 2, 20],
      [1000, 1, 10],
    ]);
    const call = ev.find((e) => e.ev === "model.toolCall")!;
    expect(JSON.stringify(call)).not.toContain("my secret");
    expect(JSON.stringify(call)).toContain("type <9 chars>");
    const end = ev.find((e) => e.ev === "tool.end")!;
    expect(end).toMatchObject({ name: "computer", ms: 250, outcome: "ok", held: true });
    expect(String(end.result)).not.toContain("my secret");
    expect(ev.find((e) => e.ev === "shot.taken")).toMatchObject({ bytes: 3, width: 1920 });
    expect(ev.at(-1)).toMatchObject({ ev: "end", reason: "stop", ok: true });
    // Times count from the start, and grow.
    expect(ev.every((e, i) => i === 0 || e.t >= 0)).toBe(true);
    expect(lines.length).toBe(ev.length);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ev: "end" });
    expect(closed).toBe(1);
    // No audio bytes, nowhere.
    expect(lines.join("")).not.toContain("pcm");
  });

  test("model audio is one span: its start, then chunks and bytes when it went quiet", async () => {
    const s = setup();
    await s.start();
    for (let i = 0; i < 3; i++) {
      s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
      s.clock.advance(100);
    }
    s.clock.advance(300);
    const ev = s.session.trace.events;
    expect(ev.filter((e) => e.ev === "model.audio.start")).toHaveLength(1);
    expect(ev.find((e) => e.ev === "model.audio.end")).toMatchObject({ chunks: 3, bytes: 1440, by: "quiet" });
  });
});

describe("evidence: did the screen change (docs/livedesk.md#did-the-screen-change)", () => {
  const W = 480;
  const H = 300;
  /** A screen the test paints; the host's pictures are its pixels, read back as they are (no JPEG in between). */
  const desk = (o: { tools: Tool[]; foreground?: boolean }) => {
    const px = new Uint8Array(W * H).fill(200);
    const s = setup({ tools: o.tools, via: "video", idleMs: 0, evidence: { decode: async (b) => ({ w: W, h: H, px: b }) }, ...(o.foreground ? { foreground: true } : {}) });
    const sizes: (number | undefined)[] = [];
    /** Runs before each picture: an animation, a slow app. */
    let before: ((maxWidth?: number) => void) | undefined;
    s.host.screenshot = async (maxWidth?: number) => {
      sizes.push(maxWidth);
      before?.(maxWidth);
      return { jpeg: px.slice(), width: W, height: H };
    };
    const paint = (x0: number, y0: number, x1: number, y1: number, v: number) => {
      for (let y = y0; y < y1; y++) px.fill(v, y * W + x0, y * W + x1);
    };
    return { s, px, paint, sizes, onPicture: (f: (maxWidth?: number) => void) => (before = f) };
  };
  /** Time passes by the session's clock, the queue's promises settling in between. */
  const pass = async (s: ReturnType<typeof setup>, ms: number) => {
    for (let t = 0; t < ms; t += 10) {
      s.clock.advance(10);
      await tick();
    }
  };
  /** A click by pid at (500, 500) on the grid, through the tool's host, shown on the overlay. */
  const click = (run: ReturnType<typeof handTool>["runs"][number], x = 0.5, y = 0.5) => {
    run.ctx.show({ phase: "start", kind: "click", label: "click", at: { x, y } });
    run.ctx.host.send({ type: "pointer", x, y, buttons: 1, target: { pid: 200 } });
    run.ctx.host.send({ type: "pointer", x, y, buttons: 0, target: { pid: 200 } });
  };
  const result = (s: ReturnType<typeof setup>, id: string) => s.adapter.last.results().find((r) => r.id === id)?.result as Record<string, unknown> | undefined;
  const evidence = (s: ReturnType<typeof setup>) => s.session.trace.events.filter((e) => e.ev === "evidence");
  const typed = (s: ReturnType<typeof setup>, text: string) => s.session.handleText(JSON.stringify({ type: "text", text }));

  test("a change around the action point: said in the result; done once it held still, with no second wait for the batch", async () => {
    const act = handTool("computer", "serial", "when_idle");
    const d = desk({ tools: [act.tool] });
    await d.s.start();
    d.s.call("1", "computer", { commands: "click 500 500" });
    await tick();
    expect(act.runs).toHaveLength(1);
    // Two small pictures before it ran: the screen, and a moment later (what differs is animation).
    expect(d.sizes).toEqual([EVIDENCE_WIDTH, EVIDENCE_WIDTH]);
    click(act.runs[0]!);
    d.paint(230, 140, 250, 160, 0);
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish({ ok: true });
    await pass(d.s, 600);
    const r = result(d.s, "1")!;
    expect(r).toMatchObject({ ok: true, screen: "changed", changedWhere: "around the action point" });
    expect(r.screenNote).toBeUndefined();
    // Changed at the first look, then still for SETTLE_TABLE.click.quietMs: well under the old SETTLE_MS without a frame.
    const ev = evidence(d.s)[0]!;
    expect(ev).toMatchObject({ id: "1", screen: "changed", where: "around", still: true });
    expect(Number(ev.settleMs)).toBeLessThanOrEqual(SETTLE_TABLE.click.quietMs + 2 * EVIDENCE_POLL_MS);
    expect(Number(ev.settleMs)).toBeLessThan(SETTLE_MS);
    // The sharp screenshot and the result right after it: no second wait.
    const sent = d.s.session.trace.events.find((e) => e.ev === "results.sent")!;
    expect(sent.t - ev.t).toBeLessThanOrEqual(10);
    expect(d.s.session.trace.events.find((e) => e.ev === "batch.end")).toMatchObject({ acted: true, settled: "evidence" });
    expect(d.s.session.trace.events.find((e) => e.ev === "shot.settled")).toBeUndefined();
    // The sharp screenshot is still the 1280 px one.
    expect(d.sizes.at(-1)).toBe(SHARP_WIDTH);
  });

  test("a few pixels elsewhere after a scroll are no change (the 28 of 2026-12-16); a share is said with a change; the trace has the rung and its ms", async () => {
    const act = handTool("computer", "serial", "when_idle");
    const d = desk({ tools: [act.tool] });
    await d.s.start();
    d.s.call("1", "computer", { commands: "scroll 100 900 0 300" });
    await tick();
    const run = act.runs[0]!;
    run.ctx.show({ phase: "start", kind: "scroll", label: "scroll down", at: { x: 0.1, y: 0.9 } });
    await run.ctx.host.inputBy("private", 200, { kind: "scroll", x: 0.1, y: 0.9, dx: 0, dy: 300 });
    d.paint(400, 20, 407, 24, 0);
    run.ctx.wantScreenshot();
    run.finish({ ok: true });
    await pass(d.s, 2000);
    expect(result(d.s, "1")).toMatchObject({ screen: "no visible change" });
    expect(evidence(d.s)[0]).toMatchObject({ px: 28 });
    const end = d.s.session.trace.events.find((e) => e.ev === "tool.end")!;
    expect(end.rungs).toEqual([{ rung: "private", kind: "scroll", ms: 42 }]);
    // A real scroll there: a change around its point, with its share of the screen.
    d.s.call("2", "computer", { commands: "scroll 500 500 0 300" });
    await tick();
    const r2 = act.runs[1]!;
    r2.ctx.show({ phase: "start", kind: "scroll", label: "scroll down", at: { x: 0.5, y: 0.5 } });
    await r2.ctx.host.inputBy("private", 200, { kind: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 300 });
    d.paint(200, 100, 280, 200, 0);
    r2.ctx.wantScreenshot();
    r2.finish({ ok: true });
    await pass(d.s, 2000);
    expect(result(d.s, "2")).toMatchObject({ screen: "changed", changedWhere: "around the action point", changedShare: expect.stringMatching(/% of the screen$/) });
  });

  test("a change elsewhere on the screen (a dialog opened) is a change, and says where", async () => {
    const act = handTool("computer", "serial", "when_idle");
    const d = desk({ tools: [act.tool] });
    await d.s.start();
    d.s.call("1", "computer", { commands: "click 100 100" });
    await tick();
    click(act.runs[0]!, 0.1, 0.1);
    d.paint(300, 200, 420, 280, 30);
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish({ ok: true });
    await pass(d.s, 600);
    expect(result(d.s, "1")).toMatchObject({ screen: "changed", changedWhere: "elsewhere on the screen, not around the action point" });
  });

  test("no visible change: said with what to do; the rest of the batch is skipped, its reads still run; the claim check doubts it", async () => {
    const act = handTool("computer", "serial", "when_idle");
    const save = handTool("ui_act", "serial", "when_idle");
    const read = handTool("ui_snapshot", "serial", "when_idle", "none");
    const d = desk({ tools: [act.tool, save.tool, read.tool] });
    await d.s.start();
    typed(d.s, "Click Save");
    d.s.adapter.last.emit({
      type: "toolCall",
      calls: [
        { id: "1", name: "computer", args: { commands: "click 500 500" } },
        { id: "2", name: "ui_act", args: { ref: "@s1:e2", action: "press" } },
        { id: "3", name: "ui_snapshot", args: {} },
      ],
    });
    d.s.adapter.last.emit({ type: "turnComplete" });
    await tick();
    click(act.runs[0]!);
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish({ ok: true });
    await pass(d.s, SETTLE_TABLE.click.limitMs + 100);
    // The press planned after it never ran; the snapshot did.
    expect(save.runs).toHaveLength(0);
    expect(read.runs).toHaveLength(1);
    read.runs[0]!.finish({ ok: true, tree: "…" });
    await pass(d.s, 50);
    const r1 = result(d.s, "1")!;
    expect(r1).toMatchObject({ ok: true, screen: "no visible change" });
    expect(String(r1.screenNote)).toContain("most likely did not take");
    expect(result(d.s, "2")).toMatchObject({ ok: false, skipped: true });
    expect(String(result(d.s, "2")!.error)).toContain("the step before changed nothing visible");
    expect(evidence(d.s)[0]).toMatchObject({ screen: "no visible change", guards: true, still: false });
    expect(d.s.session.trace.events.some((e) => e.ev === "evidence.skip" && e.id === "2")).toBe(true);
    // The read's answer went at once; the held ones after the screenshot, in call order.
    expect(d.s.adapter.last.results().map((x) => x.id)).toEqual(["3", "1", "2"]);
    // It says it is done: the facts once, nothing changed.
    d.s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    d.s.adapter.last.emit({ type: "transcript", role: "assistant", text: "Saved.", final: true });
    d.s.adapter.last.emit({ type: "turnComplete" });
    d.s.clock.advance(CHECK_AFTER_MS);
    const checks = d.s.adapter.last.sent.filter((m) => m.kind === "text" && m.text.startsWith("Check by the session"));
    expect(checks).toHaveLength(1);
    expect((checks[0] as { text: string }).text).toContain("computer (sent, but nothing visible changed)");
    expect((checks[0] as { text: string }).text).toContain("ui_act (refused)");
  });

  test("animation that goes on by itself (a spinner) is no change; a real change beside it is", async () => {
    for (const real of [false, true]) {
      const act = handTool("computer", "serial", "when_idle");
      const d = desk({ tools: [act.tool] });
      let frame = 0;
      // A spinner in the corner turns between any two pictures.
      d.onPicture(() => d.paint(440, 10, 470, 40, ++frame % 2 ? 0 : 255));
      await d.s.start();
      d.s.call("1", "computer", { commands: "click 200 200" });
      await tick();
      click(act.runs[0]!, 0.2, 0.2);
      if (real) d.paint(80, 50, 110, 70, 0);
      act.runs[0]!.ctx.wantScreenshot();
      act.runs[0]!.finish({ ok: true });
      await pass(d.s, SETTLE_TABLE.click.limitMs + 100);
      expect(result(d.s, "1")).toMatchObject({ screen: real ? "changed" : "no visible change" });
    }
  });

  test("the repeat guard: the same click on a screen unchanged since it ran is not run; a Next button that keeps changing the screen is", async () => {
    const act = handTool("computer", "serial", "when_idle");
    const d = desk({ tools: [act.tool] });
    await d.s.start();
    typed(d.s, "Go through the wizard");
    const step = async (id: string, commands: string) => {
      d.s.call(id, "computer", { commands });
      await tick();
      return act.runs.at(-1)!;
    };
    // Next, three times: each changes the page, so each runs.
    for (let i = 0; i < 3; i++) {
      const before = act.runs.length;
      const run = await step(`n${i}`, "click 900 950");
      expect(act.runs.length).toBe(before + 1);
      click(run, 0.9, 0.95);
      d.paint(0, 0, 200, 100, 10 + i * 60);
      run.ctx.wantScreenshot();
      run.finish({ ok: true });
      await pass(d.s, 500);
      expect(result(d.s, `n${i}`)).toMatchObject({ screen: "changed" });
    }
    // A click that did nothing, then the same click a few points off on the same screen: not run.
    const run = await step("a", "click 500 500");
    click(run);
    run.ctx.wantScreenshot();
    run.finish({ ok: true });
    await pass(d.s, SETTLE_TABLE.click.limitMs + 100);
    expect(result(d.s, "a")).toMatchObject({ screen: "no visible change" });
    const count = act.runs.length;
    d.s.call("b", "computer", { commands: "click 504 497" });
    await pass(d.s, 100);
    expect(act.runs.length).toBe(count);
    expect(result(d.s, "b")).toMatchObject({ ok: false, refused: "repeat" });
    expect(String(result(d.s, "b")!.error)).toContain("the same action on the same screen was just tried and changed nothing");
    expect(d.s.session.trace.events.some((e) => e.ev === "evidence.repeat" && e.id === "b")).toBe(true);
    // Another click, or the same one once the screen changed, runs.
    d.s.call("c", "computer", { commands: "click 300 500" });
    await tick();
    expect(act.runs.length).toBe(count + 1);
    act.runs.at(-1)!.finish({ ok: true });
    await pass(d.s, 100);
    d.paint(400, 250, 480, 300, 0);
    d.s.call("d", "computer", { commands: "click 500 500" });
    await tick();
    expect(act.runs.length).toBe(count + 2);
  });

  test("doubt: things changed, then the last action changed nothing visible; a spoken done gets the facts once", async () => {
    const act = handTool("computer", "serial", "when_idle");
    const d = desk({ tools: [act.tool] });
    await d.s.start();
    typed(d.s, "Make the title bold");
    const one = async (id: string, x: number, change: boolean) => {
      d.s.call(id, "computer", { commands: `click ${x * 1000} 500` });
      d.s.adapter.last.emit({ type: "turnComplete" });
      await tick();
      const run = act.runs.at(-1)!;
      click(run, x, 0.5);
      if (change) d.paint(Math.round(x * W) - 5, 145, Math.round(x * W) + 5, 155, 0);
      run.ctx.wantScreenshot();
      run.finish({ ok: true });
      await pass(d.s, SETTLE_TABLE.click.limitMs + 100);
    };
    await one("1", 0.2, true);
    await one("2", 0.7, false);
    const say = (text: string) => {
      d.s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
      d.s.adapter.last.emit({ type: "transcript", role: "assistant", text, final: true });
      d.s.adapter.last.emit({ type: "turnComplete" });
    };
    say("The title is bold now.");
    d.s.clock.advance(CHECK_AFTER_MS);
    const checks = () => d.s.adapter.last.sent.filter((m) => m.kind === "text" && m.text.startsWith("Check by the session")) as { text: string }[];
    expect(checks()).toHaveLength(1);
    expect(checks()[0]!.text).toBe(
      doubtLine(
        [
          { name: "computer", outcome: "ok", effect: "screen", acts: true, screen: "changed" },
          { name: "computer", outcome: "ok", effect: "screen", acts: true, screen: "unchanged" },
        ],
        { name: "computer", what: "changed nothing visible on the screen" },
      ),
    );
    expect(d.s.socket.of("check")).toEqual([{ type: "check", text: CHECK_DOUBT_NOTICE }]);
    expect(d.s.session.trace.events.find((e) => e.ev === "claim.check")).toMatchObject({ changes: 1, doubt: "computer changed nothing visible on the screen" });
    say("Sorry, that last click did not take.");
    d.s.clock.advance(CHECK_AFTER_MS * 3);
    expect(checks()).toHaveLength(1);
  });

  test("proof by the tool itself counts without a change on the screen: a setValue read back equal", async () => {
    const set = handTool("ui_act", "serial", "when_idle");
    const next = handTool("computer", "serial", "when_idle");
    const d = desk({ tools: [set.tool, next.tool] });
    await d.s.start();
    typed(d.s, "Fill in the name");
    d.s.adapter.last.emit({
      type: "toolCall",
      calls: [
        { id: "1", name: "ui_act", args: { ref: "@s1:e4", action: "setValue", value: "Ada" } },
        { id: "2", name: "computer", args: { commands: "key enter" } },
      ],
    });
    d.s.adapter.last.emit({ type: "turnComplete" });
    await tick();
    const run = set.runs[0]!;
    await run.ctx.host.axAct("@s1:e4", "setValue", "Ada");
    run.ctx.wantScreenshot();
    run.finish({ ok: true, readBack: { length: 3, equals: true } });
    await pass(d.s, SETTLE_TABLE.setValue.limitMs + 100);
    // Not skipped: the tool proved it.
    expect(next.runs).toHaveLength(1);
    next.runs[0]!.ctx.host.send({ type: "key", code: "Enter", key: "Enter", down: true, target: { pid: 200 } });
    next.runs[0]!.ctx.host.send({ type: "key", code: "Enter", key: "Enter", down: false, target: { pid: 200 } });
    d.paint(0, 0, 100, 50, 0);
    next.runs[0]!.ctx.wantScreenshot();
    next.runs[0]!.finish({ ok: true });
    await pass(d.s, SETTLE_TABLE.enter.limitMs + 100);
    expect(result(d.s, "1")).toMatchObject({ screen: "no visible change", screenNote: PROVED_NOTE });
    expect(result(d.s, "2")).toMatchObject({ screen: "changed" });
    d.s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    d.s.adapter.last.emit({ type: "transcript", role: "assistant", text: "Done.", final: true });
    d.s.adapter.last.emit({ type: "turnComplete" });
    d.s.clock.advance(CHECK_AFTER_MS * 2);
    expect(d.s.adapter.last.sent.filter((m) => m.kind === "text" && m.text.startsWith("Check by the session"))).toHaveLength(0);
    // Alone, the proved setValue counts as a change in the ledger.
    expect(isChange({ name: "ui_act", outcome: "ok", effect: "screen", acts: true, screen: "unchanged", proved: true })).toBe(true);
    expect(isChange({ name: "ui_act", outcome: "ok", effect: "screen", acts: true, screen: "unchanged" })).toBe(false);
  });

  test("a done said in the same turn as the calls, before their results: checked once they went out", async () => {
    const act = handTool("computer", "serial", "when_idle");
    const d = desk({ tools: [act.tool] });
    await d.s.start();
    typed(d.s, "Send it");
    d.s.call("1", "computer", { commands: "click 500 500" });
    // The model speaks after its call, in the same turn: "done" before any result.
    d.s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    d.s.adapter.last.emit({ type: "transcript", role: "assistant", text: "Done, it is sent.", final: true });
    d.s.adapter.last.emit({ type: "turnComplete" });
    await tick();
    expect(d.s.session.trace.events.some((e) => e.ev === "claim.early")).toBe(true);
    click(act.runs[0]!);
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish({ ok: true });
    await pass(d.s, SETTLE_TABLE.click.limitMs + 100);
    expect(result(d.s, "1")).toMatchObject({ screen: "no visible change" });
    // It goes quiet after the results: not checked at the spoken turn's wait, but at the longer one.
    d.s.clock.advance(CHECK_AFTER_MS);
    expect(d.s.adapter.last.sent.filter((m) => m.kind === "text" && m.text.startsWith("Check by the session"))).toHaveLength(0);
    d.s.clock.advance(EARLY_CHECK_AFTER_MS - CHECK_AFTER_MS);
    const checks = d.s.adapter.last.sent.filter((m) => m.kind === "text" && m.text.startsWith("Check by the session")) as { text: string }[];
    expect(checks).toHaveLength(1);
    expect(checks[0]!.text).toContain("You spoke in the same turn as your calls, before their results came back");
  });

  test("an announcement begun before the calls is no done before the fact, even when its words come after them; a call after an early turn clears it", async () => {
    const act = handTool("computer", "serial", "when_idle");
    const d = desk({ tools: [act.tool] });
    await d.s.start();
    typed(d.s, "Bring Chrome to the front and scroll");
    // Seen on 2026-12-16: the audio of "I'll switch Chrome to the front" began before the call, its transcript came after the results.
    d.s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    d.s.call("1", "computer", { commands: "click 500 500" });
    d.s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    d.s.adapter.last.emit({ type: "transcript", role: "assistant", text: "I'll switch Chrome to the front.", final: true });
    d.s.adapter.last.emit({ type: "turnComplete" });
    await tick();
    expect(d.s.session.trace.events.some((e) => e.ev === "claim.early")).toBe(false);
    click(act.runs[0]!);
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish({ ok: true });
    await pass(d.s, SETTLE_TABLE.click.limitMs + 100);
    // Its next call speaks after it, before its result: marked; the results go out; it goes on with another call.
    d.s.call("2", "computer", { commands: "scroll 500 500 0 500" });
    d.s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    d.s.adapter.last.emit({ type: "transcript", role: "assistant", text: "Scrolling down.", final: true });
    d.s.adapter.last.emit({ type: "turnComplete" });
    await tick();
    expect(d.s.session.trace.events.some((e) => e.ev === "claim.early")).toBe(true);
    await pass(d.s, 20);
    click(act.runs[1]!);
    act.runs[1]!.ctx.wantScreenshot();
    act.runs[1]!.finish({ ok: true });
    await pass(d.s, SETTLE_TABLE.click.limitMs + 100);
    d.s.clock.advance(CHECK_AFTER_MS);
    d.s.call("3", "computer", { commands: "click 300 300" });
    expect(d.s.session.trace.events.some((e) => e.ev === "claim.early.cleared")).toBe(true);
    await pass(d.s, 20);
    click(act.runs[2]!, 0.3, 0.3);
    act.runs[2]!.finish({ ok: true });
    await pass(d.s, SETTLE_TABLE.click.limitMs + 100);
    d.s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    d.s.adapter.last.emit({ type: "transcript", role: "assistant", text: "Done.", final: true });
    d.s.adapter.last.emit({ type: "turnComplete" });
    d.s.clock.advance(EARLY_CHECK_AFTER_MS * 2);
    // Whatever the check says of the last click, it no longer says the model spoke before its results.
    const checks = d.s.adapter.last.sent.filter((m) => m.kind === "text" && m.text.startsWith("Check by the session")) as { text: string }[];
    expect(checks.every((c) => !c.text.includes("You spoke in the same turn as your calls"))).toBe(true);
  });

  test("keys sent by pid to an app behind the one in front: no visible change is no evidence, nothing is skipped", async () => {
    const act = handTool("computer", "serial", "when_idle");
    const after = handTool("ui_act", "serial", "when_idle");
    const d = desk({ tools: [act.tool, after.tool] });
    d.s.host.frontmostApp = async () => ({ app: "Safari", pid: 100 });
    await d.s.start();
    typed(d.s, "Type hello in TextEdit");
    d.s.adapter.last.emit({
      type: "toolCall",
      calls: [
        { id: "1", name: "computer", args: { commands: 'type "hello"', app: "TextEdit" } },
        { id: "2", name: "ui_act", args: { ref: "@s1:e1", action: "press" } },
      ],
    });
    await tick();
    act.runs[0]!.ctx.host.send({ type: "text", text: "hello", target: { pid: 200 } });
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish({ ok: true });
    await pass(d.s, SETTLE_TABLE.type.limitMs + 100);
    // Not skipped: what was typed behind may well have taken.
    expect(after.runs).toHaveLength(1);
    after.runs[0]!.finish({ ok: true });
    await pass(d.s, SETTLE_TABLE.click.limitMs + 100);
    expect(result(d.s, "1")).toMatchObject({ screen: "no visible change" });
    expect(String(result(d.s, "1")!.screenNote)).toContain("is behind the app in front");
    expect(evidence(d.s)[0]).toMatchObject({ hidden: "the app with pid 200" });
    expect(evidence(d.s)[0]!.guards).toBeUndefined();
  });

  test("a change that came after the limit (a slow app) shows on the sharp screenshot: the result says changed", async () => {
    const act = handTool("computer", "serial", "when_idle");
    const d = desk({ tools: [act.tool] });
    // The app draws only when the sharp screenshot is taken.
    d.onPicture((w) => {
      if (w === SHARP_WIDTH) d.paint(200, 100, 280, 200, 0);
    });
    await d.s.start();
    d.s.call("1", "computer", { commands: "click 500 500" });
    await tick();
    click(act.runs[0]!);
    act.runs[0]!.ctx.wantScreenshot();
    act.runs[0]!.finish({ ok: true });
    await pass(d.s, SETTLE_TABLE.click.limitMs + 100);
    expect(result(d.s, "1")).toMatchObject({ screen: "changed", screenNote: LATE_NOTE });
    expect(d.s.session.trace.events.some((e) => e.ev === "evidence.late")).toBe(true);
  });

  test("a picture that never comes: the tool still runs after the cap, captions flow, and the batch settles as before", async () => {
    const act = handTool("computer", "serial", "when_idle");
    const d = desk({ tools: [act.tool] });
    await d.s.start();
    d.s.host.screenshot = () => new Promise(() => {});
    d.s.call("1", "computer", { commands: "click 500 500" });
    await tick();
    d.s.adapter.last.emit({ type: "transcript", role: "assistant", text: "Clicking", final: true });
    expect(d.s.socket.of("caption").map((c) => c.text)).toEqual(["Clicking"]);
    expect(act.runs).toHaveLength(0);
    await pass(d.s, EVIDENCE_SNAP_CAP_MS + 20);
    expect(act.runs).toHaveLength(1);
    expect(d.s.session.trace.events.some((e) => e.ev === "evidence")).toBe(false);
  });

  test("pictures that cannot be read turn the evidence off for the session; the tool runs", async () => {
    const act = handTool("computer", "serial", "when_idle");
    const s = setup({ tools: [act.tool], via: "video", evidence: {} });
    await s.start();
    s.call("1", "computer", { commands: "click 500 500" });
    await tick();
    await tick();
    expect(act.runs).toHaveLength(1);
    expect(s.session.trace.events.find((e) => e.ev === "evidence.off")).toMatchObject({ error: "not a JPEG or PNG" });
    const shots = s.host.shots;
    act.runs[0]!.finish({ ok: true });
    await tick();
    s.call("2", "computer", { commands: "click 500 500" });
    await tick();
    expect(act.runs).toHaveLength(2);
    // No more evidence pictures.
    expect(s.host.shots).toBe(shots);
  });
});

describe("the Operator (docs/livedesk.md#the-operator)", () => {
  const flush = async (n = 12) => {
    for (let i = 0; i < n; i++) await tick();
  };
  type Reply = Awaited<ReturnType<OperatorScript>>;
  const call = (name: string, args: Record<string, unknown> = {}): Reply => ({ calls: [{ id: `m-${name}`, name, args }] });
  /** A voice session with the real operate tools, and an Operator whose model plays `script` and whose tools the test drives. */
  const op = (script: OperatorScript, o: { limits?: NonNullable<SessionOptions["operator"]>["limits"]; extra?: Tool[]; evidence?: SessionOptions["evidence"] } = {}) => {
    const act = handTool("computer", "serial", "when_idle", "screen");
    const models: FakeOperatorModel[] = [];
    const s = setup({
      tools: [operateTool(), stopOperatingTool, answerTool, confirmTool],
      ...(o.evidence ? { evidence: o.evidence } : {}),
      operator: {
        tools: [act.tool, confirmTool, ...(o.extra ?? [])],
        model: () => {
          const m = new FakeOperatorModel(script);
          models.push(m);
          return m;
        },
        ...(o.limits ? { limits: o.limits } : {}),
      },
    });
    const report = () => s.adapter.last.results().filter((r) => r.scheduling === "when_idle").map((r) => r.result as Record<string, unknown>);
    return { s, act, models, report };
  };

  test("operate returns at once; each step runs through the serial lane; finish(done) after a change is the report, when_idle", async () => {
    const t = op((n) => (n === 1 ? call("computer", { commands: 'click 500 500 "OK"' }) : call("finish", { outcome: "done", summary: "Clicked OK." })));
    await t.s.start();
    t.s.call("v1", "operate", { task: "click OK", app: "TextEdit" });
    await flush();
    // The voice is not waiting: its audio still goes up while the step runs.
    expect(t.act.runs.length).toBe(1);
    t.s.session.handleBinary(new Uint8Array(3200));
    expect(t.s.adapter.last.sent.some((m) => m.kind === "audio")).toBe(true);
    expect(t.s.socket.states().at(-1)).toBe("acting");
    expect(t.s.adapter.last.results()).toEqual([]);
    t.act.runs[0]!.finish({ ok: true });
    await flush();
    const r = t.report();
    expect(r).toEqual([expect.objectContaining({ ok: true, outcome: "done", summary: "Clicked OK.", steps: 1, changed: ['computer click 500 500 "OK"'] })]);
    expect(t.s.socket.of("operator").map((m) => m.phase)).toEqual(["started", "step", "done"]);
    // The step's own answer went to the Operator, not to the voice; the Operator saw a screenshot each step.
    expect(t.models[0]!.requests.length).toBe(2);
    const last = t.models[0]!.requests[1]!.messages.at(-1)!;
    expect(JSON.stringify(last)).toContain("data:image/jpeg;base64,");
    expect(t.models[0]!.finished).toMatchObject({ ok: true, steps: 1 });
    // The step is in the trace as a tool run of its own, and the run's timings.
    const types = t.s.session.trace.events.map((e) => e.ev);
    expect(types).toContain("operator.start");
    expect(types).toContain("operator.step");
    expect(types).toContain("operator.end");
  });

  test("a task in one window: the opener makes it the target; each step's picture and its evidence are that window's, on its grid, and nothing is raised (docs/livedesk.md#windows-as-targets)", async () => {
    const opener: Tool = {
      decl: { name: "open_app", description: "o", parameters: { type: "object" } },
      lane: "serial",
      scheduling: "when_idle",
      effect: "none",
      run: async (_a, ctx) => {
        ctx.targetWindow?.({ id: 77, app: "Google Chrome", pid: 200, title: "LD page" });
        return { ok: true };
      },
    };
    const t = op((n) => (n === 1 ? call("computer", { commands: 'click 500 500 "OK"' }) : call("finish", { outcome: "done", summary: "Clicked OK." })), { extra: [opener], evidence: { decode: async (b) => ({ w: 2, h: 1, px: b }) } });
    await t.s.start();
    t.s.call("v1", "operate", { task: "in the window LD page, click OK", app: "Google Chrome", window: "LD page" });
    await flush();
    expect(t.act.runs.length).toBe(1);
    // The step sees the window's grid; its evidence is taken on that window's pictures.
    expect(t.act.runs[0]!.ctx.windowGrid).toBe(77);
    t.act.runs[0]!.finish({ ok: true });
    await flush();
    expect(t.report()).toEqual([expect.objectContaining({ outcome: "done" })]);
    // The step pictures, and the evidence's before-picture at its own width, all of window 77 (the hand tool sends no input, so nothing settles after it).
    expect(t.s.host.windowShots.length).toBeGreaterThanOrEqual(3);
    expect(new Set(t.s.host.windowShots)).toEqual(new Set([77]));
    expect(t.s.host.widths).toContain(EVIDENCE_WINDOW_WIDTH);
    const first = JSON.stringify(t.models[0]!.requests[0]!.messages);
    expect(first).toContain("The window now:");
    expect(first).toContain("(not in front)");
    expect(first).toContain("may be older than your last steps");
    const ev = t.s.session.trace.events.filter((e) => e.ev === "operator.shot");
    expect(ev.every((e) => (e as { window?: number }).window === 77)).toBe(true);
    expect(t.s.session.trace.events.some((e) => e.ev === "target.window")).toBe(true);
  });

  test("a target window that cannot be captured for a moment (a slide of desktops) is pictured again, not the person's screen", async () => {
    const opener: Tool = {
      decl: { name: "open_app", description: "o", parameters: { type: "object" } },
      lane: "serial",
      scheduling: "when_idle",
      effect: "none",
      run: async (_a, ctx) => {
        ctx.targetWindow?.({ id: 77, app: "Google Chrome", pid: 200, title: "LD page" });
        return { ok: true };
      },
    };
    const t = op((n) => (n === 1 ? call("finish", { outcome: "failed", summary: "Nothing." }) : call("finish", { outcome: "failed", summary: "Nothing." })), { extra: [opener] });
    t.s.host.shotFails = 2;
    await t.s.start();
    t.s.call("v1", "operate", { task: "in the window LD page, click OK", app: "Google Chrome", window: "LD page" });
    for (let i = 0; i < 40 && !t.models[0]?.requests.length; i++) await new Promise((r) => setTimeout(r, 50));
    expect(JSON.stringify(t.models[0]!.requests[0]!.messages)).toContain("The window now:");
    const retry = t.s.session.trace.events.find((e) => e.ev === "operator.shot.retry") as { tries?: number; ok?: boolean } | undefined;
    expect(retry).toMatchObject({ tries: 2, ok: true });
    expect(t.s.session.trace.events.filter((e) => e.ev === "operator.shot" && !(e as { window?: number }).window)).toEqual([]);
  });

  test("finish(done) with nothing changed is refused once with the facts; a second is taken as it is, changed nothing", async () => {
    const t = op(() => call("finish", { outcome: "done", summary: "Done." }));
    await t.s.start();
    t.s.call("v1", "operate", { task: "click OK" });
    await flush();
    expect(t.models[0]!.requests.length).toBe(2);
    expect(JSON.stringify(t.models[0]!.requests[1]!.messages)).toContain("Refused by the session: no step of this run changed anything");
    expect(t.report()).toEqual([expect.objectContaining({ outcome: "done", changed: "nothing on the screen changed" })]);
  });

  test("the hotkey (client interrupt) stops the run at once: the step is aborted, the report says stopped", async () => {
    const t = op(() => call("computer", { commands: 'click 1 1 "A"' }));
    await t.s.start();
    t.s.call("v1", "operate", { task: "click A" });
    await flush();
    const step = t.act.runs[0]!;
    t.s.session.handleText(JSON.stringify({ type: "interrupt" }));
    await flush();
    expect(step.ctx.signal.aborted).toBe(true);
    expect(t.report()).toEqual([expect.objectContaining({ ok: false, outcome: "stopped", steps: 1 })]);
    expect(t.models[0]!.finished).toMatchObject({ ok: false });
  });

  test("the person speaking over the voice does not stop the Operator; a plain spoken stop does", async () => {
    const t = op(() => call("computer", { commands: 'click 1 1 "A"' }));
    await t.s.start();
    t.s.call("v1", "operate", { task: "click A" });
    await flush();
    t.s.adapter.last.emit({ type: "interrupted" });
    await flush();
    expect(t.act.runs[0]!.ctx.signal.aborted).toBe(false);
    t.s.adapter.last.emit({ type: "transcript", role: "user", text: "Stop!", final: true });
    await flush();
    expect(t.act.runs[0]!.ctx.signal.aborted).toBe(true);
    expect(t.report()).toEqual([expect.objectContaining({ outcome: "stopped", summary: expect.stringContaining("the person said stop") })]);
  });

  test("one run at a time: a second operate is refused unless it replaces the first; stop_operating stops it", async () => {
    const t = op(() => call("computer", { commands: 'click 1 1 "A"' }));
    await t.s.start();
    t.s.call("v1", "operate", { task: "click A" });
    await flush();
    t.s.call("v2", "operate", { task: "click B" });
    await flush();
    expect(t.report()).toEqual([expect.objectContaining({ error: expect.stringContaining("replace: true") })]);
    t.s.call("v3", "operate", { task: "click B", replace: true });
    await flush();
    const results = t.s.adapter.last.results();
    // The replaced run's report needs no words: the voice already spoke of the new task.
    expect(results.find((r) => r.id === "v1")).toMatchObject({ scheduling: "silent", result: { outcome: "stopped", summary: expect.stringContaining("replaced") } });
    expect(t.models.length).toBe(2);
    t.s.call("v4", "stop_operating");
    await flush();
    expect(t.s.adapter.last.results().find((r) => r.id === "v3")!.result).toMatchObject({ outcome: "stopped" });
    expect(t.s.adapter.last.results().find((r) => r.id === "v4")).toMatchObject({ scheduling: "silent", result: { ok: true, stopped: "click B" } });
    t.s.call("v5", "stop_operating");
    await flush();
    expect(t.s.adapter.last.results().find((r) => r.id === "v5")).toMatchObject({ scheduling: "when_idle", result: { error: "no Operator task is running" } });
  });

  test("the report leads with the sentence to say, goes out at once (no screenshot), and the gap to the voice's audio is traced", async () => {
    const t = op((n) => (n === 1 ? call("computer", { commands: 'click 500 500 "OK"' }) : call("finish", { outcome: "done", summary: "已点击确定。" })));
    await t.s.start();
    t.s.call("v1", "operate", { task: "click OK", app: "TextEdit" });
    await flush();
    t.act.runs[0]!.finish({ ok: true });
    await flush();
    const r = t.report().at(-1)!;
    expect(Object.keys(r).slice(0, 2)).toEqual(["say", "sayHow"]);
    expect(r).toMatchObject({ say: "已点击确定。", sayHow: expect.stringContaining("Say exactly this sentence") });
    // The Operator was asked for that sentence in the person's language (the session's: en here).
    expect(JSON.stringify(t.models[0]!.requests[0]!.messages[0])).toContain("in their language (en)");
    const ev = t.s.session.trace.events;
    const sent = ev.findIndex((e) => e.ev === "report.sent");
    expect(sent).toBeGreaterThan(-1);
    expect(ev.slice(sent).some((e) => e.ev === "shot.requested")).toBe(false);
    t.s.clock.advance(1200);
    t.s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
    expect(ev.find((e) => e.ev === "report.spoken")).toMatchObject({ afterMs: 1200 });
  });

  test("the same spoken line within 20 s is traced as speech.repeat (measurement only)", async () => {
    const t = op(() => call("computer", { commands: 'click 1 1 "A"' }));
    await t.s.start();
    const line = (text: string) => t.s.adapter.last.emit({ type: "transcript", role: "assistant", text, final: true });
    line("好的，马上为您发送。");
    t.s.clock.advance(2500);
    line("好的 马上为您发送");
    t.s.clock.advance(21_000);
    line("好的，马上为您发送。");
    expect(t.s.session.trace.events.filter((e) => e.ev === "speech.repeat")).toEqual([expect.objectContaining({ afterMs: 2500 })]);
  });

  describe("one run per intent (docs/livedesk.md#one-run-per-intent)", () => {
    const steps = () => op((n) => call("computer", { commands: `click ${n} 1 "A"` }));
    const result = (t: ReturnType<typeof op>, id: string) => t.s.adapter.last.results().find((r) => r.id === id);
    const lastRequest = (t: ReturnType<typeof op>) => JSON.stringify(t.models.at(-1)!.requests.at(-1)!.messages.at(-1));

    test("the same task again starts nothing and is answered silent", async () => {
      const t = steps();
      await t.s.start();
      t.s.call("v1", "operate", { task: "Scroll to the very top of the page", app: "Google Chrome" });
      await flush();
      t.s.call("v2", "operate", { task: "scroll to the very top of the page.", app: "Google Chrome" });
      t.s.call("v3", "operate", { task: "Scroll to the very top", app: "Google Chrome" });
      await flush();
      expect(result(t, "v2")).toMatchObject({ scheduling: "silent", result: { ok: true, kept: "same" } });
      expect(result(t, "v3")).toMatchObject({ scheduling: "silent", result: { kept: "same" } });
      expect(t.models.length).toBe(1);
      expect(t.act.runs[0]!.ctx.signal.aborted).toBe(false);
    });

    test("add, or a corrected task even with replace, goes to the running run as a note for its next step", async () => {
      const t = steps();
      await t.s.start();
      t.s.call("v1", "operate", { task: "Click the Post button and type '正在打造 Skydive 的全新替代品！今天正式发布，欢迎交流。'", app: "Google Chrome" });
      await flush();
      t.s.call("v2", "operate", { task: "Click the Post button and type '正在打造 Skydive 的全新替代品！欢迎交流。'", app: "Google Chrome", replace: true });
      await flush();
      expect(result(t, "v2")).toMatchObject({ scheduling: "silent", result: { kept: "added" } });
      expect(t.models.length).toBe(1);
      t.act.runs[0]!.finish({ ok: true });
      await flush();
      expect(lastRequest(t)).toContain("The person added:");
      expect(lastRequest(t)).toContain("the task is now:");
      t.s.call("v3", "operate", { task: "x", add: "and add a smiley at the end" });
      await flush();
      expect(result(t, "v3")).toMatchObject({ scheduling: "silent", result: { kept: "added" } });
      t.act.runs[1]!.finish({ ok: true });
      await flush();
      expect(lastRequest(t)).toContain("and add a smiley at the end");
      // Said once in a step: the step after does not repeat it; the task the model reads every step carries it from then on.
      t.act.runs[2]!.finish({ ok: true });
      await flush();
      expect(lastRequest(t)).not.toContain("smiley");
      const taskMessage = JSON.stringify(t.models.at(-1)!.requests.at(-1)!.messages[1]);
      expect(taskMessage).toContain("later words for this task");
      expect(taskMessage).toContain("and add a smiley at the end");
      expect(t.s.session.trace.events.filter((e) => e.ev === "operator.note").length).toBe(2);
    });

    test("a different task without replace is refused; with replace the new run is told what the stopped one did", async () => {
      const t = steps();
      await t.s.start();
      t.s.call("v1", "operate", { task: "Like the first post on the page" });
      await flush();
      t.act.runs[0]!.finish({ ok: true });
      await flush();
      t.s.call("v2", "operate", { task: "Open the settings menu" });
      await flush();
      expect(String((result(t, "v2")!.result as Record<string, unknown>).error)).toContain("add set to their new words");
      t.s.call("v3", "operate", { task: "Open the settings menu", replace: true });
      await flush();
      expect(t.models.length).toBe(2);
      const first = JSON.stringify(t.models[1]!.requests[0]!.messages.at(-1));
      expect(first).toContain("It replaced a stopped task");
      expect(first).toContain('computer click 1 1 \\"A\\"');
      expect(result(t, "v1")).toMatchObject({ scheduling: "silent" });
    });

    test("finish is not taken while added words wait unread", async () => {
      let gate: (() => void) | undefined;
      const t = op(async (n) => {
        if (n === 1) {
          await new Promise<void>((r) => (gate = r));
          return call("finish", { outcome: "failed", summary: "No." });
        }
        return call("finish", { outcome: "failed", summary: "Read it." });
      });
      await t.s.start();
      t.s.call("v1", "operate", { task: "click A" });
      await flush();
      t.s.call("v2", "operate", { task: "click A", add: "the blue one" });
      await flush();
      gate!();
      await flush();
      expect(t.models[0]!.requests.length).toBe(2);
      expect(JSON.stringify(t.models[0]!.requests[1]!.messages.at(-1))).toContain("the blue one");
      expect(result(t, "v1")!.result).toMatchObject({ summary: "Read it." });
    });

    test("while the person still speaks, operate waits a moment; a newer one for the same app takes its place", async () => {
      const t = steps();
      await t.s.start();
      const loud = new Uint8Array(3200);
      new DataView(loud.buffer).setInt16(0, 0);
      for (let i = 0; i < 1600; i++) new DataView(loud.buffer).setInt16(i * 2, i % 2 ? 4000 : -4000, true);
      t.s.session.handleBinary(loud);
      t.s.call("v1", "operate", { task: "Scroll to the top and click Post", app: "Google Chrome" });
      await flush();
      expect(t.models.length).toBe(0);
      t.s.clock.advance(800);
      t.s.session.handleBinary(loud);
      t.s.call("v2", "operate", { task: "Scroll to the top, click Post and type hello", app: "Google Chrome" });
      await flush();
      expect(result(t, "v1")).toMatchObject({ scheduling: "silent", result: { kept: "superseded" } });
      expect(t.models.length).toBe(0);
      t.s.clock.advance(START_DELAY_MS);
      await flush();
      expect(t.models.length).toBe(1);
      expect(JSON.stringify(t.models[0]!.requests[0]!.messages)).toContain("type hello");
      // Stopped in that moment, by the hotkey or by the word: it never starts, and says so.
      for (const [id, stop] of [["s1", () => t.s.session.handleText(JSON.stringify({ type: "interrupt" }))], ["s2", () => t.s.adapter.last.emit({ type: "transcript", role: "user", text: "停", final: true })]] as const) {
        t.s.session.handleBinary(loud);
        t.s.call(id, "operate", { task: "Open the calendar", app: "Calendar", replace: true });
        await flush();
        stop();
        t.s.clock.advance(START_DELAY_MS);
        await flush();
        expect(result(t, id)).toMatchObject({ result: { outcome: "stopped", steps: 0 } });
        expect(t.models.length).toBe(1);
      }
      // A quiet microphone: the next one starts at once.
      t.s.clock.advance(SPEAKING_RECENT_MS);
      t.s.call("v3", "operate", { task: "Open the settings menu", replace: true });
      await flush();
      expect(t.models.length).toBe(2);
    });
  });

  test("the Operator's confirm is asked aloud by the voice; the spoken yes answers it", async () => {
    const t = op((n) => (n === 1 ? call("confirm", { question: "Send it now?" }) : call("finish", { outcome: "needs_person", summary: "Asked." })));
    await t.s.start();
    t.s.call("v1", "operate", { task: "send it" });
    await flush();
    expect(t.s.socket.of("confirm")).toEqual([expect.objectContaining({ question: "Send it now?" })]);
    const relay = t.s.adapter.last.sent.find((m): m is Extract<Sent, { kind: "text" }> => m.kind === "text" && m.text.includes('the person\'s yes is needed for: "Send it now?"'));
    expect(relay?.text).toContain('never say "Operator"');
    t.s.adapter.last.emit({ type: "transcript", role: "user", text: "yes", final: true });
    await flush();
    expect(t.s.socket.of("confirm.done")).toEqual([expect.objectContaining({ allow: true, reason: "answer" })]);
    expect(JSON.stringify(t.models[0]!.requests[1]!.messages)).toContain('{\\"allowed\\":true}');
    expect(t.report()).toEqual([expect.objectContaining({ outcome: "needs_person" })]);
  });

  describe("the person's answer goes to the waiting Operator (the voice session of 2026-12-16)", () => {
    // The trace: the Operator asked "Post it now?", the voice heard "yes" and called operate(replace: true) with
    // the answer as a new task; that killed the waiting run, the new one asked again, and so on.
    const asking = () => op((n) => (n === 1 ? call("confirm", { question: 'Post "hello" on X now?' }) : call("finish", { outcome: "needs_person", summary: "Asked." })));
    const texts = (t: ReturnType<typeof op>) => t.s.adapter.last.sent.filter((m): m is Extract<Sent, { kind: "text" }> => m.kind === "text").map((m) => m.text);

    test("operate while the Operator waits for an answer is refused, replace or not, and the run lives on; answer resolves it", async () => {
      const t = asking();
      await t.s.start();
      t.s.call("v1", "operate", { task: "post hello on X" });
      await flush();
      expect(t.s.socket.of("confirm").length).toBe(1);
      t.s.call("v2", "operate", { task: "yes, post it", replace: true });
      await flush();
      const refused = t.s.adapter.last.results().find((r) => r.id === "v2")!.result as Record<string, unknown>;
      expect(String(refused.error)).toContain("waiting for the person's answer");
      expect(String(refused.error)).toContain("call answer");
      // The waiting run was not stopped and no second run began.
      expect(t.models.length).toBe(1);
      expect(t.s.adapter.last.results().find((r) => r.id === "v1")).toBeUndefined();
      t.s.call("v3", "answer", { yes: true });
      await flush();
      expect(t.s.adapter.last.results().find((r) => r.id === "v3")).toMatchObject({ scheduling: "silent", result: { ok: true, yes: true } });
      expect(t.s.socket.of("confirm.done")).toEqual([expect.objectContaining({ allow: true })]);
      expect(JSON.stringify(t.models[0]!.requests[1]!.messages)).toContain('{\\"allowed\\":true}');
      expect(t.report().at(-1)).toMatchObject({ outcome: "needs_person" });
      expect(t.s.session.trace.events.filter((e) => e.ev === "confirm.answer")).toEqual([expect.objectContaining({ by: "tool", allow: true })]);
    });

    test("a spoken yes answers it directly and the voice is told; an operate right after is refused as already answered", async () => {
      // After the yes the run goes on to its Post click (a step that is still running).
      const t = op((n) => (n === 1 ? call("confirm", { question: 'Post "hello" on X now?' }) : call("computer", { commands: 'click 900 600 "Post"' })));
      await t.s.start();
      t.s.call("v1", "operate", { task: "post hello on X" });
      await flush();
      t.s.adapter.last.emit({ type: "transcript", role: "user", text: "Post it.", final: true });
      await flush();
      expect(t.s.socket.of("confirm.done")).toEqual([expect.objectContaining({ allow: true, reason: "answer" })]);
      // Context only (docs/livedesk.md#words-said-once): no line of its own, it rides on the next tool result.
      expect(texts(t).some((x) => x.includes("was applied to the Operator's question"))).toBe(false);
      t.s.call("v2", "operate", { task: "post it", replace: true });
      await flush();
      expect(String((t.s.adapter.last.results().find((r) => r.id === "v2")!.result as Record<string, unknown>).session)).toContain("Do not call operate");
      // The answer passed on as a task starts nothing, and needs no words (docs/livedesk.md#one-run-per-intent).
    expect(t.s.adapter.last.results().find((r) => r.id === "v2")).toMatchObject({ scheduling: "silent", result: { ok: true, kept: "same" } });
      expect(t.models.length).toBe(1);
      // The click it was waiting for runs: the gate saw the yes.
      expect(t.act.runs.length).toBe(1);
    });

    test("answer after a spoken answer already applied it is ok and silent, not an error that makes the voice speak", async () => {
      const t = op((n) => (n === 1 ? call("confirm", { question: 'Post "hello" on X now?' }) : call("computer", { commands: 'click 900 600 "Post"' })));
      await t.s.start();
      t.s.call("v1", "operate", { task: "post hello on X" });
      await flush();
      t.s.adapter.last.emit({ type: "transcript", role: "user", text: "好。", final: true });
      t.s.call("v2", "answer", { yes: true });
      await flush();
      expect(t.s.adapter.last.results().find((r) => r.id === "v2")).toMatchObject({ scheduling: "silent", result: { ok: true, yes: true } });
    });

    test("a spoken no answers it as no; answer with nothing open is an error", async () => {
      const t = asking();
      await t.s.start();
      t.s.call("v0", "answer", { yes: true });
      await flush();
      expect(JSON.stringify(t.s.adapter.last.results().find((r) => r.id === "v0")!.result)).toContain("no question is open");
      t.s.call("v1", "operate", { task: "post hello on X" });
      await flush();
      t.s.adapter.last.emit({ type: "transcript", role: "user", text: "别发", final: true });
      await flush();
      expect(t.s.socket.of("confirm.done")).toEqual([expect.objectContaining({ allow: false })]);
      expect(JSON.stringify(t.models[0]!.requests[1]!.messages)).toContain('{\\"allowed\\":false}');
    });
  });

  describe("a yes belongs to the question it answers (the X session of 2026-12-16, 17:14)", () => {
    // The trace: the Operator asked 'Post "…今天正式发布…" on X now?'; the person said "不是今天发布，你帮我改一下内容";
    // the voice proposed a new text and asked "您看这样可以吗？"; the person's "可以" was applied to the Operator's
    // question for the OLD text, and the old text was posted.
    const OLD = "正在打造 Skydive的全新替代品，希望能为追求高效工作流的大家提供更多选择！今天正式发布，欢迎感兴趣的朋友交流想法或关注进展。";
    const NEW = "正在打造 Skydive的全新替代品，希望能为追求高效工作流的大家提供更多选择！欢迎感兴趣的朋友交流想法或关注进展。";
    const allowed = (req: { messages: unknown[] }) => JSON.stringify(req.messages).includes('{\\"allowed\\":true}');
    /** Each run: confirm quoting its task's text, then the Post click only on yes, else finish. */
    const poster = () =>
      op((n, req) => {
        const task = JSON.stringify(req.messages);
        // A run that replaced the old one is told the old task once, in its first step.
        const text = task.includes("今天正式发布") && !task.includes("It replaced a stopped task") ? OLD : NEW;
        if (n === 1) return call("confirm", { question: `Post "${text}" on X now?` });
        if (n === 2 && allowed(req)) return call("computer", { commands: 'click 643 433 "Post"', irreversible: true });
        return call("finish", { outcome: "needs_person", summary: "Not posted." });
      });
    const posted = (t: ReturnType<typeof op>) => t.act.runs.map((r) => String(r.args.commands));

    test("the person's correction answers no; the voice's own question and its yes do not post the old text; the new text goes as a new task", async () => {
      const t = poster();
      await t.s.start();
      t.s.call("v1", "operate", { task: `Click the Post button and type '${OLD}'`, app: "Google Chrome" });
      await flush();
      expect(t.s.socket.of("confirm").length).toBe(1);
      t.s.adapter.last.emit({ type: "transcript", role: "user", text: "不是今天发布，你帮我改一下内容。", final: true });
      await flush();
      expect(t.s.socket.of("confirm.done")).toEqual([expect.objectContaining({ allow: false, reason: "answer" })]);
      expect(t.s.session.trace.events.filter((e) => e.ev === "confirm.answer")).toEqual([expect.objectContaining({ by: "objection", allow: false })]);
      t.s.adapter.last.emit({ type: "transcript", role: "assistant", text: `好的，改成：“${NEW}”您看这样可以吗？`, final: true });
      t.s.adapter.last.emit({ type: "transcript", role: "user", text: "可以。", final: true });
      await flush();
      t.s.call("v2", "operate", { task: `Click the Post button and type '${NEW}'`, app: "Google Chrome", replace: true });
      await flush();
      expect(t.models.length).toBe(2);
      // The old run never clicked Post.
      expect(posted(t)).toEqual([]);
      expect(JSON.stringify(t.models[0]!.requests.map((r) => r.messages))).toContain('{\\"allowed\\":false}');
    });

    test("with no correction in between: a yes after the voice asked about another text is not applied; operate with the new text answers the old question no", async () => {
      const t = poster();
      await t.s.start();
      t.s.call("v1", "operate", { task: `Click the Post button and type '${OLD}'`, app: "Google Chrome" });
      await flush();
      t.s.adapter.last.emit({ type: "transcript", role: "assistant", text: `要不要改成：“${NEW}”可以吗？`, final: true });
      t.s.adapter.last.emit({ type: "transcript", role: "user", text: "可以。", final: true });
      await flush();
      expect(t.s.socket.of("confirm.done")).toEqual([]);
      expect(t.s.session.trace.events.some((e) => e.ev === "confirm.unbound")).toBe(true);
      // The voice model's own answer is refused the same way.
      t.s.call("v1b", "answer", { yes: true });
      await flush();
      expect(JSON.stringify(t.s.adapter.last.results().find((r) => r.id === "v1b")!.result)).toContain("not applied");
      t.s.call("v2", "operate", { task: `Click the Post button and type '${NEW}'`, app: "Google Chrome", replace: true });
      await flush();
      expect(t.s.socket.of("confirm.done")).toEqual([expect.objectContaining({ allow: false })]);
      expect(t.s.session.trace.events.filter((e) => e.ev === "confirm.answer")).toEqual([expect.objectContaining({ by: "replace", allow: false })]);
      expect(t.models.length).toBe(2);
      expect(posted(t)).toEqual([]);
      // The new run asks about the new text; the person's yes to that one posts it.
      t.s.adapter.last.emit({ type: "transcript", role: "assistant", text: `现在发布“${NEW}”吗？`, final: true });
      t.s.adapter.last.emit({ type: "transcript", role: "user", text: "可以", final: true });
      await flush();
      expect(posted(t)).toEqual(['click 643 433 "Post"']);
    });

    test("a corrected text as add while the question is open: answered no, the run restarts with the new text and its done steps, the old text is never posted", async () => {
      // A run that clicks the box first (a step that changed the screen), then asks.
      const t = op((n, req) => {
        const msgs = JSON.stringify(req.messages);
        const text = msgs.includes("It replaced a stopped task") || msgs.includes("The person changed the text") ? NEW : OLD;
        if (n === 1 && text === OLD) return call("computer", { commands: 'click 400 300 "Post text"' });
        if ((n === 2 && text === OLD) || (n === 1 && text === NEW)) return call("confirm", { question: `Post "${text}" on X now?` });
        if (allowed(req)) return call("computer", { commands: 'click 643 433 "Post"', irreversible: true });
        return call("finish", { outcome: "needs_person", summary: "Not posted." });
      });
      await t.s.start();
      t.s.call("v1", "operate", { task: `Click the Post button and type '${OLD}'`, app: "Google Chrome" });
      await flush();
      t.act.runs[0]!.finish({ ok: true });
      await flush();
      expect(t.s.socket.of("confirm").length).toBe(1);
      // A note would wait for the next step while the old question stays open: a text change is never a note.
      t.s.call("v2", "operate", { task: "x", add: `不是今天发布，改成“${NEW}”`, app: "Google Chrome" });
      await flush();
      expect(t.s.socket.of("confirm.done")[0]).toMatchObject({ allow: false });
      expect(t.s.session.trace.events.filter((e) => e.ev === "confirm.answer")).toEqual([expect.objectContaining({ by: "replace", allow: false })]);
      expect(t.s.session.trace.events.some((e) => e.ev === "operator.restart")).toBe(true);
      expect(t.models.length).toBe(2);
      const first = JSON.stringify(t.models[1]!.requests[0]!.messages);
      expect(first).toContain("It replaced a stopped task");
      expect(first).toContain("Post text");
      expect(first).toContain(NEW);
      // The old run's report needs no words; it never clicked Post.
      expect(t.s.adapter.last.results().find((r) => r.id === "v1")).toMatchObject({ scheduling: "silent" });
      expect(posted(t)).toEqual(['click 400 300 "Post text"']);
      // A yes to the new question posts the new text.
      t.s.adapter.last.emit({ type: "transcript", role: "user", text: "可以", final: true });
      await flush();
      expect(posted(t)).toEqual(['click 400 300 "Post text"', 'click 643 433 "Post"']);
      expect(JSON.stringify(t.models[1]!.requests.at(-1)!.messages)).toContain(NEW);
    });

    test("a new text in add without quotes, to a question that quotes none (the rig session of 2026-12-16): answered no and restarted; a yes in add is no change", async () => {
      const t = op((n, req) => {
        const msgs = JSON.stringify(req.messages);
        if (n === 1) return call("confirm", { question: msgs.includes("The person changed it") ? "Post the new text now?" : "Click Post to send the draft?" });
        return call("finish", { outcome: "needs_person", summary: "Not posted." });
      });
      await t.s.start();
      t.s.call("v1", "operate", { task: "In the Draft box click Post to send the text", app: "Google Chrome" });
      await flush();
      expect(t.s.socket.of("confirm").length).toBe(1);
      // The answer passed on as add is no change: refused, the question stays open.
      t.s.call("v2", "operate", { task: "In the Draft box click Post to send the text", add: "可以", replace: true });
      await flush();
      expect(String((t.s.adapter.last.results().find((r) => r.id === "v2")!.result as Record<string, unknown>).error)).toContain("waiting for the person's answer");
      expect(t.s.socket.of("confirm.done")).toEqual([]);
      t.s.call("v3", "operate", { task: "In the Draft box click Post to send the text", add: "周四上午十点开会，地点三楼会议室。", replace: true });
      await flush();
      expect(t.s.socket.of("confirm.done")).toEqual([expect.objectContaining({ allow: false, reason: "answer" })]);
      expect(t.models.length).toBe(2);
      const first = JSON.stringify(t.models[1]!.requests[0]!.messages);
      expect(first).toContain("The person changed it");
      expect(first).toContain("周四上午十点开会");
      expect(t.s.socket.of("confirm").at(-1)).toMatchObject({ question: "Post the new text now?" });
    });

    test("the voice putting the Operator's own question again keeps the yes bound to it", async () => {
      const t = poster();
      await t.s.start();
      t.s.call("v1", "operate", { task: `Click the Post button and type '${NEW}'`, app: "Google Chrome" });
      await flush();
      t.s.adapter.last.emit({ type: "transcript", role: "user", text: "怎么只有一半", final: true });
      t.s.adapter.last.emit({ type: "transcript", role: "assistant", text: `请问现在发布“${NEW.slice(0, 20)}”吗？`, final: true });
      t.s.adapter.last.emit({ type: "transcript", role: "user", text: "是的", final: true });
      await flush();
      expect(t.s.socket.of("confirm.done")).toEqual([expect.objectContaining({ allow: true })]);
    });
  });

  test("the same quoted text worded again, replace or not, restarts nothing (five starts in 7 s on 2026-12-16)", async () => {
    const t = op(() => call("computer", { commands: 'click 1 1 "A"' }));
    await t.s.start();
    t.s.call("v1", "operate", { task: "In the compose modal, select all text, delete it, and type '正在全面评估'" });
    await flush();
    t.s.call("v2", "operate", { task: "In the compose modal on X, select all text, delete it completely, and type '正在全面评估'", replace: true });
    await flush();
    expect(t.s.adapter.last.results().find((r) => r.id === "v2")).toMatchObject({ scheduling: "silent", result: { kept: "added" } });
    expect(t.models.length).toBe(1);
    // Later, and in quite other words: the same text is still the same intent.
    t.s.clock.advance(30_000);
    t.s.call("v3", "operate", { task: "Clear the X post box and put '正在全面评估' in it", replace: true });
    await flush();
    expect(t.s.adapter.last.results().find((r) => r.id === "v3")).toMatchObject({ scheduling: "silent", result: { kept: "added" } });
    expect(t.models.length).toBe(1);
    expect(t.act.runs[0]!.ctx.signal.aborted).toBe(false);
  });

  test("an Operator question nobody answers ends the run for the person, saying so", async () => {
    const t = op((n) => (n === 1 ? call("confirm", { question: "Post it now?" }) : call("computer", { commands: 'click 643 433 "Post"' })));
    await t.s.start();
    t.s.call("v1", "operate", { task: "post it" });
    await flush();
    t.s.clock.advance(CONFIRM_TIMEOUT_MS);
    await flush();
    expect(t.report()).toEqual([expect.objectContaining({ outcome: "needs_person", summary: expect.stringContaining("No answer") })]);
    // The session's own words lead the report too (docs/livedesk.md#the-report-said-at-once), to be said in the person's language.
    expect(t.report()[0]).toMatchObject({ say: expect.stringContaining("No answer"), sayHow: expect.stringContaining("in their language"), ok: false });
    expect(Object.keys(t.report()[0]!)[0]).toBe("say");
    expect(t.act.runs).toEqual([]);
  });

  test("limits: the step cap and actions that change nothing end the run as failed", async () => {
    const t = op(() => call("computer", { commands: 'click 1 1 "A"' }), { limits: { steps: 2 } });
    await t.s.start();
    t.s.call("v1", "operate", { task: "click A" });
    for (let i = 0; i < 2; i++) {
      await flush();
      t.act.runs.at(-1)!.finish({ ok: true });
    }
    await flush();
    expect(t.report()).toEqual([expect.objectContaining({ outcome: "failed", summary: "Stopped at the limit of 2 steps without finishing.", steps: 2 })]);
  });

  test("an unknown tool or a call without a tool is answered to the Operator, not run", async () => {
    const t = op((n) => (n === 1 ? call("ui_act", {}) : n === 2 ? { calls: [], text: "thinking" } : call("finish", { outcome: "failed", summary: "No." })));
    await t.s.start();
    t.s.call("v1", "operate", { task: "x" });
    await flush();
    const sent = JSON.stringify(t.models[0]!.requests[2]!.messages);
    expect(sent).toContain("there is no tool named ui_act");
    expect(sent).toContain("Call exactly one tool");
    expect(t.report()).toEqual([expect.objectContaining({ outcome: "failed", steps: 0 })]);
  });

  test("the claim check: a spoken turn while it works gets the facts once; a failed report is told once after the voice's turn", async () => {
    let fail = false;
    const t = op((n) => (fail ? call("finish", { outcome: "failed", summary: "The page did not load." }) : call("computer", { commands: `click ${n} 1 "A"` })));
    await t.s.start();
    t.s.session.handleText(JSON.stringify({ type: "text", text: "click A" }));
    t.s.call("v1", "operate", { task: "click A" });
    t.s.adapter.last.emit({ type: "turnComplete" });
    await flush();
    const say = () => {
      t.s.adapter.last.emit({ type: "audio", pcm: new Uint8Array(480), sampleRate: 24000 });
      t.s.adapter.last.emit({ type: "transcript", role: "assistant", text: "Done!", final: true });
      t.s.adapter.last.emit({ type: "turnComplete" });
    };
    const checks = () => t.s.adapter.last.sent.filter((m): m is Extract<Sent, { kind: "text" }> => m.kind === "text" && m.text.startsWith("Check by the session"));
    say();
    t.s.clock.advance(CHECK_AFTER_MS + 400);
    // The facts while it works are context (docs/livedesk.md#words-said-once): no turn of their own, sent once.
    expect(checks()).toEqual([]);
    expect(t.s.session.trace.events.filter((e) => e.ev === "session.silent")).toEqual([expect.objectContaining({ why: "operator.busy" })]);
    say();
    t.s.clock.advance(CHECK_AFTER_MS + 400);
    expect(t.s.session.trace.events.filter((e) => e.ev === "session.silent").length).toBe(1);
    fail = true;
    t.act.runs[0]!.finish({ ok: true });
    await flush();
    expect(t.report().at(-1)).toMatchObject({ ok: false, outcome: "failed", session: expect.stringContaining("the Operator is still working on \"click A\"") });
    say();
    t.s.clock.advance(CHECK_AFTER_MS + 400);
    expect(checks().at(-1)!.text).toContain("the Operator's report for this request is failed: The page did not load.");
  });
});
