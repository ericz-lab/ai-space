/**
 * A Live Desk session without Electron (docs/electron-desktop.md#live-desk): src/main/livedesk.ts
 * against a scripted socket, microphone, overlay and clock. What goes up (start, audio after
 * `ready`, interrupt, stop, confirm), what the overlay gets, and when Esc and the confirm keys are
 * held.
 */
import { describe, expect, test } from "bun:test";
import { SpaceError } from "../core/check.ts";
import type { ClientMessage, ServerMessage } from "../shared/livedesk.ts";
import type { DeskInput } from "../shared/livedesk-view.ts";
import { en } from "../shared/strings/livedesk.ts";
import { en as pairing } from "../shared/strings/pairing.ts";
import { type DeskDeps, type DeskSpace, LiveDesk, STOP_WAIT_MS } from "./livedesk.ts";
import type { MicEvents, SocketLike } from "./voice-flow.ts";

function rig(o: { space?: DeskSpace | undefined; status?: () => Promise<unknown>; language?: string } = {}) {
  let now = 0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const sent: (ClientMessage | { binary: number })[] = [];
  const pushed: DeskInput[] = [];
  const spoken: number[] = [];
  const keys: string[] = [];
  const hides: number[] = [];
  const placed: { width: number; height: number; display?: number }[] = [];
  let mic: MicEvents | null = null;
  let micStops = 0;
  let sockets = 0;
  const ws: SocketLike & { closed?: number } = {
    binaryType: "",
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(d) {
      sent.push(typeof d === "string" ? (JSON.parse(d) as ClientMessage) : { binary: d.length });
    },
    close(code) {
      ws.closed = code ?? 1000;
    },
  };
  const space: DeskSpace | undefined = "space" in o ? o.space : { id: "c1", name: "This Mac", status: "ready", local: true };
  const d: DeskDeps = {
    now: () => now,
    after: (ms, fn) => {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return () => void (t.live = false);
    },
    say: (k, vars = {}) => ({ ...en, ...pairing })[k].replace(/\{(\w+)\}/g, (_m, v: string) => vars[v] ?? ""),
    space: () => space,
    status: o.status ?? (async () => ({ on: true })),
    openSocket: () => {
      sockets++;
      return ws;
    },
    language: () => o.language ?? "en",
    overlay: { open: () => {}, push: (i) => void pushed.push(i), speaker: (p) => void spoken.push(p.length), place: (s, display) => void placed.push({ ...s, ...(display !== undefined ? { display } : {}) }), hide: (ms) => void hides.push(ms) },
    mic: {
      start: (e) => {
        mic = e;
      },
      stop: () => {
        micStops++;
        mic = null;
      },
    },
    keys: { esc: (on) => void keys.push(`esc ${on}`), confirm: (on) => void keys.push(`confirm ${on}`) },
    log: () => {},
  };
  const desk = new LiveDesk(d);
  const from = (m: ServerMessage) => ws.onmessage?.({ data: JSON.stringify(m) });
  const ready = () => from({ type: "ready", id: "s1", model: "gemini/live", input: true, ax: true, screen: { width: 3024, height: 1964 }, display: 1, audio: { sampleRate: 24000 } });
  const tick = async (ms: number) => {
    now += ms;
    for (const t of timers.filter((x) => x.live && x.at <= now)) {
      t.live = false;
      t.fn();
    }
    await Promise.resolve();
  };
  /** Pressed, the status answered, the socket opened, `ready` come. */
  const started = async () => {
    desk.press();
    await Bun.sleep(0);
    ws.onopen?.({});
    ready();
  };
  return { desk, ws, sent, pushed, spoken, keys, hides, placed, from, ready, tick, started, mic: () => mic, micStops: () => micStops, sockets: () => sockets, setNow: (n: number) => (now = n) };
}

describe("a session", () => {
  test("start: status, socket, start with the language, the microphone; audio goes up only after ready", async () => {
    const r = rig({ language: "zh" });
    r.desk.press();
    expect(r.desk.phase).toBe("checking");
    await Bun.sleep(0);
    expect(r.sockets()).toBe(1);
    r.ws.onopen?.({});
    expect(r.sent).toEqual([{ type: "start", language: "zh" }]);
    r.mic()!.audio(new Uint8Array(3200));
    expect(r.sent.length).toBe(1);
    r.ready();
    expect(r.desk.phase).toBe("running");
    expect(r.placed).toEqual([{ width: 3024, height: 1964, display: 1 }]);
    r.mic()!.audio(new Uint8Array(3200));
    expect(r.sent[1]).toEqual({ binary: 3200 });
    // The model's speech goes to the speaker.
    r.ws.onmessage?.({ data: new Uint8Array(4800).buffer });
    expect(r.spoken).toEqual([4800]);
  });
  test("no language: start without one (the model detects it)", async () => {
    const r = rig({ language: "" });
    await r.started();
    expect(r.sent[0]).toEqual({ type: "start" });
  });
  test("another machine's Space: said, nothing opened", async () => {
    const r = rig({ space: { id: "c2", name: "Seoul", status: "ready", local: false } });
    r.desk.press();
    await Bun.sleep(0);
    expect(r.sockets()).toBe(0);
    expect(r.desk.running).toBe(false);
    expect(r.pushed).toEqual([{ type: "idle" }, { type: "notice", tone: "warn", text: en.liveDeskRemote.replace("{space}", "Seoul") }]);
  });
  test("Live Desk off, or an older Server: said, nothing opened", async () => {
    const off = rig({ status: async () => ({ on: false }) });
    off.desk.press();
    await Bun.sleep(0);
    expect(off.sockets()).toBe(0);
    expect(off.desk.running).toBe(false);
    expect(off.pushed.at(-1)).toMatchObject({ type: "notice", text: en.liveDeskOff.replace("{space}", "This Mac") });
    const old = rig({
      status: async () => {
        throw new SpaceError("http", "not found", 404);
      },
    });
    old.desk.press();
    await Bun.sleep(0);
    expect(old.pushed.at(-1)).toMatchObject({ type: "notice", text: en.liveDeskMissing.replace("{space}", "This Mac") });
    // On, but the Server says what is missing: its words, nothing opened.
    const lacking = rig({ status: async () => ({ ok: true, on: true, missing: ["gateway.yaml has no realtime model"] }) });
    lacking.desk.press();
    await Bun.sleep(0);
    expect(lacking.sockets()).toBe(0);
    expect(lacking.pushed.at(-1)).toMatchObject({ type: "notice", text: en.liveDeskOffReason.replace("{space}", "This Mac").replace("{reason}", "gateway.yaml has no realtime model") });
  });
  test("the hotkey interrupts (speaker flushed at once); twice within 1.5 s stops", async () => {
    const r = rig();
    await r.started();
    r.setNow(5000);
    r.desk.press();
    expect(r.sent.at(-1)).toEqual({ type: "interrupt" });
    expect(r.pushed.at(-1)).toEqual({ type: "flush" });
    r.setNow(6000);
    r.desk.press();
    expect(r.sent.at(-1)).toEqual({ type: "stop" });
    expect(r.desk.phase).toBe("stopping");
    expect(r.micStops()).toBe(1);
    // The Server's `closed` ends it.
    r.from({ type: "closed", reason: "stopped" });
    expect(r.desk.running).toBe(false);
    expect(r.ws.closed).toBe(1000);
    expect(r.pushed.filter((p) => p.type === "closed")).toEqual([{ type: "closed", reason: "stopped" }]);
  });
  test("a stop the Server does not answer ends after 2 s", async () => {
    const r = rig();
    await r.started();
    r.desk.stop();
    await r.tick(STOP_WAIT_MS);
    expect(r.desk.running).toBe(false);
    expect(r.pushed.at(-1)).toEqual({ type: "closed", reason: "" });
  });
  test("Esc is held only while acting", async () => {
    const r = rig();
    await r.started();
    r.desk.escape();
    expect(r.sent.some((m) => "type" in m && m.type === "interrupt")).toBe(false);
    r.from({ type: "state", state: "acting" });
    r.from({ type: "state", state: "acting" });
    expect(r.keys).toEqual(["esc true"]);
    r.desk.escape();
    expect(r.sent.at(-1)).toEqual({ type: "interrupt" });
    r.from({ type: "state", state: "listening" });
    expect(r.keys).toEqual(["esc true", "esc false"]);
    // And let go at the end, whatever the state was.
    r.from({ type: "state", state: "acting" });
    r.ws.onclose?.({ code: 1006 });
    expect(r.keys.at(-1)).toBe("esc false");
    expect(r.pushed.at(-1)).toMatchObject({ type: "notice", text: en.liveDeskLost });
  });
  test("a confirm: its keys while shown, the answer sent, the keys let go", async () => {
    const r = rig();
    await r.started();
    r.from({ type: "confirm", id: "c1", question: "Send the mail?" });
    expect(r.keys).toEqual(["confirm true"]);
    expect(r.pushed.at(-1)).toEqual({ type: "confirm", id: "c1", question: "Send the mail?" });
    r.desk.answer(true);
    expect(r.sent.at(-1)).toEqual({ type: "confirm", id: "c1", allow: true });
    expect(r.keys).toEqual(["confirm true", "confirm false"]);
    expect(r.pushed.at(-1)).toEqual({ type: "confirm.answered" });
    // A second answer has nothing to answer.
    r.desk.answer(false);
    expect(r.sent.filter((m) => "type" in m && m.type === "confirm").length).toBe(1);
  });
  test("a confirm answered aloud (an action follows) or given up on (30 s) lets its keys go", async () => {
    const r = rig();
    await r.started();
    r.from({ type: "confirm", id: "c1", question: "Delete it?" });
    r.from({ type: "action", id: "a1", phase: "start", kind: "click", label: "click Delete" });
    expect(r.keys).toEqual(["confirm true", "confirm false"]);
    r.from({ type: "confirm", id: "c2", question: "Pay?" });
    await r.tick(31_000);
    expect(r.keys).toEqual(["confirm true", "confirm false", "confirm true", "confirm false"]);
  });
  test("the Server's confirm.done (answered aloud) lets the keys go; another question's end does not", async () => {
    const r = rig();
    await r.started();
    r.from({ type: "confirm", id: "c2", question: "Send?" });
    r.from({ type: "confirm.done", id: "c1", allow: false, reason: "timeout" });
    expect(r.keys).toEqual(["confirm true"]);
    r.from({ type: "confirm.done", id: "c2", allow: true, reason: "answer" });
    expect(r.keys).toEqual(["confirm true", "confirm false"]);
    expect(r.pushed.at(-1)).toEqual({ type: "confirm.done", id: "c2", allow: true, reason: "answer" });
  });
  test("the microphone refused ends the session with why", async () => {
    const r = rig();
    await r.started();
    r.mic()!.fail("denied", "NotAllowedError");
    expect(r.sent.at(-1)).toEqual({ type: "stop" });
    expect(r.desk.running).toBe(false);
    expect(r.pushed.at(-1)).toMatchObject({ type: "notice", text: en.liveDeskMicDenied });
  });
  test("a socket that never opened: could not reach", async () => {
    const r = rig();
    r.desk.press();
    await Bun.sleep(0);
    r.ws.onerror?.(new Error("ECONNREFUSED"));
    expect(r.desk.running).toBe(false);
    expect(r.pushed.slice(-2)).toEqual([{ type: "idle" }, { type: "notice", tone: "warn", text: en.liveDeskConnectFailed.replace("{space}", "This Mac") }]);
  });
  test("a stop while the status is still asked drops its answer", async () => {
    let answer: (v: unknown) => void = () => {};
    const r = rig({ status: () => new Promise((res) => (answer = res)) });
    r.desk.press();
    r.desk.stop();
    expect(r.desk.running).toBe(false);
    answer({ on: true });
    await Bun.sleep(0);
    expect(r.sockets()).toBe(0);
  });
  test("the tray's toggle: start, then stop at once", async () => {
    const r = rig();
    r.desk.toggle();
    await Bun.sleep(0);
    r.ws.onopen?.({});
    r.ready();
    r.desk.toggle();
    expect(r.sent.at(-1)).toEqual({ type: "stop" });
  });
  test("a message the client does not know is skipped, the session goes on", async () => {
    const r = rig();
    await r.started();
    r.ws.onmessage?.({ data: '{"type":"from-the-future"}' });
    expect(r.desk.phase).toBe("running");
  });
});
