import { expect, test } from "bun:test";
import { DesktopPlayer } from "./desktop-player.ts";

// Closing a player cancels its animation frame; Bun has none.
const raf = globalThis as unknown as { cancelAnimationFrame?: (id: number) => void };
raf.cancelAnimationFrame ??= () => {};

/** A socket that records what the player sends, and a canvas that is only an event target. */
function rig(opts: { metaAsCtrl?: boolean }) {
  const sent: Record<string, unknown>[] = [];
  const ws = { readyState: 1, binaryType: "", send: (s: string) => sent.push(JSON.parse(s)), close: () => {} } as unknown as WebSocket & { onmessage: (e: { data: string }) => void };
  const canvas = Object.assign(new EventTarget(), { getContext: () => null, focus: () => {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) }) as unknown as HTMLCanvasElement;
  const player = new DesktopPlayer(ws, canvas, () => {}, opts);
  ws.onmessage({ data: JSON.stringify({ type: "ready", mode: "video", modes: ["video"], width: 100, height: 100, encoder: "x264enc", input: true, idleMs: 0 }) });
  const key = (type: "keydown" | "keyup", code: string, key: string) => canvas.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { code, key }));
  return { player, sent, key, keys: () => sent.filter((m) => m.type === "key").map((m) => `${m.down ? "down" : "up"} ${m.code}`) };
}

test("⌘ as Ctrl sends the Command keys as Control and lets every key go when ⌘ is released", () => {
  const r = rig({ metaAsCtrl: true });
  r.key("keydown", "MetaLeft", "Meta");
  r.key("keydown", "KeyC", "c");
  // A Mac browser sends no keyup for C released while ⌘ is down.
  r.key("keyup", "MetaLeft", "Meta");
  expect(r.keys()).toEqual(["down ControlLeft", "down KeyC", "up ControlLeft", "up KeyC"]);
});

test("without the mapping ⌘ stays the Meta key", () => {
  const r = rig({ metaAsCtrl: false });
  r.key("keydown", "MetaLeft", "Meta");
  r.key("keydown", "KeyA", "a");
  r.key("keyup", "KeyA", "a");
  r.key("keyup", "MetaLeft", "Meta");
  expect(r.keys()).toEqual(["down MetaLeft", "down KeyA", "up KeyA", "up MetaLeft"]);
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
