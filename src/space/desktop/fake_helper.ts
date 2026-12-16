/**
 * A stand-in for linux_helper.py in tests (desktop.test.ts): the same record stream and stdin lines,
 * no screen. It announces itself, then sends a frame every 20 ms of the current mode (an H.264-looking
 * keyframe first, then deltas; or a "JPEG"), honours hold/go/mode/keyframe and the `fps` cap, takes
 * `bitrate` and `text` as the real one does (nothing to encode or type here), and writes every stdin line
 * to FAKE_HELPER_LOG so a test can see what reached it. FAKE_HELPER_FAIL makes it exit with an error;
 * FAKE_HELPER_SOURCE ("2880x1800") is the screen's own size it reports, 1280x720 by default;
 * FAKE_HELPER_WAIT_FPS makes it send no frame before its first `fps` line.
 *
 * Sources, as the macOS helper's contract has them (docs/desktop.md#sources): two displays (1, the main
 * one, at FAKE_HELPER_SOURCE; 2 at 2880x1800 pixels) and two windows (101 "Notes", 102 "Preview", which
 * closes FAKE_HELPER_CLOSE_MS after it is chosen, 300 ms by default). `--display` and `--window` choose
 * the first; `sources` answers the list (FAKE_HELPER_NO_WINDOWS: none, `windowsNeed: "screen"`); `source`
 * switches, says so with a `source` event and the new size, and the next frame is a keyframe; an unknown
 * id falls back to the main display with a reason, as a closed window does.
 *
 * The cursor (docs/desktop.md#the-cursor): with FAKE_HELPER_CURSOR its `ready` says `cursor`, and
 * `{"type":"cursor","local":true}` answers a `cursor` event (an arrow, its image the first time only), a
 * `cursorAt`, and a `cursor` event with a bad id that ai-space must drop.
 *
 * Live Desk's commands (docs/livedesk.md, src/space/livedesk/host.ts): its `ready` says `ax`, `snap`,
 * `watchInput` and `targetedInput` (FAKE_HELPER_NO_AX: no `ax`; FAKE_HELPER_NO_TARGETED: no `targetedInput`). `snap` answers a small "JPEG" at min(maxWidth, the
 * source's width) (FAKE_HELPER_SNAP_ERROR: an error instead). `ax`: `front` is Notes; `snapshot` is a
 * window with a Save button (`@s<n>:e1`) and a text field (`@s<n>:e2`), ids s1, s2… and the refs of
 * the last four kept; with `maxNodes` under 3 it is cut: Save only, and the window gets the ref
 * `@s<n>:e3` with no actions (for `root`, which answers the whole window); `act` on e1 or e2 of those
 * answers ok, any other STALE_REF; `focused` is the text field (by pid: only Notes's, pid 501, has one);
 * `front` is Notes, pid 501; `open` finds Notes (running) or launches "TextEdit" (pid 502, one window,
 * `launched` the first time), anything else NOT_FOUND; `at` is Notes's window (number 7) over the left
 * half of the screen, TextEdit's (8) over the right half once it was opened, nothing below y 0.05 (the
 * menu bar's strip); `press_at` on Notes (pid 501) presses Save where its box is (0.1, 0.1, 0.05 by
 * 0.02) and focuses the Title field in its box, anything else NOT_FOUND with what was hit (`release`
 * answers `released: 0`); `find_named` finds Notes' Save (distance 4), anything else NOT_FOUND; `click`
 * answers either road for Notes (private: window 1, borrow: restored after 30 ms), COVERED for another
 * pid; `post` is only logged. `ready.desk` lists the system-level actions (none with `--view-only`); `desk` hides "Notes" for `show_desktop` (`hidden: ["Notes"]`, then nothing to hide), and
 * for an app action answers Notes (the default) or TextEdit with `changed` (a `hide` of a hidden app, an
 * `activate` of the app in front: false), anything else NOT_FOUND. FAKE_HELPER_AX_ERROR
 * (a code) fails every `ax` with it. FAKE_HELPER_SILENT ("snap,ax") leaves those unanswered.
 * Windows as targets (docs/livedesk.md#windows-as-targets): `windows` lists Notes's two windows ("Shopping
 * list", 7, in front; "Recipes", 9, on another desktop, with two tabs when asked), anything else none;
 * `press_in` in window 9 presses what is named ("Save") or focuses the field at the point (`tree` true),
 * `scroll_in` in 9 answers UNSUPPORTED ("nothing beyond"), `type_in` in 9 types after a press_in focused
 * the field, else NOT_FOUND; any other window NOT_FOUND. `snap` with `window` 9 answers that window's
 * picture (`window` in the answer), with another window an error.
 * `watchInput` on sends `userInput` pointer, then key. FAKE_HELPER_CHANGE_MS: the picture's bytes
 * change that often (otherwise every picture is the same); FAKE_HELPER_EXIT_MS: it exits that long after
 * starting, with a line on stderr.
 */
import { appendFileSync } from "node:fs";

const log = process.env.FAKE_HELPER_LOG;
const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
let mode = arg("--mode") === "pictures" ? "pictures" : "video";
const encoder = arg("--encoder");
const size = Number(process.env.FAKE_HELPER_FRAME ?? 2000);
const [sourceWidth, sourceHeight] = (process.env.FAKE_HELPER_SOURCE ?? "1280x720").split("x").map(Number);

const out = (kind: number, payload: Uint8Array) => {
  const head = new Uint8Array(5);
  new DataView(head.buffer).setUint8(0, kind);
  new DataView(head.buffer).setUint32(1, payload.length);
  process.stdout.write(head);
  process.stdout.write(payload);
};
const event = (o: unknown) => out(2, new TextEncoder().encode(JSON.stringify(o)));

if (process.env.FAKE_HELPER_FAIL) {
  event({ type: "error", error: process.env.FAKE_HELPER_FAIL });
  process.exit(2);
}

type Target = { display: number } | { window: number };
const DISPLAYS = [
  { id: 1, name: "Built-in Display", width: sourceWidth!, height: sourceHeight!, pixelWidth: sourceWidth!, pixelHeight: sourceHeight!, main: true },
  { id: 2, name: "Studio Display", width: 1440, height: 900, pixelWidth: 2880, pixelHeight: 1800, main: false },
];
const WINDOWS = [
  { id: 101, app: "Notes", title: "Shopping list", width: 800, height: 600, onScreen: true },
  { id: 102, app: "Preview", title: "Closes soon", width: 640, height: 480, onScreen: true },
];
const maxWidth = Number(arg("--max-width") ?? 1920);
/** The source's pixels, or undefined for an id that does not exist. */
const sizeOf = (t: Target): [number, number] | undefined => {
  if ("display" in t) {
    const d = DISPLAYS.find((x) => x.id === t.display);
    return d ? [d.pixelWidth, d.pixelHeight] : undefined;
  }
  const w = WINDOWS.find((x) => x.id === t.window);
  return w ? [w.width, w.height] : undefined;
};
const picture = ([w, h]: [number, number]): [number, number] => (w <= maxWidth ? [w, h] : [maxWidth, Math.round((h * maxWidth) / w)]);
let closer: ReturnType<typeof setTimeout> | undefined;
/** Capture `want`, or the main display with a reason when it does not exist; the size it has now. */
const choose = (want: Target): { target: Target; size: [number, number]; reason?: string } => {
  clearTimeout(closer);
  const size = sizeOf(want);
  if (!size) return { target: { display: 1 }, size: sizeOf({ display: 1 })!, reason: "display" in want ? `no display ${want.display}` : `no window ${want.window}` };
  if ("window" in want && want.window === 102) closer = setTimeout(() => switchTo({ display: 1 }, "window closed"), Number(process.env.FAKE_HELPER_CLOSE_MS ?? 300));
  return { target: want, size };
};
const switchTo = (want: Target, why?: string) => {
  const c = choose(want);
  const [width, height] = picture(c.size);
  key = true;
  const reason = why ?? c.reason;
  event({ type: "source", ...c.target, width, height, sourceWidth: c.size[0], sourceHeight: c.size[1], ...(reason ? { reason } : {}) });
};

/** The system-level actions the macOS helper offers (src/space/livedesk/types.ts `DESK_ACTIONS`). */
const DESK = ["show_desktop", "activate", "hide", "unhide", "minimize", "unminimize", "fullscreen", "exit_fullscreen", "place", "close_window", "quit"];
const firstArg = arg("--window") !== undefined ? { window: Number(arg("--window")) } : arg("--display") !== undefined ? { display: Number(arg("--display")) } : { display: 1 };
const first = choose(firstArg);
const [firstW, firstH] = picture(first.size);
if (log) appendFileSync(log, JSON.stringify({ type: "args", args }) + "\n");
event({ type: "ready", mode, width: firstW, height: firstH, encoder: encoder ?? null, modes: encoder ? ["video", "pictures"] : ["pictures"], input: !args.includes("--view-only"), source: "fake", sourceWidth: first.size[0], sourceHeight: first.size[1], ...first.target, ...(first.reason ? { sourceReason: first.reason } : {}), ...(process.env.FAKE_HELPER_CURSOR ? { cursor: true } : {}), ax: !process.env.FAKE_HELPER_NO_AX, snap: true, watchInput: true, targetedInput: !process.env.FAKE_HELPER_NO_TARGETED && !args.includes("--view-only"), desk: args.includes("--view-only") ? [] : DESK, args });
if (process.env.FAKE_HELPER_EXIT_MS) {
  setTimeout(() => {
    process.stderr.write("the display went away\n");
    process.exit(3);
  }, Number(process.env.FAKE_HELPER_EXIT_MS));
}
const started = Date.now();
const changeMs = Number(process.env.FAKE_HELPER_CHANGE_MS ?? 0);
const silent = (process.env.FAKE_HELPER_SILENT ?? "").split(",");
/** The ref maps of the last four snapshots, as the real helpers keep them. */
const snapshots: string[] = [];
let snapshotSeq = 0;
/** The fake desk: which app is in front, which are hidden. */
const desk = { front: "Notes", hidden: new Set<string>() };
/** "TextEdit" was opened (`open`): it has a window from then on. */
let textEditOpen = false;
/** A `press_in` focused the field of window 9 (`type_in` types there then). */
let fieldFocused = false;
/** A node's box as fractions of the display (a call, so prices/one-place.test.ts does not take it for a price row). */
const box = (x: number, y: number, w: number, h: number): number[] => [x, y, w, h];
const axAnswer = (m: Record<string, unknown>): Record<string, unknown> => {
  const id = m.id;
  const code = process.env.FAKE_HELPER_AX_ERROR;
  if (code) return { type: "ax", id, ok: false, code, message: `fake ${code}` };
  if (m.op === "front") return { type: "ax", id, ok: true, front: { app: "Notes", bundle: "com.apple.Notes", window: "Shopping list", pid: 501 } };
  if (m.op === "focused") return { type: "ax", id, ok: true, focused: m.pid === undefined || m.pid === 501 ? { role: "textField", secure: false, name: "Title" } : null };
  if (m.op === "open") {
    const app = String(m.app ?? "").toLowerCase();
    if (app === "notes" || app === "com.apple.notes") return { type: "ax", id, ok: true, front: { app: "Notes", bundle: "com.apple.Notes", window: "Shopping list" }, pid: 501, launched: false, windows: 1 };
    if (app === "textedit" || app === "com.apple.textedit") {
      const launched = !textEditOpen;
      textEditOpen = true;
      return { type: "ax", id, ok: true, front: { app: "TextEdit", bundle: "com.apple.TextEdit", window: "Untitled" }, pid: 502, launched, windows: 1 };
    }
    return { type: "ax", id, ok: false, code: "NOT_FOUND", message: `no app named ${String(m.app)}` };
  }
  if (m.op === "at") {
    const x = Number(m.x);
    const y = Number(m.y);
    if (!(y >= 0.05)) return { type: "ax", id, ok: true, at: null };
    if (x >= 0.5 && textEditOpen) return { type: "ax", id, ok: true, at: { window: 8, pid: 502, app: "TextEdit", title: "Untitled" } };
    return { type: "ax", id, ok: true, at: x < 0.5 ? { window: 7, pid: 501, app: "Notes", title: "Shopping list" } : null };
  }
  if (m.op === "press_at") {
    const [x, y] = [Number(m.x), Number(m.y)];
    const inside = (b: number[]) => x >= b[0]! && x <= b[0]! + b[2]! && y >= b[1]! && y <= b[1]! + b[3]!;
    if (m.pid === 501 && inside(box(0.1, 0.1, 0.05, 0.02))) return { type: "ax", id, ok: true, pressed: { role: "button", name: "Save", action: "press", box: box(0.1, 0.1, 0.05, 0.02) } };
    if (m.pid === 501 && inside(box(0.2, 0.2, 0.3, 0.03))) return { type: "ax", id, ok: true, pressed: { role: "textfield", name: "Title", action: "focus", hit: "statictext" } };
    return { type: "ax", id, ok: false, code: "NOT_FOUND", message: "nothing there can be pressed by accessibility: the point is on group" };
  }
  if (m.op === "find_named") {
    if (m.pid === 501 && String(m.name).toLowerCase() === "save") return { type: "ax", id, ok: true, found: { role: "button", name: "Save", box: box(0.1, 0.1, 0.05, 0.02), distance: 4 } };
    return { type: "ax", id, ok: false, code: "NOT_FOUND", message: `no element named "${String(m.name)}" near there; the point is on group` };
  }
  if (m.op === "click") {
    if (m.road !== "private" && m.road !== "borrow") return { type: "ax", id, ok: false, code: "UNSUPPORTED", message: `unknown road ${String(m.road)}` };
    if (m.pid !== 501) return { type: "ax", id, ok: false, code: "COVERED", message: "the app has no window at that point" };
    // As the real helper: the borrowed pointer carries no keys and no hover.
    const kind = (m.input as { kind?: unknown } | undefined)?.kind;
    if (m.road === "borrow" && (kind === "keys" || kind === "move")) return { type: "ax", id, ok: false, code: "UNSUPPORTED", message: `the borrowed pointer carries no ${kind === "keys" ? "keys" : "hover"}` };
    return { type: "ax", id, ok: true, clicked: m.road === "private" ? { rung: "private", window: 1, focus: true } : { rung: "borrow", restored: true, ms: 30 } };
  }
  if (m.op === "release") return { type: "ax", id, ok: true, released: 0 };
  if (m.op === "windows") {
    if (m.pid !== 501) return { type: "ax", id, ok: true, windows: [] };
    return {
      type: "ax",
      id,
      ok: true,
      windows: [
        { id: 7, title: "Shopping list", frame: box(0, 0.05, 0.5, 0.95), onScreen: true, shown: 1, ax: true, main: true },
        { id: 9, title: "Recipes", frame: box(0.2, 0.1, 0.6, 0.8), onScreen: false, shown: 0, ax: true, ...(m.tabs ? { tabs: [{ name: "Soup", selected: true }, { name: "Bread", selected: false }] } : {}) },
        { id: "bad", frame: box(0, 0, 1, 1) },
      ],
    };
  }
  if (m.op === "press_in" || m.op === "scroll_in" || m.op === "type_in") {
    if (m.pid !== 501 || m.window !== 9) return { type: "ax", id, ok: false, code: "NOT_FOUND", message: `no window ${String(m.window)} of that app` };
    if (m.op === "scroll_in") return { type: "ax", id, ok: false, code: "UNSUPPORTED", message: "that region cannot be scrolled by accessibility: nothing beyond its visible part" };
    if (m.op === "type_in") {
      if (!fieldFocused) return { type: "ax", id, ok: false, code: "NOT_FOUND", message: "no field is focused in that window" };
      return { type: "ax", id, ok: true, typed: { how: "value", role: "textfield", readBack: { length: String(m.text).length, equals: true } } };
    }
    if (String(m.name ?? "").toLowerCase() === "save") return { type: "ax", id, ok: true, pressed: { role: "button", name: "Save", action: "press", web: true, tree: true, ...(m.count === 2 ? { count: 2 } : {}) } };
    if (m.name === undefined) {
      fieldFocused = true;
      return { type: "ax", id, ok: true, pressed: { role: "textfield", name: "Title", action: "focus", box: box(0.1, 0.2, 0.5, 0.05), tree: false } };
    }
    return { type: "ax", id, ok: false, code: "NOT_FOUND", message: `no element named "${String(m.name)}" near there in that window` };
  }
  if (m.op === "desk") {
    const action = String(m.action ?? "");
    if (!DESK.includes(action)) return { type: "ax", id, ok: false, code: "UNSUPPORTED", message: `unknown desk action ${action}` };
    if (action === "show_desktop") {
      const hidden = ["Notes"].filter((a) => !desk.hidden.has(a));
      for (const a of hidden) desk.hidden.add(a);
      return { type: "ax", id, ok: true, changed: hidden.length > 0, hidden };
    }
    const want = String(m.app ?? desk.front).toLowerCase();
    const app = want === "notes" || want === "com.apple.notes" ? { app: "Notes", bundle: "com.apple.Notes", pid: 501 } : want === "textedit" || want === "com.apple.textedit" ? { app: "TextEdit", bundle: "com.apple.TextEdit", pid: 502 } : undefined;
    if (!app) return { type: "ax", id, ok: false, code: "NOT_FOUND", message: `no running app named ${String(m.app)}` };
    let changed = true;
    if (action === "hide") changed = !desk.hidden.has(app.app) && Boolean(desk.hidden.add(app.app));
    else if (action === "unhide") changed = desk.hidden.delete(app.app);
    else if (action === "activate") {
      const wasHidden = desk.hidden.delete(app.app);
      changed = desk.front !== app.app || wasHidden;
      desk.front = app.app;
    }
    return { type: "ax", id, ok: true, front: { app: app.app, bundle: app.bundle }, pid: app.pid, changed };
  }
  if (m.op === "snapshot") {
    const root = typeof m.root === "string" ? /^@(s\d+):e[123]$/.exec(m.root) : null;
    if (typeof m.root === "string" && (!root || !snapshots.includes(root[1]!))) return { type: "ax", id, ok: false, code: "STALE_REF", message: `no ref ${m.root}` };
    const sid = `s${++snapshotSeq}`;
    snapshots.push(sid);
    if (snapshots.length > 4) snapshots.shift();
    const cut = !root && typeof m.maxNodes === "number" && m.maxNodes < 3;
    const save = { role: "button", name: "Save", ref: `@${sid}:e1`, actions: ["press"], box: box(0.1, 0.1, 0.05, 0.02), enabled: true };
    const title = { role: "textField", name: "Title", value: "milk", ref: `@${sid}:e2`, actions: ["focus", "setValue"], box: box(0.2, 0.2, 0.3, 0.03), focused: true };
    const tree = cut ? { role: "window", name: "Shopping list", ref: `@${sid}:e3`, children: [save] } : { role: "window", name: "Shopping list", children: [save, title] };
    return { type: "ax", id, ok: true, snapshot: { id: sid, app: typeof m.app === "string" ? m.app : "Notes", window: "Shopping list", complete: !cut, refCount: 2, tree } };
  }
  if (m.op === "act") {
    const ref = typeof m.ref === "string" ? m.ref : "";
    const live = /^@(s\d+):e[12]$/.exec(ref);
    if (!live || !snapshots.includes(live[1]!)) return { type: "ax", id, ok: false, code: "STALE_REF", message: `no ref ${ref}` };
    // A helper that reads the value back after setValue (Live Desk's claim check): its length and whether it took.
    if (m.action === "setValue" && typeof m.value === "string") return { type: "ax", id, ok: true, readBack: { length: m.value.length, equals: true } };
    return { type: "ax", id, ok: true };
  }
  return { type: "ax", id, ok: false, code: "UNSUPPORTED", message: `no op ${String(m.op)}` };
};
/** A 1×1 transparent PNG stands in for the arrow's image. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==";
let cursorSent = false;

let held = false;
let key = true;
/** FAKE_HELPER_WAIT_FPS: no frame until the first `fps` line. */
let waiting = Boolean(process.env.FAKE_HELPER_WAIT_FPS);
/** The `fps` cap: at most one frame per 1000/fps ms (0 = the fake's own pace). */
let gapMs = 0;
let last = 0;
setInterval(() => {
  if (held || waiting) return;
  const now = Date.now();
  if (gapMs && now - last < gapMs * 0.9) return;
  last = now;
  const branch = mode === "video" ? 1 : 2;
  const isKey = branch === 2 || key;
  key = false;
  const body = new Uint8Array(10 + size);
  // FAKE_HELPER_CHANGE_MS: which picture this is, so the bytes differ only when the "screen" changed.
  if (branch === 2 && changeMs > 0) body.fill(Math.floor((now - started) / changeMs) % 256, 10);
  const v = new DataView(body.buffer);
  v.setUint8(0, branch);
  v.setUint8(1, isKey ? 1 : 0);
  v.setFloat64(2, Date.now());
  // SPS of constrained baseline level 3.1 at the start of a keyframe: 00 00 00 01 67 42 E0 1F.
  if (branch === 1 && isKey) body.set([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f], 10);
  out(1, body);
}, 20);

let pending = "";
process.stdin.on("data", (d) => {
  pending += d.toString();
  let i: number;
  while ((i = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, i);
    pending = pending.slice(i + 1);
    if (log) appendFileSync(log, line + "\n");
    const m = JSON.parse(line) as { type: string; mode?: string; fps?: number; display?: unknown; window?: unknown };
    // `bitrate` and `text` need nothing here: the log above is what a test asserts on.
    if (m.type === "hold") held = true;
    else if (m.type === "go") held = false;
    else if (m.type === "keyframe") key = true;
    else if (m.type === "fps" && typeof m.fps === "number" && m.fps > 0) {
      gapMs = 1000 / m.fps;
      waiting = false;
    }
    else if (m.type === "mode" && m.mode) {
      mode = m.mode;
      key = true;
      event({ type: "mode", mode });
    } else if (m.type === "sources") {
      const none = Boolean(process.env.FAKE_HELPER_NO_WINDOWS);
      event({ type: "sources", displays: DISPLAYS, windows: none ? [] : WINDOWS, ...(none ? { windowsNeed: "screen" } : {}) });
    } else if (m.type === "source" && (typeof m.display === "number" || typeof m.window === "number")) {
      switchTo(typeof m.window === "number" ? { window: m.window } : { display: m.display as number });
    } else if (m.type === "cursor" && (m as { local?: unknown }).local === true) {
      event({ type: "cursor", id: "a1b2", width: 14, height: 22, hotX: 1, hotY: 1, ...(cursorSent ? {} : { image: PNG, imageWidth: 28, imageHeight: 44 }) });
      cursorSent = true;
      event({ type: "cursorAt", x: 0.25, y: 0.5 });
      event({ type: "cursor", id: "not hex!", width: 14, height: 22, hotX: 1, hotY: 1 });
    } else if (m.type === "snap" && !silent.includes("snap")) {
      const want = Number((m as { maxWidth?: unknown }).maxWidth) || 1920;
      const w = Math.min(want, sourceWidth!);
      const h = Math.round((sourceHeight! * w) / sourceWidth!);
      const id = (m as { id?: unknown }).id;
      const win = (m as { window?: unknown }).window;
      if (process.env.FAKE_HELPER_SNAP_ERROR) event({ type: "snap", id, error: process.env.FAKE_HELPER_SNAP_ERROR });
      else if (win !== undefined && win !== 9) event({ type: "snap", id, error: `no window ${String(win)} to capture` });
      else if (win === 9) event({ type: "snap", id, width: Math.round(w * 0.6), height: Math.round(h * 0.8), window: 9, jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 0xff, 0xd9]).toString("base64") });
      else event({ type: "snap", id, width: w, height: h, jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe0, w & 255, h & 255, 0xff, 0xd9]).toString("base64") });
    } else if (m.type === "ax" && !silent.includes("ax")) {
      event(axAnswer(m as Record<string, unknown>));
    } else if (m.type === "watchInput" && (m as { on?: unknown }).on === true) {
      setTimeout(() => {
        event({ type: "userInput", kind: "pointer" });
        event({ type: "userInput", kind: "key" });
      }, 30);
    } else if (m.type === "quit") process.exit(0);
  }
});
process.stdin.on("end", () => process.exit(0));
