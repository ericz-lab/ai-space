import { expect, test } from "bun:test";
import { KIND_VIDEO, encodeFrame } from "../../space/desktop/protocol.ts";
import { DesktopPlayer, type PlayerInfo } from "./desktop-player.ts";

// Closing a player cancels its animation frame; Bun has none.
const raf = globalThis as unknown as { cancelAnimationFrame?: (id: number) => void };
raf.cancelAnimationFrame ??= () => {};
(globalThis as unknown as { requestAnimationFrame?: (fn: () => void) => number }).requestAnimationFrame ??= () => 1;

/** A socket that records what the player sends, and a canvas that is only an event target. */
function rig(opts: { metaAsCtrl?: boolean; macViewer?: boolean }) {
  const sent: Record<string, unknown>[] = [];
  const ws = { readyState: 1, binaryType: "", send: (s: string) => sent.push(JSON.parse(s)), close: () => {} } as unknown as WebSocket & { onmessage: (e: { data: string }) => void };
  const canvas = Object.assign(new EventTarget(), { getContext: () => null, focus: () => {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) }) as unknown as HTMLCanvasElement;
  const lock = { on: false };
  const player = new DesktopPlayer(ws, canvas, () => {}, opts);
  ws.onmessage({ data: JSON.stringify({ type: "ready", mode: "video", modes: ["video"], width: 100, height: 100, encoder: "x264enc", input: true, idleMs: 0 }) });
  const key = (type: "keydown" | "keyup", code: string, key: string) => canvas.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { code, key, getModifierState: () => lock.on }));
  const pointer = (type: string, x: number, y: number, buttons: number) => canvas.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { pointerId: 1, clientX: x, clientY: y, buttons }));
  return { player, sent, lock, key, pointer, pointers: () => sent.filter((m) => m.type === "pointer").map(({ x, y, buttons }) => [x, y, buttons]), keys: () => sent.filter((m) => m.type === "key").map((m) => `${m.down ? "down" : "up"} ${m.code}`) };
}

test("⌘ as Ctrl sends the Command keys as Control and lets every key go when ⌘ is released", () => {
  const r = rig({ metaAsCtrl: true });
  r.key("keydown", "MetaLeft", "Meta");
  r.key("keydown", "KeyC", "c");
  // A Mac browser sends no keyup for C released while ⌘ is down.
  r.key("keyup", "MetaLeft", "Meta");
  expect(r.keys()).toEqual(["down ControlLeft", "down KeyC", "up ControlLeft", "up KeyC"]);
});

test("Caps Lock from a Mac goes with the lock's state; from another system as the key it is", () => {
  const mac = rig({ macViewer: true });
  mac.lock.on = true;
  mac.key("keydown", "CapsLock", "CapsLock");
  mac.key("keydown", "KeyA", "A");
  mac.lock.on = false;
  mac.key("keyup", "CapsLock", "CapsLock");
  expect(mac.sent.filter((m) => m.type === "key").map((m) => [m.code, m.down, m.caps])).toEqual([["CapsLock", true, true], ["KeyA", true, undefined], ["CapsLock", false, false]]);
  const other = rig({});
  other.key("keydown", "CapsLock", "CapsLock");
  expect(other.sent.at(-1)).toEqual({ type: "key", code: "CapsLock", key: "", down: true, repeats: true });
});

test("without the mapping ⌘ stays the Meta key", () => {
  const r = rig({ metaAsCtrl: false });
  r.key("keydown", "MetaLeft", "Meta");
  r.key("keydown", "KeyA", "a");
  r.key("keyup", "KeyA", "a");
  r.key("keyup", "MetaLeft", "Meta");
  expect(r.keys()).toEqual(["down MetaLeft", "down KeyA", "up KeyA", "up MetaLeft"]);
});

test("without the mapping a key whose keyup never came is let go with ⌘ too, a held modifier is not", () => {
  const r = rig({ metaAsCtrl: false });
  r.key("keydown", "ShiftLeft", "Shift");
  r.key("keydown", "MetaLeft", "Meta");
  r.key("keydown", "KeyZ", "z");
  r.key("keyup", "MetaLeft", "Meta");
  expect(r.keys()).toEqual(["down ShiftLeft", "down MetaLeft", "down KeyZ", "up MetaLeft", "up KeyZ"]);
  r.key("keyup", "ShiftLeft", "Shift");
  expect(r.keys().at(-1)).toBe("up ShiftLeft");
});

test("a touch the system takes over lets the button go where it was, once", () => {
  const r = rig({});
  r.pointer("pointerdown", 20, 30, 1);
  r.pointer("pointermove", 40, 50, 1);
  // The event itself has no place; the move that was still waiting has the last one.
  r.pointer("pointercancel", 0, 0, 0);
  r.pointer("lostpointercapture", 0, 0, 0);
  expect(r.pointers()).toEqual([[0.2, 0.3, 1], [0.4, 0.5, 0]]);
  // After an ordinary release there is nothing left to let go of.
  r.pointer("pointerdown", 10, 10, 1);
  r.pointer("pointerup", 10, 10, 0);
  r.pointer("lostpointercapture", 0, 0, 0);
  expect(r.pointers().slice(2)).toEqual([[0.1, 0.1, 1], [0.1, 0.1, 0]]);
});

test("view only lets go of the button held", () => {
  const r = rig({});
  r.pointer("pointerdown", 20, 30, 1);
  r.player.setViewOnly(true);
  expect(r.pointers()).toEqual([[0.2, 0.3, 1], [0.2, 0.3, 0]]);
});

test("leaving on purpose says bye before the socket closes", () => {
  const r = rig({});
  r.player.close();
  expect(r.sent.at(-1)).toEqual({ type: "bye" });
});

test("a hidden page tells the host, and so does the page shown again or going away", () => {
  const g = globalThis as unknown as { document?: unknown; window?: unknown };
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const win = new EventTarget();
  g.document = doc;
  g.window = win;
  try {
    const r = rig({});
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    win.dispatchEvent(new Event("pagehide"));
    expect(r.sent.filter((m) => m.type !== "key")).toEqual([{ type: "visible", visible: false }, { type: "visible", visible: true }, { type: "bye" }]);
  } finally {
    delete g.document;
    delete g.window;
  }
});

test("a switch of source reconfigures the decoder at the next keyframe, even with the same codec", () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const configured: string[] = [];
  const decoded: string[] = [];
  class FakeDecoder {
    state = "unconfigured";
    decodeQueueSize = 0;
    constructor(_init: unknown) {}
    configure(c: { codec: string }) {
      configured.push(c.codec);
      this.state = "configured";
    }
    decode(chunk: { type: string }) {
      decoded.push(chunk.type);
    }
    close() {
      this.state = "closed";
    }
  }
  const saved = { VideoDecoder: g.VideoDecoder, EncodedVideoChunk: g.EncodedVideoChunk };
  g.VideoDecoder = FakeDecoder;
  g.EncodedVideoChunk = class {
    type: string;
    constructor(o: { type: string }) {
      this.type = o.type;
    }
  };
  try {
    const sent: Record<string, unknown>[] = [];
    const infos: PlayerInfo[] = [];
    const ws = { readyState: 1, binaryType: "", send: (s: string) => sent.push(JSON.parse(s)), close: () => {} } as unknown as WebSocket & { onmessage: (e: { data: string | ArrayBuffer }) => void };
    const canvas = Object.assign(new EventTarget(), { getContext: () => null, focus: () => {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) }) as unknown as HTMLCanvasElement;
    new DesktopPlayer(ws, canvas, (i) => infos.push(i));
    const sps = [0, 0, 0, 1, 0x67, 0x64, 0x0c, 0x33];
    const frame = (num: number, key: boolean) => encodeFrame({ kind: KIND_VIDEO, key, num, time: 0, data: new Uint8Array(key ? sps : [0, 0, 0, 1, 0x41]) }).buffer as ArrayBuffer;
    ws.onmessage({ data: JSON.stringify({ type: "ready", mode: "video", modes: ["video"], width: 1920, height: 1200, encoder: "videotoolbox", input: true, idleMs: 0, display: 1 }) });
    expect(infos.at(-1)!.source).toEqual({ display: 1 });
    ws.onmessage({ data: frame(1, true) });
    ws.onmessage({ data: frame(2, false) });
    ws.onmessage({ data: JSON.stringify({ type: "source", window: 9, width: 800, height: 600, sourceWidth: 1600, sourceHeight: 1200, reason: "resized" }) });
    expect(infos.at(-1)).toMatchObject({ source: { window: 9 }, width: 800, height: 600, sourceWidth: 1600, notice: { kind: "source", reason: "resized" } });
    // A delta still in flight from before the switch is dropped (and acknowledged); the keyframe sets the decoder up again.
    ws.onmessage({ data: frame(3, false) });
    ws.onmessage({ data: frame(4, true) });
    expect(configured).toEqual(["avc1.640C33", "avc1.640C33"]);
    expect(decoded).toEqual(["key", "delta", "key"]);
    expect(sent.filter((m) => m.type === "ack").map((m) => m.num)).toEqual([3]);
  } finally {
    g.VideoDecoder = saved.VideoDecoder;
    g.EncodedVideoChunk = saved.EncodedVideoChunk;
  }
});

test("the player asks for the sources and picks one", () => {
  const r = rig({});
  r.player.askSources();
  r.player.pickSource({ window: 4 });
  r.player.pickSource({ display: 2 });
  expect(r.sent.slice(-3)).toEqual([{ type: "sources" }, { type: "source", window: 4 }, { type: "source", display: 2 }]);
});
