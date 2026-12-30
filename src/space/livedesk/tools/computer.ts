/**
 * `computer(commands)` (docs/livedesk.md#tools): pointer and keyboard on this screen, as lines of a
 * small language on a 0 to 1000 grid of the captured display.
 *
 * One call carries a batch of lines so the model plans a few steps at once and the session core sends
 * one sharp screenshot after it. The whole batch is parsed before anything runs: a typo on line 4 must
 * not leave lines 1 to 3 done. Lines run with short, human-like timing (the pointer glides in a few
 * steps) so the person can follow what happens and speak over it; `ctx.signal` is checked between
 * every step, and whatever is held down is released on the way out, also when cancelled.
 *
 * Keys go out as DOM `KeyboardEvent.code` / `key` pairs, the same values the desktop viewer sends and
 * the helpers map (`keycodes` in src/space/desktop/macos_helper.swift, linux_helper.py).
 *
 * Two pointers (docs/livedesk.md#two-pointers): by default every line goes to one app by its pid (the
 * `app` argument, else the app `open_app` opened, else the app in front), so the person's pointer stays
 * where it is and their keyboard focus with the app they use; the overlay draws the assistant's own
 * pointer. A pointer line must land on that app's own window as the screen shows it, or nothing is sent.
 * The real pointer and keyboard (foreground) only when the person allowed it (SPACE_LIVEDESK_FOREGROUND)
 * and the model asks for it, or the machine has no background input at all.
 *
 * In the background every pointer line (click, double, right, drag, path, scroll) goes down the delivery ladder
 * (docs/livedesk.md#the-click-ladder), one rung per line, and the result says which rung (`rung`, and each
 * line's in `clicks` with how long it took):
 *   1. `accessibility` (`DeskHost.axPressAt`), plain clicks only: a native control at the point, or its
 *      nearest ancestor that can be pressed, is pressed (a text field focused), and no event is sent at
 *      all. Inside a web area the element is only located, and the click goes to its centre by rung 3.
 *   2. `event`: the input posted to the app's pid, where nothing can be pressed (a canvas, a custom view);
 *      a native app's double, right, scroll, keys and text start here.
 *   3. `private` (`DeskHost.inputBy`): SkyLight's private post to the pid with focus-without-raise (and a
 *      decoy click before a click, a drag or a path), which Chromium's renderer takes; a Chromium or Electron
 *      app's pointer lines start here (measured 2026-12-16: events by pid reach none of them), and so do a
 *      native app's drag and path (measured 2026-12-17: they arrive whole, its window also on another desktop).
 *   4. `borrow`: the person's real pointer for one line while they are not using it, put back after; no
 *      keys and no hover.
 * Keys and text go by pid (`event`) everywhere, Chromium too (measured: its page takes them); `from:
 * "private"` sends them by the private rung instead. A hover (`move`) reaches no Chromium page in the
 * background by any rung (measured), so it is not sent there and the result says so.
 * A rung that cannot run here (off, not on this macOS) passes to the next. One that gives no sign of
 * delivery (the private route, events by pid) is judged by the window's own picture, and the tool climbs
 * itself when it did not change at all (`CLIMB`, rules C and D): a stroke or a scroll through each later
 * road, a click once, to the real pointer on the window in front. `from` is still taken (it is no longer
 * offered to the model). A click line may carry the name of what it clicks
 * (`click 470 175 "Show 70 posts"`): the element of that name at or near the point is clicked at its
 * centre; when none is near, the point as given, and the result says so (a name is a hint, never a gate).
 * System shortcuts (`SYSTEM_CHORDS`: Spotlight, the app switcher, Mission Control, Show Desktop…) are
 * the system's, not an app's: sent to one app by pid they do nothing and the result would say ok. So in
 * the background a batch with one is refused before anything is sent, naming the `desk` action that does
 * it when there is one (docs/livedesk.md#two-pointers). Media, volume and brightness keys have no name
 * here at all (`SYSTEM_KEYS`): the parser says they are not supported.
 */
import { type AppWindow, AxError, Cancelled, type ActionKind, type AxFound, type AxPressed, type ClickRung, type DeskHost, type DeskInput, type DeskOp, type FrontDone, type InputMode, type InputTarget, type RoadInput, type TextTyped, type Tool, type ToolContext, type TypeHow } from "../types.ts";
import { argResult, optStr, sleep } from "./args.ts";
import { checkFocus, checkFocusIn, checkFront, GATE_ROLES, isDenied, NO_GUESS, offLimits, publishVerb } from "./guard.ts";
import { compare, decodeGray, EVIDENCE_WINDOW_WIDTH, type Gray } from "../evidence.ts";
import { BriefFront, FRONT_MAX, frontWords } from "./front.ts";
import { type DeskTarget, findWindow, setTarget, targetOf, windowFacts } from "./open.ts";

export type KeySpec = { code: string; key: string };
export type Chord = { mods: KeySpec[]; key: KeySpec; text: string };
type Point = { x: number; y: number };

export type Command =
  | { op: "click" | "double" | "right"; at: Point; /** What it clicks, as the screen names it. */ name?: string }
  | { op: "move"; at: Point }
  | { op: "drag"; from: Point; to: Point }
  /** One stroke: the button down at the first point, moved through every point in order, up at the last. */
  | { op: "path"; points: Point[] }
  | { op: "scroll"; at: Point; dx: number; dy: number }
  | { op: "type"; text: string; /** `clear` and `replace "text"`: the field emptied first (docs/livedesk.md#typing-text). */ clear?: true }
  | { op: "key"; chords: Chord[] }
  | { op: "wait"; ms: number };

export type Line = Command & { line: number };

export type Parsed = { ok: true; lines: Line[] } | { ok: false; error: string; line: number };

const MAX_LINES = 50;
const MAX_TEXT = 2000;
const MAX_WAIT = 5000;
const MAX_SCROLL = 5000;
const MAX_NAME = 200;
/** A path's points: at least two, at most this many (a circle is 16 to 40). */
export const MAX_PATH_POINTS = 200;

/**
 * How a path is sent (docs/livedesk.md#the-click-ladder): its points joined by moves at most `stepPx` display
 * pixels apart, one every `stepMs` (the timing's `pathMs`), and at least `segMs` from one point given to the
 * next, so an app that samples the pointer once a frame (a canvas drawn on requestAnimationFrame, egui) sees
 * each of them; a stroke that would take longer than `maxMs` gets fewer moves instead of more time. A
 Chromium page's stroke by the private rung takes at most `chromiumMs` (`chromiumStepMs`): Chrome ends such a drag
 * about 355 ms after its press, wherever it is (measured 2026-12-17 on egui's whiteboard, in front and behind: a
 * stroke of 200 ms arrived whole, 400 ms to 90 %, 800 ms to 44 %, 1500 ms to 24 %); the borrowed pointer has no such limit.
 */
export const PATH = { stepPx: 12, segMs: 17, maxMs: 2500, maxEvents: 1000, chromiumMs: 200, chromiumStepMs: 8 };

/**
 * The pace of a Chromium page's stroke by the private rung: fewer, wider-spaced moves within `chromiumMs`.
 * In the AI Space client (Electron) on 2026-12-17 a stroke of 75 moves at 4 ms took about 450 ms to post
 * (a private post to Electron costs more than the 4 ms between moves) and every stroke was cut at 43 points,
 * a quarter short; a page samples the pointer once a frame anyway. 0 stays 0 (the tests' timing).
 */
export function chromiumStepMs(l: Command, pathMs: number): number {
  if (pathMs <= 0 || l.op !== "path") return pathMs;
  return Math.max(2, Math.min(PATH.chromiumStepMs, Math.floor(PATH.chromiumMs / Math.max(1, l.points.length - 1))));
}

/**
 * The moves of one path, as fractions of the display: every point given, in order, with moves between them
 * (`PATH`); never fewer than the points given.
 */
export function pathTrack(points: readonly Point[], size: { w: number; h: number }, stepMs: number, maxMs = PATH.maxMs): Point[] {
  const w = size.w > 0 ? size.w : 1000;
  const h = size.h > 0 ? size.h : 1000;
  const minK = stepMs > 0 ? Math.ceil(PATH.segMs / stepMs) : 1;
  const ks: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as Point;
    const b = points[i] as Point;
    ks.push(Math.max(minK, Math.ceil(Math.hypot((b.x - a.x) * w, (b.y - a.y) * h) / PATH.stepPx)));
  }
  const budget = Math.min(PATH.maxEvents, stepMs > 0 ? Math.floor(maxMs / stepMs) : PATH.maxEvents);
  const sum = ks.reduce((m, v) => m + v, 0);
  const scale = sum > budget ? budget / sum : 1;
  const out: Point[] = [points[0] as Point];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as Point;
    const b = points[i] as Point;
    const n = Math.max(1, Math.floor((ks[i - 1] as number) * scale));
    for (let k = 1; k <= n; k++) out.push(k === n ? b : { x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
  }
  return out;
}

/** The points a pointer line lands on: a drag's two, every point of a path, a click's one; none for keys. */
export function linePoints(l: Command): Point[] {
  return l.op === "drag" ? [l.from, l.to] : l.op === "path" ? l.points : "at" in l ? [l.at] : [];
}

/** A line with its points replaced, in the order `linePoints` gives them. */
function withPoints<L extends Command>(l: L, ps: Point[]): L {
  if (l.op === "drag") return { ...l, from: ps[0] as Point, to: ps[1] as Point };
  if (l.op === "path") return { ...l, points: ps };
  if ("at" in l) return { ...l, at: ps[0] as Point };
  return l;
}

const MODS: Record<string, KeySpec> = {
  cmd: { code: "MetaLeft", key: "Meta" },
  command: { code: "MetaLeft", key: "Meta" },
  meta: { code: "MetaLeft", key: "Meta" },
  super: { code: "MetaLeft", key: "Meta" },
  win: { code: "MetaLeft", key: "Meta" },
  ctrl: { code: "ControlLeft", key: "Control" },
  control: { code: "ControlLeft", key: "Control" },
  alt: { code: "AltLeft", key: "Alt" },
  option: { code: "AltLeft", key: "Alt" },
  opt: { code: "AltLeft", key: "Alt" },
  shift: { code: "ShiftLeft", key: "Shift" },
};
const SHIFT = MODS.shift as KeySpec;

const NAMED: Record<string, KeySpec> = {
  enter: { code: "Enter", key: "Enter" },
  return: { code: "Enter", key: "Enter" },
  tab: { code: "Tab", key: "Tab" },
  esc: { code: "Escape", key: "Escape" },
  escape: { code: "Escape", key: "Escape" },
  space: { code: "Space", key: " " },
  backspace: { code: "Backspace", key: "Backspace" },
  delete: { code: "Delete", key: "Delete" },
  up: { code: "ArrowUp", key: "ArrowUp" },
  down: { code: "ArrowDown", key: "ArrowDown" },
  left: { code: "ArrowLeft", key: "ArrowLeft" },
  right: { code: "ArrowRight", key: "ArrowRight" },
  arrowup: { code: "ArrowUp", key: "ArrowUp" },
  arrowdown: { code: "ArrowDown", key: "ArrowDown" },
  arrowleft: { code: "ArrowLeft", key: "ArrowLeft" },
  arrowright: { code: "ArrowRight", key: "ArrowRight" },
  home: { code: "Home", key: "Home" },
  end: { code: "End", key: "End" },
  pageup: { code: "PageUp", key: "PageUp" },
  pagedown: { code: "PageDown", key: "PageDown" },
  pgup: { code: "PageUp", key: "PageUp" },
  pgdn: { code: "PageDown", key: "PageDown" },
  pgdown: { code: "PageDown", key: "PageDown" },
  del: { code: "Delete", key: "Delete" },
  forwarddelete: { code: "Delete", key: "Delete" },
  bksp: { code: "Backspace", key: "Backspace" },
  ret: { code: "Enter", key: "Enter" },
  spacebar: { code: "Space", key: " " },
  plus: { code: "Equal", key: "+" },
};

/** A key's name as looked up: case, `_`, `-` and spaces aside (`page_down`, `Page-Down`, `ArrowUp` all match). */
const keyKey = (name: string) => name.toLowerCase().replace(/[_\s-]+/g, "");
/** The named keys, for the error of an unknown one. */
const KEY_LIST = "enter (return), tab, esc (escape), space, backspace, delete (del), up, down, left, right (or arrowup…), home, end, pageup (page_up, pgup), pagedown (page_down, pgdn), f1-f12, or one character";
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = { code: `F${i}`, key: `F${i}` };

/** US layout: a character's physical key, and whether it needs shift. */
const PUNCT: Record<string, [string, boolean]> = {
  "-": ["Minus", false],
  "=": ["Equal", false],
  "[": ["BracketLeft", false],
  "]": ["BracketRight", false],
  "\\": ["Backslash", false],
  ";": ["Semicolon", false],
  "'": ["Quote", false],
  ",": ["Comma", false],
  ".": ["Period", false],
  "/": ["Slash", false],
  "`": ["Backquote", false],
  "!": ["Digit1", true],
  "@": ["Digit2", true],
  "#": ["Digit3", true],
  $: ["Digit4", true],
  "%": ["Digit5", true],
  "^": ["Digit6", true],
  "&": ["Digit7", true],
  "*": ["Digit8", true],
  "(": ["Digit9", true],
  ")": ["Digit0", true],
  _: ["Minus", true],
  "+": ["Equal", true],
  "{": ["BracketLeft", true],
  "}": ["BracketRight", true],
  "|": ["Backslash", true],
  ":": ["Semicolon", true],
  '"': ["Quote", true],
  "<": ["Comma", true],
  ">": ["Period", true],
  "?": ["Slash", true],
  "~": ["Backquote", true],
};

/** Keys of the system, not of an app: no tool here presses them (docs/livedesk.md#two-pointers). */
const SYSTEM_KEYS = new Set(["volumeup", "volumedown", "mute", "brightnessup", "brightnessdown", "play", "pause", "playpause", "next", "previous", "missioncontrol", "launchpad", "spotlight", "dictation", "eject", "power", "fn", "globe"]);

/**
 * Chords the system acts on before any app sees them (macOS defaults). Posted to one app's pid they reach
 * only that app, which ignores them: refused in the background, with the `desk` action that does it.
 * App-level chords (cmd+h, cmd+m, cmd+w, ctrl+cmd+f) are the app's own menu items and are not here.
 * `cmd+q` is the app's, but it quits the whole app without asking the person: `desk quit` asks first.
 */
export const SYSTEM_CHORDS: { mods: string[]; code: string; what: string; desk?: DeskOp }[] = [
  { mods: ["Meta"], code: "Space", what: "Spotlight" },
  { mods: ["Meta", "Alt"], code: "Space", what: "a Finder search window" },
  { mods: ["Control"], code: "Space", what: "switching the input source" },
  { mods: ["Control", "Alt"], code: "Space", what: "switching the input source" },
  { mods: ["Meta"], code: "Tab", what: "the app switcher", desk: "activate" },
  { mods: ["Meta", "Shift"], code: "Tab", what: "the app switcher", desk: "activate" },
  { mods: ["Control"], code: "ArrowUp", what: "Mission Control" },
  { mods: ["Control"], code: "ArrowDown", what: "App Exposé" },
  { mods: ["Control"], code: "ArrowLeft", what: "switching Spaces" },
  { mods: ["Control"], code: "ArrowRight", what: "switching Spaces" },
  { mods: [], code: "F3", what: "Mission Control" },
  { mods: ["Meta"], code: "F3", what: "Show Desktop", desk: "show_desktop" },
  { mods: [], code: "F11", what: "Show Desktop", desk: "show_desktop" },
  { mods: ["Control"], code: "F2", what: "moving the focus to the menu bar" },
  { mods: ["Control"], code: "F3", what: "moving the focus to the Dock" },
  { mods: ["Meta", "Shift"], code: "Digit3", what: "a system screenshot" },
  { mods: ["Meta", "Shift"], code: "Digit4", what: "a system screenshot" },
  { mods: ["Meta", "Shift"], code: "Digit5", what: "the screenshot toolbar" },
  { mods: ["Meta", "Shift"], code: "Digit6", what: "a system screenshot" },
  { mods: ["Meta", "Alt"], code: "Escape", what: "Force Quit" },
  { mods: ["Control", "Meta"], code: "KeyQ", what: "locking the screen" },
  { mods: ["Meta", "Alt"], code: "KeyD", what: "hiding the Dock" },
  { mods: ["Meta"], code: "KeyQ", what: "quitting the whole app without asking the person", desk: "quit" },
];

/** The system shortcut a chord is, if it is one: same key, exactly the same modifiers. */
export function systemChord(c: Chord): (typeof SYSTEM_CHORDS)[number] | undefined {
  const mods = c.mods.map((m) => m.key).sort();
  return SYSTEM_CHORDS.find((s) => s.code === c.key.code && s.mods.length === mods.length && [...s.mods].sort().every((m, i) => m === mods[i]));
}

/**
 * How far (points) the text field may lie from what a click before typing named for the click to go to it: a
 * placeholder lies inside it, a label just above. On the rig a name matched in the tab's title ("Draft" in
 * "TR|…draft35…") sent the click to the contenteditable box 150 points away.
 */
export const EDITABLE_NEAR_MAX = 80;

/** Roles (as the helper names them) a click puts the caret in: what `type`, `clear` and `replace` act on. */
const EDITABLE_ROLES = new Set(["textarea", "textfield", "combobox", "searchfield"]);

/** ⌘A, ⌘V, ⌘C or ⌘X alone: a browser takes them from its menu, so sent to its pid they do nothing. */
export const editChord = (c: Chord) => c.mods.length === 1 && c.mods[0]?.key === "Meta" && ["KeyA", "KeyV", "KeyC", "KeyX"].includes(c.key.code);

/** Why an edit shortcut to a Chromium app is refused, and what to send instead. */
export function editChordRefusal(c: Chord, app: string): string {
  const what = c.key.code === "KeyA" ? "select all" : c.key.code === "KeyV" ? "paste" : c.key.code === "KeyC" ? "copy" : "cut";
  return `${c.text} (${what}) does not reach ${app}'s page from here (the browser takes it from its menu), so nothing was sent, nor the other lines. To empty the focused field send clear; to put a new text in its place, replace "the new text"; to add text, type "the text" (each reads the field back). Copying and cutting are not available: type the text itself. ${NO_GUESS}`;
}

/** The result for a batch refused for a system shortcut: what it is, the `desk` action that does it, and that nothing was sent. */
function systemRefusal(c: Chord, s: (typeof SYSTEM_CHORDS)[number], line: number) {
  const use =
    s.desk === "quit"
      ? 'Use desk with action "quit" and app set to the app: it asks the person first'
      : s.desk === "activate"
        ? 'To switch to an app, use desk with action "activate" and app set to that app'
        : s.desk
          ? `Use desk with action "${s.desk}" instead`
          : "There is no tool for it here: tell the person plainly that you cannot do this, and that they can press it themself";
  return {
    ok: false,
    error: `${c.text} is a system shortcut (${s.what}): it cannot be sent to one app, so nothing was sent. ${use}. ${NO_GUESS}`,
    line,
    system: c.text,
    ...(s.desk ? { desk: s.desk } : {}),
  };
}

/** One key name or character → its key and whether shift comes with it. */
function keyOf(name: string): { spec: KeySpec; shift: boolean } | null {
  const named = name.length > 1 ? NAMED[keyKey(name)] : undefined;
  if (named) return { spec: named, shift: false };
  if ([...name].length !== 1) return null;
  if (/^[a-z]$/.test(name)) return { spec: { code: `Key${name.toUpperCase()}`, key: name }, shift: false };
  if (/^[A-Z]$/.test(name)) return { spec: { code: `Key${name}`, key: name }, shift: true };
  if (/^[0-9]$/.test(name)) return { spec: { code: `Digit${name}`, key: name }, shift: false };
  const p = PUNCT[name];
  if (p) return { spec: { code: p[0], key: name }, shift: p[1] };
  // Another script's character: no physical key; the helper types it by its character.
  return { spec: { code: "", key: name }, shift: false };
}

/** `cmd+shift+s`, `enter`, `cmd++`. */
function parseChord(text: string): Chord | string {
  let keyName: string;
  let modNames: string[];
  if (text === "+") {
    keyName = "+";
    modNames = [];
  } else if (text.endsWith("++")) {
    keyName = "+";
    modNames = text.slice(0, -2).split("+");
  } else {
    const parts = text.split("+");
    keyName = parts.pop() ?? "";
    modNames = parts;
  }
  const mods: KeySpec[] = [];
  for (const m of modNames) {
    const spec = MODS[m.toLowerCase()];
    if (!spec) return `unknown modifier "${m}" (use cmd, ctrl, alt, shift, meta)`;
    if (!mods.includes(spec)) mods.push(spec);
  }
  // A modifier alone (`key shift`) is pressed and released like any key.
  const lone = MODS[keyName.toLowerCase()];
  if (lone) return { mods, key: lone, text };
  if (SYSTEM_KEYS.has(keyKey(keyName))) return `"${keyName}" is a system key (media, volume, brightness, Mission Control…): no tool here presses it; tell the person plainly that it is not supported and that they can press it themself`;
  const k = keyOf(keyName);
  if (!k) return `unknown key "${keyName}"; the keys are ${KEY_LIST}`;
  if (k.shift && !mods.includes(SHIFT)) mods.push(SHIFT);
  return { mods, key: k.spec, text };
}

function num(s: string | undefined): number | null {
  if (s === undefined || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}

/** Parses grid coordinates in pairs; null with a message when one is missing or off the grid. */
function points(words: string[], count: number): Point[] | string {
  if (words.length !== count * 2) return `expected ${count * 2} numbers, got ${words.length}`;
  const out: Point[] = [];
  for (let i = 0; i < words.length; i += 2) {
    const x = num(words[i]);
    const y = num(words[i + 1]);
    if (x === null || y === null) return `"${words[i]} ${words[i + 1]}" is not a point`;
    if (x < 0 || x > 1000 || y < 0 || y > 1000) return `${x} ${y} is off the 0 to 1000 grid`;
    out.push({ x: x / 1000, y: y / 1000 });
  }
  return out;
}

function parseLine(raw: string): Command | string {
  const s = raw.trim();
  const sp = s.search(/\s/);
  const op = (sp < 0 ? s : s.slice(0, sp)).toLowerCase();
  const rest = sp < 0 ? "" : s.slice(sp).trim();
  const words = rest === "" ? [] : rest.split(/\s+/);
  switch (op) {
    case "click":
    case "double":
    case "right": {
      // `click 470 175 "Show 70 posts"`: the point, then the name of what is clicked as a JSON string.
      const q = rest.indexOf('"');
      const coords = (q < 0 ? rest : rest.slice(0, q)).trim();
      const p = points(coords === "" ? [] : coords.split(/\s+/), 1);
      if (typeof p === "string") return `${op}: ${p}`;
      if (q < 0) return { op, at: p[0] as Point };
      let name: unknown;
      try {
        name = JSON.parse(rest.slice(q));
      } catch {
        return `${op}: the name must be a JSON string in double quotes after the point, like ${op} 470 175 "Show 70 posts"`;
      }
      if (typeof name !== "string" || name.trim() === "") return `${op}: the name is empty`;
      if (name.length > MAX_NAME) return `${op}: a name is at most ${MAX_NAME} characters`;
      return { op, at: p[0] as Point, name: name.trim() };
    }
    case "move": {
      const p = points(words, 1);
      return typeof p === "string" ? `${op}: ${p}` : { op, at: p[0] as Point };
    }
    case "drag": {
      const p = points(words, 2);
      return typeof p === "string" ? `drag: ${p}` : { op, from: p[0] as Point, to: p[1] as Point };
    }
    case "path": {
      if (words.length % 2 !== 0) return "path: expected x y pairs, like path 100 100 200 150 300 100";
      if (words.length < 4) return "path: at least two points (x1 y1 x2 y2 ...)";
      if (words.length > MAX_PATH_POINTS * 2) return `path: at most ${MAX_PATH_POINTS} points a stroke; split a longer one into several path lines`;
      const p = points(words, words.length / 2);
      return typeof p === "string" ? `path: ${p}` : { op, points: p };
    }
    case "scroll": {
      if (words.length !== 4) return `scroll: expected x y dx dy`;
      const p = points(words.slice(0, 2), 1);
      if (typeof p === "string") return `scroll: ${p}`;
      const dx = num(words[2]);
      const dy = num(words[3]);
      if (dx === null || dy === null) return "scroll: dx and dy must be numbers";
      if (Math.abs(dx) > MAX_SCROLL || Math.abs(dy) > MAX_SCROLL) return `scroll: dx and dy are at most ${MAX_SCROLL}; to go to the very top or bottom use key home or key end (key cmd+up or cmd+down in a text field)`;
      return { op, at: p[0] as Point, dx, dy };
    }
    case "clear":
      if (rest !== "") return "clear: takes nothing (it empties the focused field); to put text in its place use replace \"text\"";
      return { op: "type", text: "", clear: true };
    case "replace":
    case "type": {
      if (!rest.startsWith('"')) return `${op}: the text must be a JSON string in double quotes, like ${op} "hello\\n"`;
      let text: unknown;
      try {
        text = JSON.parse(rest);
      } catch {
        return "type: not a valid JSON string (escape quotes as \\\" and backslashes as \\\\)";
      }
      if (typeof text !== "string") return `${op}: not a JSON string`;
      if (text === "") return op === "replace" ? "replace: empty text (to empty the field use clear)" : "type: empty text";
      if (text.length > MAX_TEXT) return `${op}: at most ${MAX_TEXT} characters a line`;
      return op === "replace" ? { op: "type", text, clear: true } : { op: "type", text };
    }
    case "key": {
      if (words.length === 0) return "key: which key? like key cmd+s";
      const chords: Chord[] = [];
      for (const w of words) {
        const c = parseChord(w);
        if (typeof c === "string") return `key: ${c}`;
        chords.push(c);
      }
      return { op, chords };
    }
    case "wait": {
      const ms = num(words[0]);
      if (words.length !== 1 || ms === null || ms < 0) return "wait: expected milliseconds, like wait 500";
      if (ms > MAX_WAIT) return `wait: at most ${MAX_WAIT} ms`;
      return { op, ms };
    }
    default:
      return `unknown command "${op}" (click, double, right, move, drag, path, scroll, type, key, wait)`;
  }
}

/** The whole batch, or the first bad line (1-based, counting blank lines) and why. */
export function parseCommands(src: string): Parsed {
  const lines: Line[] = [];
  const raw = src.split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    const s = (raw[i] as string).trim();
    if (s === "" || s.startsWith("#")) continue;
    const c = parseLine(s);
    if (typeof c === "string") return { ok: false, error: c, line: i + 1 };
    lines.push({ ...c, line: i + 1 });
    if (lines.length > MAX_LINES) return { ok: false, error: `at most ${MAX_LINES} lines a call`, line: i + 1 };
  }
  if (lines.length === 0) return { ok: false, error: "no commands", line: 1 };
  return { ok: true, lines };
}

/** How fast lines run; tests pass zeros. */
export type Timing = { steps: number; stepMs: number; pressMs: number; lineMs: number; /** Between the moves of a path (`PATH`). */ pathMs: number };
export const HUMAN: Timing = { steps: 4, stepMs: 30, pressMs: 40, lineMs: 80, pathMs: 4 };

const named = (verb: string, name?: string) => (name ? `${verb} ${name.slice(0, 40)}` : verb);

function label(c: Command): string {
  switch (c.op) {
    case "click":
      return named("click", c.name);
    case "double":
      return named("double-click", c.name);
    case "right":
      return named("right-click", c.name);
    case "move":
      return "move";
    case "drag":
    case "path":
      return "drag";
    case "scroll":
      return c.dy > 0 ? "scroll down" : c.dy < 0 ? "scroll up" : "scroll";
    // Never the text itself: the overlay may be seen by others, and the text may be private.
    case "type":
      if (c.clear && !c.text) return "clear the field";
      return `${c.clear ? "replace with" : "type"} ${[...c.text].length} character${[...c.text].length === 1 ? "" : "s"}`;
    case "key":
      return `key ${c.chords.map((k) => k.text).join(" ")}`;
    case "wait":
      return `wait ${c.ms} ms`;
  }
}

/** What the overlay draws for a line (types.ts `ActionKind`). */
export function kindOf(c: Command): ActionKind {
  switch (c.op) {
    case "move":
      return "pointer";
    case "click":
    case "double":
    case "right":
      return "click";
    case "path":
      return "drag";
    default:
      return c.op;
  }
}

/** One batch's run: what is held down, so it can always be released. */
class Runner {
  private buttons = 0;
  private held: KeySpec[] = [];
  constructor(
    private host: DeskHost,
    private signal: AbortSignal,
    private t: Timing,
    private pointer: { last: Point | null },
    /** Background: every input goes to this app alone. */
    private target?: InputTarget,
    /** The captured display in pixels, for a path's steps. */
    private size: { w: number; h: number } = { w: 1000, h: 1000 },
  ) {}

  private out(i: DeskInput) {
    this.host.send(this.target ? { ...i, target: this.target } : i);
  }

  private step() {
    if (this.signal.aborted) throw new Cancelled();
  }
  private wait(ms: number) {
    return sleep(ms, this.signal, () => new Cancelled());
  }
  private send(i: DeskInput) {
    this.step();
    this.out(i);
  }
  private pointerAt(p: Point, buttons: number) {
    this.send({ type: "pointer", x: p.x, y: p.y, buttons });
    this.buttons = buttons;
    this.pointer.last = p;
  }

  /** Glides from where the pointer was to `to` in a few eased steps; one jump when it is unknown or there. */
  async glide(to: Point, buttons = this.buttons) {
    const from = this.pointer.last;
    const n = from && (from.x !== to.x || from.y !== to.y) ? Math.max(1, this.t.steps) : 1;
    for (let i = 1; i <= n; i++) {
      const k = i / n;
      const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
      const p = i === n || !from ? to : { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e };
      this.pointerAt(p, buttons);
      if (i < n) await this.wait(this.t.stepMs);
    }
  }

  async press(at: Point, button: number) {
    this.pointerAt(at, button);
    await this.wait(this.t.pressMs);
    this.pointerAt(at, 0);
  }

  private keyDown(k: KeySpec) {
    this.send({ type: "key", code: k.code, key: k.key, down: true });
    this.held.push(k);
  }
  private keyUp(k: KeySpec) {
    this.send({ type: "key", code: k.code, key: k.key, down: false });
    this.held = this.held.filter((h) => h !== k);
  }

  async run(c: Command) {
    switch (c.op) {
      case "move":
        return this.glide(c.at, 0);
      case "click":
      case "right": {
        await this.glide(c.at, 0);
        return this.press(c.at, c.op === "click" ? 1 : 2);
      }
      case "double": {
        await this.glide(c.at, 0);
        await this.press(c.at, 1);
        await this.wait(this.t.pressMs);
        return this.press(c.at, 1);
      }
      case "drag": {
        await this.glide(c.from, 0);
        this.pointerAt(c.from, 1);
        await this.wait(this.t.pressMs);
        await this.glide(c.to, 1);
        await this.wait(this.t.pressMs);
        return this.pointerAt(c.to, 0);
      }
      case "path": {
        const track = pathTrack(c.points, this.size, this.t.pathMs);
        const first = track[0] as Point;
        await this.glide(first, 0);
        this.pointerAt(first, 1);
        await this.wait(this.t.pressMs);
        for (const p of track.slice(1)) {
          this.pointerAt(p, 1);
          await this.wait(this.t.pathMs);
        }
        await this.wait(this.t.pressMs);
        return this.pointerAt(track[track.length - 1] as Point, 0);
      }
      case "scroll": {
        await this.glide(c.at, 0);
        // Big scrolls in a few wheel events, as a wheel or trackpad sends them.
        const n = Math.max(1, Math.ceil(Math.max(Math.abs(c.dx), Math.abs(c.dy)) / 300));
        for (let i = 0; i < n; i++) {
          if (i > 0) await this.wait(this.t.stepMs);
          this.send({ type: "wheel", x: c.at.x, y: c.at.y, dx: c.dx / n, dy: c.dy / n });
        }
        return;
      }
      case "type":
        if (c.clear) {
          // Select all, delete: as a person empties a field.
          const cmd: KeySpec = { code: "MetaLeft", key: "Meta" };
          const keyA: KeySpec = { code: "KeyA", key: "a" };
          const back: KeySpec = { code: "Backspace", key: "Backspace" };
          this.keyDown(cmd);
          this.keyDown(keyA);
          await this.wait(this.t.pressMs);
          this.keyUp(keyA);
          this.keyUp(cmd);
          await this.wait(this.t.pressMs);
          this.keyDown(back);
          await this.wait(this.t.pressMs);
          this.keyUp(back);
          if (!c.text) return;
          await this.wait(this.t.pressMs);
        }
        return this.send({ type: "text", text: c.text });
      case "key":
        for (const [i, ch] of c.chords.entries()) {
          if (i > 0) await this.wait(this.t.pressMs);
          for (const m of ch.mods) this.keyDown(m);
          this.keyDown(ch.key);
          await this.wait(this.t.pressMs);
          this.keyUp(ch.key);
          for (const m of [...ch.mods].reverse()) this.keyUp(m);
        }
        return;
      case "wait":
        return this.wait(c.ms);
    }
  }

  /** Lets go of every button and key still down; runs on every way out, so it ignores the signal. */
  release() {
    const last = this.pointer.last;
    if (this.buttons !== 0 && last) {
      this.buttons = 0;
      this.out({ type: "pointer", x: last.x, y: last.y, buttons: 0 });
    }
    for (const k of this.held.reverse()) this.out({ type: "key", code: k.code, key: k.key, down: false });
    this.held = [];
  }

  async pause() {
    await this.wait(this.t.lineMs);
  }
}

const DESCRIPTION = `Mouse and keyboard input for one app, in the background: it goes to that app alone (app; else the app this request already named, opened or activated; only when there is none, the app in front, and the result says so), the person's own pointer does not move and their keyboard stays theirs. One command a line, run in order; coordinates are on a 0 to 1000 grid of the whole screen as the screenshot shows it (0 0 top left, 1000 1000 bottom right), and a pointer line must land on that app's own window where it is visible.
Commands: click x y "name" | double x y "name" | right x y "name" | move x y | drag x1 y1 x2 y2 | path x1 y1 x2 y2 x3 y3 ... (one stroke: pressed at the first point, moved through every point in order, released at the last; 2 to 200 points; to draw, one path line per stroke, a circle as 16 or more points, and all strokes of a figure in one call) | scroll x y dx dy (pixels: dy > 0 scrolls down, the content moves up and you see what is below; dy < 0 scrolls up) | type "text" (a JSON string: \\n is Enter, \\" a quote) | clear (empties the focused field) | replace "text" (empties it, then types the text) | key cmd+shift+s (modifiers cmd ctrl alt shift; keys enter tab esc space backspace delete up down left right home end pageup pagedown f1-f12 or one character, names as page_down or PageDown too; several chords separated by spaces) | wait ms (at most 5000).
Always give the name of what you click as the screen shows it, a JSON string after the point (click 470 175 "Show 70 posts"): the click goes to the centre of the element of that name at or near the point; when none is near, to the point as given, and the result says so; leave it out only for what has no name (a spot on a canvas). In a browser or an Electron app, click straight from the screenshot this way (no ui_snapshot first) and scroll with scroll x y dx dy at the place to scroll. Each pointer line goes the way that reaches the app (a native button by accessibility, a browser's page by the browser's own route, else as a mouse event); when the window showed no change, the tool itself tries the next way, up to the real pointer for a moment while the person is idle, and the result says which way took (do not resend a line for that). A hover (move) does not reach a browser's page in the background. System shortcuts (cmd+space, cmd+tab, ctrl+arrows, F11, cmd+shift+4…) are the system's, not the app's: they are refused; to show the desktop or switch, hide or minimise apps use desk. In a native app prefer ui_act when the element has a ref. The result says whether the screen changed, and a sharp screenshot follows the batch (some apps ignore input they get in the background). Example:
click 500 40 "Address and search bar"
type "weather in Seoul\\n"
wait 800`;

/** With the person's leave (SPACE_LIVEDESK_FOREGROUND), the model may ask for the real pointer and keyboard. */
const FOREGROUND_NOTE = `
foreground: true uses the real pointer and keyboard instead (the person allowed it): the pointer moves and the app comes forward. Only when the background could not do it.`;

/** Chromium and Electron apps known to drop clicks posted to them in the background (their web content does); by bundle id, then by name. */
const CHROMIUM_BUNDLES = ["com.google.chrome", "org.chromium.chromium", "com.microsoft.edgemac", "com.brave.browser", "com.vivaldi.vivaldi", "company.thebrowser.browser", "com.operasoftware.opera", "com.tinyspeck.slackmacgap", "com.microsoft.vscode", "com.hnc.discord", "notion.id", "com.electron."];
export const isChromium = (bundle?: string) => !!bundle && CHROMIUM_BUNDLES.some((b) => bundle.toLowerCase().startsWith(b));
const CHROMIUM_NAMES = ["google chrome", "chrome", "chromium", "microsoft edge", "brave browser", "vivaldi", "arc", "opera", "slack", "visual studio code", "code", "discord", "notion", "cursor"];
/** An app's name or bundle id is a Chromium or Electron app's. */
export const isChromiumName = (name: string) => isChromium(name) || CHROMIUM_NAMES.includes(name.trim().toLowerCase().replace(/\.app$/, ""));

const foregroundRefused =
  "taking the person's pointer and keyboard is not allowed here (SPACE_LIVEDESK_FOREGROUND is off). Do it in the background (ui_act, or computer without foreground), or ask the person to do this step or to allow taking the pointer";
const noBackground =
  "this machine cannot send input to one app in the background, and taking the person's pointer and keyboard is not allowed (SPACE_LIVEDESK_FOREGROUND is off). Use ui_snapshot and ui_act, or tell the person what to do";

/** An element in a few words: `link "Show 70 posts"`. */
const pressedWords = (p: { role: string; name?: string }) => `${p.role}${p.name ? ` ${JSON.stringify(p.name.slice(0, 60))}` : ""}`;

/** Which of the ladder's later rungs may run (SPACE_LIVEDESK_PRIVATE_INPUT, SPACE_LIVEDESK_BORROW_POINTER). */
export type Ladder = { private: boolean; borrow: boolean };

/** How one click line went: the rung that delivered it, what it pressed or clicked, and why earlier rungs were passed. */
type ClickTrace = {
  line: number;
  /** The line's command, when it is not a plain click. */
  op?: Exclude<Command["op"], "click" | "wait">;
  rung: ClickRung;
  /** How long the rung took, as the helper measured it. */
  ms?: number;
  /** The accessibility rung: what was pressed (or focused). */
  pressed?: string;
  action?: AxPressed["action"] | "menu";
  /** The element the click went to the centre of (by its name, or located in a web area). */
  element?: string;
  /** The borrowed pointer was put back where the person left it. */
  restored?: boolean;
  /** Why the rungs before this one did not deliver it. */
  why?: string;
  /** The covered rung: the window's accessibility tree changed after it (true), or did not (false). */
  tree?: boolean;
  /** Delivered while the window was held in front (docs/livedesk.md#brief-front). */
  front?: true;
  /** The tool's own climb (rule C): each road tried for this line and what the window's picture showed after it. */
  tried?: string;
};

/** Pointer lines the ladder's later rungs carry. */
type LadderOp = "click" | "double" | "right" | "drag" | "path" | "scroll";
const LADDER_OPS: ReadonlySet<string> = new Set<LadderOp>(["click", "double", "right", "drag", "path", "scroll"]);

/**
 * The tool climbs the roads itself (rule C, docs/livedesk.md#the-click-ladder): after a road that gives no
 * sign of delivery (the private route, events by pid) the window's own picture is looked at every `pollMs`
 * for up to `limitMs`; when it did not change at all, the line goes up once more, to the universal road
 * (the real pointer on the window in front, brought forward briefly when it is not: rule D). Clicks climb
 * once and only from a road with no delivery ack (an accessibility press is acknowledged, so never), never
 * for a toggle-like element or a click held for the person's yes; strokes and scrolls through each road.
 */
export const CLIMB = { pollMs: 80, limitMs: 700, frontLimitMs: 600 };

/** Elements a second click would undo: a click on one never climbs. */
const TOGGLE_ROLES: ReadonlySet<string> = new Set(["checkbox", "switch", "radio", "radiobutton", "menuitemcheckbox", "menuitemradio", "togglebutton", "disclosuretriangle"]);

/** The default picture for the climb: the window's own, small, as luminance; undefined when there is none. */
async function windowLook(host: DeskHost, window: number): Promise<Gray | undefined> {
  try {
    return await decodeGray((await host.windowShot(window, EVIDENCE_WINDOW_WIDTH)).jpeg);
  } catch {
    return undefined;
  }
}

/** A line as the later rungs carry it (`DeskHost.inputBy`); none for a move or a wait. */
export function roadInputOf(l: Command, size: { w: number; h: number } = { w: 1000, h: 1000 }, pathMs = HUMAN.pathMs, maxMs = PATH.maxMs): RoadInput | undefined {
  switch (l.op) {
    case "click":
      return { kind: "click", x: l.at.x, y: l.at.y };
    case "double":
      return { kind: "click", x: l.at.x, y: l.at.y, count: 2 };
    case "right":
      return { kind: "click", x: l.at.x, y: l.at.y, button: "right" };
    case "drag":
      return { kind: "drag", x: l.from.x, y: l.from.y, x2: l.to.x, y2: l.to.y };
    case "path": {
      const first = l.points[0] as Point;
      return { kind: "path", x: first.x, y: first.y, points: pathTrack(l.points, size, pathMs, maxMs), stepMs: pathMs };
    }
    case "scroll":
      return { kind: "scroll", x: l.at.x, y: l.at.y, dx: l.dx, dy: l.dy };
    case "key":
      return { kind: "keys", keys: l.chords.map((c) => ({ code: c.key.code, key: c.key.key, mods: c.mods.map((m) => m.code) })) };
    case "type":
      // As text, each character by its own payload (a page takes it, and no input method of the person's catches it); Enter and Tab as keys.
      return { kind: "keys", keys: [...l.text].map((ch) => (ch === "\n" ? { code: "Enter", key: "Enter", mods: [] } : ch === "\t" ? { code: "Tab", key: "Tab", mods: [] } : { code: "", key: ch, mods: [] })) };
    default:
      return undefined;
  }
}

const centre = (box: [number, number, number, number]): Point => ({ x: box[0] + box[2] / 2, y: box[1] + box[3] / 2 });

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * A click by accessibility at `p` on the target app: the element pressed, or why not. `stop`: a result the
 * batch must end on (a disabled control, an app that did not answer: the press may have happened, so a
 * click must not follow); `post`: nothing there to press, the click goes as events by pid.
 */
async function pressAt(host: DeskHost, app: App, p: Point): Promise<{ pressed: AxPressed } | { stop: string } | { post: string }> {
  if (!host.ax) return { post: "the accessibility tree cannot be read on this machine" };
  try {
    return { pressed: await host.axPressAt(app.pid, p.x, p.y) };
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    const code = e instanceof AxError ? e.code : "FAILED";
    if (code === "TIMEOUT") return { stop: `${app.app} did not answer the press in time at ${grid(p)}; it may still have happened, so no click was sent after it. Look at the screenshot before anything else` };
    if (code === "FAILED") return { stop: `nothing was clicked at ${grid(p)}: ${errText(e)}` };
    return { post: errText(e) };
  }
}

/** Roles whose element is a surface, not a control: a click on one stays where it was pointed. */
const SURFACE_ROLES: ReadonlySet<string> = new Set(["image", "canvas", "group", "generic", "webarea", "scrollarea", "document", "application", "unknown"]);

/** A located element a click may move to the centre of: a control-sized one (at most a fifth of the screen each way), not a surface. */
export const controlSized = (p: { role: string; box?: [number, number, number, number] }) => !!p.box && p.box[2] <= 0.2 && p.box[3] <= 0.2 && !SURFACE_ROLES.has(p.role.toLowerCase());

/** What one ladder line comes to: delivered by a rung (`event`: the caller posts it), or the batch stops. */
type Delivery = { trace: Omit<ClickTrace, "line" | "op">; at: Point } | { stop: string };

/**
 * One line down the ladder from `start`, at `p` (a click already moved to the named element's centre). A
 * rung that delivers ends it; one that cannot run here passes to the next and says why in `why`. Only a
 * plain click has the accessibility rung; any other line starting there goes as events by pid.
 */
export async function deliver(host: DeskHost, app: App, p: Point, input: RoadInput, start: "accessibility" | "private" | "borrow", ladder: Ladder): Promise<Delivery> {
  const passed: string[] = [];
  let at = p;
  let element: string | undefined;
  const plain = input.kind === "click" && !input.button && !input.count;
  if (start === "accessibility") {
    if (!plain) return { trace: { rung: "event" }, at };
    const r = await pressAt(host, app, p);
    if ("stop" in r) return r;
    if ("post" in r) return { trace: { rung: "event", why: r.post.slice(0, 200) }, at };
    if (r.pressed.action !== "locate") return { trace: { rung: "accessibility", pressed: pressedWords(r.pressed), action: r.pressed.action }, at };
    // In a web area: an event by pid is known not to reach the page, so the private rung clicks the element's centre.
    element = pressedWords(r.pressed);
    // Its centre, unless it is a canvas or a picture, or larger than a control: there the point is the target
    // (2026-12-17: a click on the Whiteboard's tool bar, inside the page's one canvas, went to the canvas's
    // middle and drew a dot there).
    if (r.pressed.box && controlSized(r.pressed)) at = centre(r.pressed.box);
    passed.push(`${element} is web content, which a press by accessibility does not click`);
  }
  const moved: RoadInput = "x" in input ? { ...input, x: at.x, y: at.y } : input;
  for (const road of ["private", "borrow"] as const) {
    if (road === "private" && start === "borrow") continue;
    if (!ladder[road]) {
      passed.push(road === "private" ? "the private route is off (SPACE_LIVEDESK_PRIVATE_INPUT=0)" : "borrowing the pointer is off (SPACE_LIVEDESK_BORROW_POINTER=0)");
      continue;
    }
    try {
      const c = await host.inputBy(road, app.pid, moved);
      return { trace: { rung: road, ...(c.ms !== undefined ? { ms: c.ms } : {}), ...(element ? { element } : {}), ...(c.restored !== undefined ? { restored: c.restored } : {}), ...(passed.length ? { why: passed.join("; ").slice(0, 300) } : {}) }, at };
    } catch (e) {
      if (e instanceof Cancelled) throw e;
      const code = e instanceof AxError ? e.code : "FAILED";
      const what = input.kind === "keys" ? "nothing was typed" : `nothing was sent at ${grid(at)}`;
      if (code === "TIMEOUT") return { stop: `${app.app} did not answer in time at ${grid(at)}; it may still have happened, so nothing was sent after it. Look at the screenshot before anything else` };
      if (road === "borrow" && code === "BUSY") return { stop: `${what}: ${errText(e)}. Only the person can free it: they are using the pointer. Say so, or try this step once more when they stop` };
      if (code === "COVERED") return { stop: `${what}: ${errText(e)}` };
      passed.push(`${road}: ${errText(e)}`);
    }
  }
  return { trace: { rung: "event", ...(element ? { element } : {}), why: passed.join("; ").slice(0, 300) }, at };
}

/**
 * Right after a brief front raised its window, Chrome's accessibility may list no window for a moment (on the
 * rig of 2026-12-16 the click right after it was answered "the app has no window open to look in" four times,
 * after a switch of desktops and without one): the lookup is tried again for up to this long.
 */
const RAISED_LOOKUP = { pollMs: 150, maxMs: 1500 };

/**
 * How far from the point an element of the name may be for the click to go to it, in display points (the
 * helper looks up to 240): the model's eye is off by a few grid steps, not by a toolbar. Farther, the point
 * is clicked as given (rule B, docs/livedesk.md#the-click-ladder).
 */
export const NAME_SNAP_PT = 120;

/**
 * The point of a click that names what it clicks (rule B: a name is a hint, never a gate): the centre of the
 * element of that name at or near `p` (within `NAME_SNAP_PT`, its centre on the app's own window where the
 * screen shows it), else `p` as given with a `note` saying the name was not found there and where one of that
 * name is, if any. Never refused: on 2026-12-17 a click on the Whiteboard's canvas toolbar named "画笔" was
 * refused four times (the point was on the page's canvas, which has no names; the match was Live Desk's own
 * caption) and every stroke after it was dropped.
 */
async function byName(host: DeskHost, app: App, p: Point, name: string, raised = false): Promise<{ at: Point; found?: AxFound; note?: string }> {
  if (!host.ax) return { at: p, note: "the name was not looked up (the accessibility tree cannot be read here): clicked at the point given" };
  const said = JSON.stringify(name.slice(0, 60));
  try {
    const t0 = performance.now();
    for (;;) {
      try {
        const f = await host.axFindNamed(app.pid, p.x, p.y, name);
        const c = f.box ? centre(f.box) : p;
        if (f.distance !== undefined && f.distance > NAME_SNAP_PT) return { at: p, note: `no element named ${said} at or near the point, so the point was clicked as given; one named so is at ${grid(c)}` };
        if (f.box && (await landsOn(host, app, c))) return { at: p, note: `the element named ${said} near there is not on ${app.app}'s window where the screen shows it, so the point was clicked as given` };
        return { at: c, found: f };
      } catch (e) {
        const noWindow = e instanceof AxError && e.code === "NOT_FOUND" && /no window open to look in/.test(errText(e));
        if (!raised || !noWindow || performance.now() - t0 >= RAISED_LOOKUP.maxMs) throw e;
        await new Promise((r) => setTimeout(r, RAISED_LOOKUP.pollMs));
      }
    }
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    if (!(e instanceof AxError) || e.code !== "NOT_FOUND") return { at: p, note: `the name could not be looked up (${errText(e).slice(0, 120)}): clicked at the point given` };
    // The helper's words: what is at the point, and where a far match is.
    const far = /elsewhere, at (\d+ \d+)/.exec(errText(e));
    const at = /the point is on ([^;]+)/.exec(errText(e));
    return { at: p, note: `no element named ${said} at or near the point${at ? ` (it is on ${at[1]}, which has no names to check there)` : ""}, so the point was clicked as given${far ? `; one named so is at ${far[1]}` : ""}` };
  }
}

/** The grid point of a fraction, as the model wrote it. */
const grid = (p: Point) => `${Math.round(p.x * 1000)} ${Math.round(p.y * 1000)}`;

/** `web`: a Chromium browser or an Electron app, as the helper tells it by its framework (the dev client is "Electron", com.github.Electron). */
export type App = { app: string; bundle?: string; pid: number; web?: true };

/** Lines that point at the screen: the first of them says which window, and so which app, the call is for (Rule A). */
const POINTED_OPS: ReadonlySet<string> = new Set(["click", "double", "right", "drag", "path", "scroll", "move"]);

/**
 * The app whose ordinary window is on top at the first pointer line's point (docs/livedesk.md#the-target):
 * the screenshot the model looked at shows that window there, so that is what it means, whatever it called
 * the app. `app` is a hint only: a name that matches no app, or another app's, is no error when the point is
 * on a window. Undefined when no line points, or no ordinary window is there (the desktop, the Dock's bar,
 * the menu bar: then the app named or the request's goes on as before). `under` says what happened, for the
 * result, when it differs from what was named or targeted.
 */
async function underPoint(host: DeskHost, lines: readonly Line[], named: string | undefined, cur: App | undefined): Promise<(App & { under?: string }) | undefined> {
  const first = lines.find((l) => POINTED_OPS.has(l.op));
  const p = first ? linePoints(first)[0] : undefined;
  if (!p) return undefined;
  const w = await host.windowAt(p.x, p.y).catch(() => null);
  if (!w || (w.layer !== undefined && w.layer !== 0)) return undefined;
  const app: App = { app: w.app, ...(w.bundle ? { bundle: w.bundle } : {}), pid: w.pid, ...(w.web ? { web: true as const } : {}) };
  const want = named?.toLowerCase();
  const same = (a: { app: string; bundle?: string }) => a.app.toLowerCase() === want || a.bundle?.toLowerCase() === want;
  if (want ? same(app) : cur?.pid === app.pid) return cur?.pid === app.pid ? { ...cur, ...(w.web ? { web: true as const } : {}) } : app;
  const title = w.title ? ` ${JSON.stringify(w.title.slice(0, 60))}` : "";
  const why = want
    ? `the point ${grid(p)} is on ${app.app}'s window${title}, so this went to ${app.app}, not to "${named}" (app is the program that owns the window; a web app or a page inside a browser or inside AI Space is not an app: leave app out, the point says it)`
    : cur
      ? `the point ${grid(p)} is on ${app.app}'s window${title}, so this went to ${app.app}, not to ${cur.app}, the app of the steps before`
      : `to ${app.app}, whose window${title} is at the point ${grid(p)}`;
  return { ...app, under: why };
}

/**
 * Which app background input goes to (docs/livedesk.md#two-pointers): the app named, which becomes the
 * request's target; else the request's target; else, when the request has named none yet, the app in
 * front, which the result then names (`front`). A string is the error for the model.
 */
async function targetApp(host: DeskHost, named: string | undefined, target: DeskTarget, request: number | undefined, denyApps: string[], ctx?: Pick<ToolContext, "targetWindow">): Promise<(App & { front?: true; window?: { id: number; title?: string } }) | string> {
  let app: (App & { front?: true; window?: { id: number; title?: string } }) | undefined;
  const cur = targetOf(target, request);
  if (named) {
    if (isDenied({ app: named }, denyApps)) return offLimits(named);
    const want = named.toLowerCase();
    if (cur && (cur.app.toLowerCase() === want || cur.bundle?.toLowerCase() === want)) app = cur;
    else {
      try {
        const o = await host.openApp(named);
        app = { app: o.app, ...(o.bundle ? { bundle: o.bundle } : {}), pid: o.pid };
      } catch (e) {
        return `${named} could not be found: ${e instanceof Error ? e.message : String(e)}. app is the program that owns the window (a web app or a page inside a browser or inside AI Space is not an app): leave app out and click where it shows, the point says which window`;
      }
      if (!isDenied(app, denyApps)) setTarget(target, request, app, ctx);
    }
  } else if (cur) {
    app = cur;
  } else {
    try {
      const f = await host.frontmostApp();
      if (!f.pid) return 'the app in front did not say its process: name the app (app: "TextEdit") or call open_app first';
      app = { app: f.app, ...(f.bundle ? { bundle: f.bundle } : {}), pid: f.pid, front: true };
    } catch (e) {
      return `the system could not tell which app is in front (${e instanceof Error ? e.message : String(e)}): name the app (app: "TextEdit") or call open_app first`;
    }
  }
  return isDenied(app, denyApps) ? offLimits(app.app) : app;
}

/** Null when a pointer line at `p` lands on the target's own window, else the error for the model. */
export async function landsOn(host: DeskHost, app: App, p: Point, seen?: (window: number) => void): Promise<string | null> {
  let w: Awaited<ReturnType<DeskHost["windowAt"]>>;
  try {
    w = await host.windowAt(p.x, p.y);
  } catch (e) {
    return `the window at ${grid(p)} could not be told (${e instanceof Error ? e.message : String(e)}), so nothing was sent`;
  }
  if (w && w.pid === app.pid) {
    seen?.(w.window);
    return null;
  }
  const there = w ? `${w.app}'s window is on top there` : "no window is there";
  return `${app.app} has no visible window at ${grid(p)} (${there}), so nothing was sent: input in the background lands only on the app's own window where the screen shows it, and its window may be on another desktop, covered or minimised. If the task is about one of its windows, name it (open_app with window, or computer with window: part of its title): it is then seen and acted on where it is. Bring it forward with desk activate only when the person asked to see it`;
}

/** Said first in a result whose input went to the app in front because the request had named no app. */
export const frontNamed = (app: string) =>
  `to ${app}, the app in front: no app was named in this request. If the person meant another app, this went to the wrong one: say so, and name the app (computer with app, open_app or desk activate) from now on`;

/** What a background batch tells the model: which rung each click took, and what to look at. */
function backgroundResult(app: App & { front?: true; under?: string }, all: Line[], clicks: ClickTrace[], ran: number, mode: InputMode, notes: string[], skipped: ReadonlySet<number> = new Set()): Record<string, unknown> {
  // Lines not sent at all (a hover, a scroll already queued) are neither events nor deliveries.
  const lines = all.filter((l) => !skipped.has(l.line));
  const delivered = (l: Line) => clicks.some((c) => c.line === l.line && c.rung !== "event");
  // Lines that went as events by pid: everything but moves, waits and the clicks a rung other than events delivered.
  const evented = lines.filter((l) => l.op !== "move" && l.op !== "wait" && !delivered(l));
  const verb = (c: ClickTrace) => (c.op === "double" ? "double-clicked" : c.op === "right" ? "right-clicked" : c.op === "drag" ? "dragged" : c.op === "path" ? "drew" : c.op === "scroll" ? "scrolled" : c.op === "type" ? "typed" : c.op === "key" ? "pressed the keys" : "clicked");
  const said = clicks.map((c) => {
    if (c.rung === "accessibility") return `${c.action === "focus" ? "focused" : "pressed"} ${c.pressed} by accessibility (no event, no pointer moved)`;
    if (c.rung === "accessibility (covered)") return `${c.pressed ? `${c.action === "focus" ? "focused" : c.action === "menu" ? "opened the menu of" : "pressed"} ${c.pressed}` : verb(c)} by accessibility in its window while it stays behind (no event, nothing raised)`;
    const what = c.element ? ` on ${c.element}` : "";
    if (c.rung === "private" && c.why?.startsWith("queued"))
      return `sent the scroll's wheel to that window alone by the private route (nothing raised). It is QUEUED: the browser applies it only when it next draws that window, which for a window not in front can be minutes later, so the picture will not show it now. Do not send it again: go on with the next part of the task, and say in your summary that this scroll was sent but could not be seen`;
    if (c.rung === "private") return `${verb(c)}${what} through the private route to ${app.app} alone (no pointer moved)`;
    if (c.rung === "borrow") return `${verb(c)}${what} with the person's pointer, borrowed while they were not using it${c.restored === false ? " (they moved it meanwhile, so it was left there)" : " and put back"}`;
    return "";
  }).map((w, k) => (w && clicks[k]?.tried ? `${w} (line ${clicks[k]?.line}, the tool tried: ${clicks[k]?.tried})` : w)).filter(Boolean);
  const last = clicks[clicks.length - 1];
  // The tool climbs the roads itself (rule C): a line every road left unchanged is said, not handed back to try again.
  const retry = clicks.some((c) => c.tried?.includes("no visible change either")) ? " No road made a visible change for a line marked so: do not send it again; it may be a no-op there, or only the person can do it." : "";
  const queuedOnly = (clicks.length > 0 || skipped.size > 0) && clicks.every((c) => c.why?.startsWith("queued")) && lines.every((l) => l.op === "scroll" || l.op === "wait");
  // The covered rung read the window's tree after each line: a window not in front may not be drawn, so that is the proof.
  const covered = clicks.filter((c) => c.rung === "accessibility (covered)");
  const treeSaid = covered.length
    ? covered.every((c) => c.tree === true)
      ? " The window's accessibility tree changed after it (its title, a name or a value): it took, even where the picture does not show it yet."
      : covered.some((c) => c.tree === false)
        ? " The window's accessibility tree did not change after it: look at the picture; it may not have taken."
        : ""
    : "";
  const check = queuedOnly
    ? said.length
      ? `${said.join("; ")}.`
      : "nothing was sent: a scroll of this window is already queued. Do not scroll it again: go on with the next part of the task now"
    : evented.length
    ? `${said.length ? `${said.join("; ")}; the rest was ` : ""}sent to ${app.app} alone as events; whether it took shows in this result's screen (else on the screenshot): an app that ignores input it gets in the background shows no change.${retry} Then use ui_snapshot and ui_act, or tell the person plainly that it did not take. ${NO_GUESS}`
    : `${said.join("; ")}. Whether it took shows in this result's screen (else on the screenshot): look before you say it is done.${retry}`;
  // Pointer lines posted to a Chromium or Electron app's pid: known not to reach its web content.
  const postedClicks = evented.some((l) => LADDER_OPS.has(l.op));
  return {
    ok: true,
    ran,
    mode,
    app: app.app,
    ...(app.under ? { sentTo: app.under } : app.front ? { sentTo: frontNamed(app.app) } : {}),
    ...(last ? { rung: last.rung } : {}),
    ...(clicks.length ? { clicks } : {}),
    ...(covered.length && covered.every((c) => c.tree === true) ? { changed: true } : {}),
    ...(queuedOnly ? { queued: true } : {}),
    check: check + treeSaid,
    ...(notes.length ? { notes } : {}),
    ...((app.web || isChromium(app.bundle)) && postedClicks
      ? {
          warning: `${app.app} is a Chromium or Electron app: a click sent to it as an event in the background is known not to reach its web content, so this one most likely did not take. Do not send it again as it was: call ui_snapshot with app "${app.app}" (its page is in the tree) and ui_act press on the element's ref. Tell the person to click it themself only if that fails too`,
        }
      : {}),
  };
}

/** A result with what its brief front did (docs/livedesk.md#brief-front): `rung` "brief front", `front` with its times, the words first. */
function withFront(out: Record<string, unknown>, d: FrontDone, prev: string): Record<string, unknown> {
  if (!d.frontMs && !d.raiseMs) return out;
  const words = frontWords(d, prev);
  const front = { frontMs: d.frontMs, raiseMs: d.raiseMs, backMs: d.backMs, restored: d.restored, ...(d.desktop ? { desktop: "switched to its desktop and back" } : {}), ...(d.why ? { why: d.why } : {}) };
  if (out.ok === false) return { ...out, rung: "brief front", front, error: `${String(out.error ?? "")} (${words})` };
  return { ...out, rung: "brief front", front, check: `${words}. ${String(out.check ?? "")}`.trim() };
}

/** A target window as computer sees it now: its frame on the display, and whether the grid of this run is its own. */
type Win = { w: AppWindow; title: string; ownGrid: boolean };

/** A point of the run's grid as fractions of the window and of the display. */
function bothOf(win: Win, p: Point): { inWin: Point; onDisplay: Point } {
  const [fx, fy, fw, fh] = win.w.frame;
  if (win.ownGrid) return { inWin: p, onDisplay: { x: fx + p.x * fw, y: fy + p.y * fh } };
  return { inWin: { x: fw > 0 ? (p.x - fx) / fw : 0, y: fh > 0 ? (p.y - fy) / fh : 0 }, onDisplay: p };
}

/** The window's own frame holds the point (fractions of the window). */
const inside = (p: Point) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;

/** The target window is on top at this display point: the ordinary ladder can reach it there. */
async function onTop(host: DeskHost, win: Win, p: Point): Promise<boolean> {
  if (!win.w.onScreen || win.w.minimized || p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return false;
  try {
    return (await host.windowAt(p.x, p.y))?.window === win.w.id;
  } catch {
    return false;
  }
}

/**
 * The typing ladder (docs/livedesk.md#typing-text): how a `type` line's text goes into the focused field, tried
 * in this order while nothing arrived. A paste first: one event, so no input method of the person's and no
 * editor's composition handling sees the characters one by one (the cause of X's reordered and lost
 * characters, measured on the rig); key events carrying pieces of the text when the paste did not land.
 */
export const TYPE_LADDER: readonly TypeHow[] = ["paste", "chunks"];

/** Text as a read-back compares it: compatibility forms, no-break and zero-width spaces, line ends and trailing white space aside. */
export const typedNorm = (t: string) =>
  t
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, "")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "")
    .replace(/\s+$/u, "");

/**
 * The field as it should read after `text` went in at the end of `before`, against what it reads (`got`). An editor
 * that reads as only white space is empty: an empty Draft.js editor reads "\n" by accessibility, so "\n" + the
 * text never matched the text it held (the Operator's rig run of 2026-12-16: 74 of 74 exact in the page, the
 * read-back WRONG). A trailing line end of `before` that the editor adds by itself is allowed for too.
 */
export function typedMatch(before: string, text: string, got: string): boolean {
  const g = typedNorm(got);
  const b = typedNorm(before) === "" ? "" : before;
  return g === typedNorm(b + text) || g === typedNorm(typedNorm(b) + text);
}

/** How long a read-back that does not match is read again, and how often (the editor may not have drawn the text yet). */
export const TYPED_REREAD = { maxMs: 500, pollMs: 80 };

/** A mismatching read-back for the trace: its length and a head and tail, 80 characters at most in all. */
export function typedPeek(got: string): { head: string; tail: string } {
  const cs = [...got];
  if (cs.length <= 80) return { head: got, tail: "" };
  return { head: cs.slice(0, 40).join(""), tail: cs.slice(-40).join("") };
}

/** What a `type` line left in the field against what it should hold: `wanted` the whole field as it should read now, `got` as it reads. */
export type Typed = { wanted: string; got: string; match: boolean; how: TypeHow; road: "private" | "event"; ms: number; cleared?: boolean; restored?: boolean; tries?: number; rereads?: number; selectAll?: string };

/**
 * One `type`, `clear` or `replace` line by the typing ladder, read back. Undefined when the host cannot (no
 * `typeText`) or no field of the app has the focus by accessibility: the line then goes as events, unread.
 */
async function typeLine(host: DeskHost, pid: number, l: Extract<Line, { op: "type" }>, road: "private" | "event", window: number | undefined): Promise<Typed | { error: string } | undefined> {
  if (!host.typeText) return undefined;
  let tries = 0;
  let last: TextTyped | undefined;
  for (const how of TYPE_LADDER) {
    tries++;
    let r: TextTyped;
    try {
      r = await host.typeText(pid, { text: l.text, how, road, ...(window ? { window } : {}), ...(l.clear && tries === 1 ? { clear: true } : {}) });
    } catch (e) {
      if (e instanceof AxError && e.code === "NOT_FOUND" && tries === 1) return undefined;
      if (e instanceof AxError && e.code === "UNSUPPORTED" && /password/.test(e.message)) return { error: e.message };
      if (last) break;
      return { error: `nothing was typed: ${errText(e)}` };
    }
    last = r;
    if (r.cleared === false) break;
    // Something arrived (right or wrong): never typed again on top of it; the result says how it reads.
    if (typedNorm(r.after) !== typedNorm(l.clear ? "" : r.before) || !l.text) break;
  }
  if (!last) return undefined;
  const base = l.clear || typedNorm(last.before) === "" ? "" : last.before;
  const wanted = base + l.text;
  let got = last.after;
  let match = last.cleared === false ? false : typedMatch(base, l.text, got);
  // Read again for a moment: the helper waits until the field contains the text, not until it reads exactly so.
  let rereads = 0;
  if (!match && last.cleared !== false && host.readFocused) {
    const t0 = performance.now();
    while (!match && performance.now() - t0 < TYPED_REREAD.maxMs) {
      await new Promise((r) => setTimeout(r, TYPED_REREAD.pollMs));
      const f = await host.readFocused(pid).catch(() => null);
      rereads++;
      if (typeof f?.text !== "string") continue;
      got = f.text;
      match = typedMatch(base, l.text, got);
    }
  }
  return {
    wanted,
    got,
    match,
    how: last.how,
    road: last.road,
    ms: last.ms,
    ...(last.cleared !== undefined ? { cleared: last.cleared } : {}),
    ...(last.restored !== undefined ? { restored: last.restored } : {}),
    ...(tries > 1 ? { tries } : {}),
    ...(rereads ? { rereads } : {}),
    ...(last.selectAll ? { selectAll: last.selectAll } : {}),
  };
}

/** A read-back for the result: the texts cut to what a model needs to see the difference. */
function typedOut(t: Typed): Record<string, unknown> {
  const cut = (x: string) => (x.length > 600 ? `${x.slice(0, 300)}…${x.slice(-300)}` : x);
  return {
    wanted: cut(t.wanted),
    got: cut(t.got),
    match: t.match,
    how: t.how,
    ...(t.cleared === false ? { cleared: false } : {}),
    ...(t.restored === false ? { clipboard: "not put back: something else wrote to it meanwhile" } : {}),
    ...(t.match ? {} : { fix: "the field does not hold the text: clear it (or replace \"the text\") and type again; never send or post it like this" }),
  };
}

/**
 * One line to a target window that is not in front there (docs/livedesk.md#windows-as-targets), by
 * accessibility alone: nothing is raised and no event is sent. A click presses the element (by its name,
 * the point a hint), double presses twice, right opens its menu; scroll asks the app to scroll by
 * accessibility; type sets the text of the field clicked. Keys, Enter, drag and hover cannot reach a window
 * that is not in front (keys go to the app's key window, a pointer event to what is on top): with `o.front`
 * the answer is `front` (docs/livedesk.md#brief-front: bring it forward for this line and the rest), as for a
 * scroll accessibility cannot do and a click with no element of that name; else they are refused with that
 * reason (a page's scroll queued). A hover is refused either way.
 */
async function coveredLine(host: DeskHost, app: App, win: Win, l: Line, p: Point | undefined, o: { display?: Point; wheel: boolean; front: boolean; chromium?: boolean }): Promise<{ trace: Omit<ClickTrace, "line"> } | { stop: string } | { skip: string; queued?: true } | { front: string }> {
  const where = windowFacts(win.w).where;
  const behind = `the window ${JSON.stringify(win.title.slice(0, 60))} is ${where}`;
  const bring = "Doing it needs the window in front: finish with needs_person, or ask the person whether to show it (desk activate with that window), unless they already asked to see it";
  if (!host.ax) return { stop: `${behind}, and accessibility cannot be used on this machine, so nothing was sent` };
  const failed = (e: unknown, what: string) => {
    if (e instanceof Cancelled) throw e;
    const code = e instanceof AxError ? e.code : "FAILED";
    if (code === "TIMEOUT") return { stop: `${app.app} did not answer in time; ${what} may still have happened, so nothing was sent after it. Look at the picture first` };
    const why = errText(e).replace(/\s*Scrolling it needs the window in front \(ask the person to show it\)\.?$/, "");
    return { stop: `${what}: ${why.replace(/\.$/, "")}${code === "UNSUPPORTED" ? `. ${bring}` : ""}` };
  };
  switch (l.op) {
    case "click":
    case "double":
    case "right": {
      if (!p || !inside(p)) return { stop: `${grid(p ?? { x: 0, y: 0 })} is outside the window ${JSON.stringify(win.title.slice(0, 60))}, so nothing was clicked` };
      try {
        const r = await host.axPressIn(app.pid, win.w.id, p.x, p.y, { ...(l.name ? { name: l.name } : {}), ...(l.op === "double" ? { count: 2 as const } : {}), ...(l.op === "right" ? { menu: true } : {}) });
        return { trace: { ...(l.op !== "click" ? { op: l.op } : {}), rung: "accessibility (covered)", pressed: pressedWords(r), action: r.action, ...(r.tree !== undefined ? { tree: r.tree } : {}) } };
      } catch (e) {
        // Nothing of that name (or at that point) in its tree: a pointer click there, with the window in front.
        if (o.front && e instanceof AxError && (e.code === "NOT_FOUND" || e.code === "UNSUPPORTED")) return { front: `accessibility found nothing to press there (${errText(e).slice(0, 160)})` };
        return failed(e, `nothing was clicked in ${behind}`);
      }
    }
    case "scroll": {
      if (!p || !inside(p)) return { stop: `${grid(p ?? { x: 0, y: 0 })} is outside the window ${JSON.stringify(win.title.slice(0, 60))}, so nothing was scrolled` };
      try {
        const r = await host.axScrollIn(app.pid, win.w.id, p.x, p.y, l.dx, l.dy);
        return { trace: { op: "scroll", rung: "accessibility (covered)", pressed: r.role, ...(r.how === "reveal" && r.moved === false ? { why: "accessibility brought the next part into view, but it did not move: look at the picture" } : {}) } };
      } catch (e) {
        if (e instanceof Cancelled) throw e;
        // Brought forward, the page takes the wheel at once (docs/livedesk.md#brief-front).
        if (o.front && e instanceof AxError && e.code === "UNSUPPORTED") return { front: "accessibility cannot scroll that region" };
        // A browser's page: its wheel, addressed to that window by the private route, without raising it.
        // Measured 2026-12-16 (Chrome, a window on another desktop): every such wheel was applied, but only when
        // Chrome next drew that window, seconds to minutes later; the picture does not show it before.
        if (o.wheel && o.display && e instanceof AxError && e.code === "UNSUPPORTED") {
          try {
            await host.inputBy("private", app.pid, { kind: "scroll", x: o.display.x, y: o.display.y, dx: l.dx, dy: l.dy }, win.w.id);
            return {
              skip: `accessibility cannot scroll that region, so its wheel was sent to that window alone by the private route (nothing raised). A browser applies it when it next draws the window, which for ${behind} can be much later: the picture may not show it yet. Do not send it again; go on with the rest of the task, and say in the end that the scroll may show only once the window is drawn`,
              queued: true,
            };
          } catch (e2) {
            if (e2 instanceof Cancelled) throw e2;
          }
        }
        return failed(e, `nothing was scrolled in ${behind}`);
      }
    }
    case "type": {
      // A page in a window not in front has no focused field to take text (measured 2026-12-16: the rig's
      // editors behind other windows, every way of typing left them empty), and a clear is keys: in front.
      if (o.front && (o.chromium || l.clear)) return { front: o.chromium ? "a page behind other windows takes no text" : "a clear is keys, which reach only the app's window in front" };
      if (l.clear) return { stop: `${behind}: a clear is keys (select all, delete), which reach only the app's window in front, so nothing was changed. ${bring}` };
      if (/[\n\t]/.test(l.text))
        return { stop: `${behind}: Enter and Tab are keys, and keys reach only the app's window in front, so nothing was typed. Type the text without \\n${o.front ? ", then key enter as the next line of the same call (the window is brought forward for that key alone)" : ", then click the button that sends it"}` };
      try {
        const r = await host.axTypeIn(app.pid, win.w.id, l.text);
        return { trace: { op: "type", rung: "accessibility (covered)", pressed: r.role, tree: r.readBack.equals, ...(r.readBack.equals ? {} : { why: `the field read back ${r.readBack.length} characters, not ending with the text: look at the picture` }) } };
      } catch (e) {
        return failed(e, `nothing was typed in ${behind}`);
      }
    }
    case "key":
      if (o.front) return { front: "keys reach only the app's window in front" };
      return { stop: `${behind}: keys reach only the app's window in front (another of its windows, or none), so nothing was pressed. Click a button by its name instead; ${bring}` };
    case "drag":
    case "path":
      if (o.front) return { front: "a drag is pointer events, which reach only what is on top" };
      return { stop: `${behind}: a drag is pointer events, which reach only what is on top, so nothing was dragged. ${bring}` };
    case "move":
      return { skip: `a hover does not reach ${behind}; nothing was sent` };
    default:
      return { skip: "" };
  }
}

/**
 * The tool, with the pointer's last position kept across its runs (so the next move glides from there).
 * `foreground`: the person allowed taking their pointer and keyboard (SPACE_LIVEDESK_FOREGROUND), on the
 * model's explicit ask, or always on a machine with no background input. `target`: the request's target
 * app, shared with `open_app`. `ladder`: which of the click ladder's later rungs may run (default both).
 */
export function computerTool(
  denyApps: string[],
  timing: Timing = HUMAN,
  o: { foreground?: boolean; target?: DeskTarget; ladder?: Partial<Ladder>; briefFront?: boolean; look?: (host: DeskHost, window: number) => Promise<Gray | undefined>; climb?: Partial<typeof CLIMB> } = {},
): Tool {
  const look = o.look ?? windowLook;
  const climbAt = { ...CLIMB, ...o.climb };
  const pointer: { last: Point | null } = { last: null };
  const target = o.target ?? {};
  const allowed = o.foreground === true;
  const ladder: Ladder = { private: o.ladder?.private !== false, borrow: o.ladder?.borrow !== false };
  // Windows a wheel was queued to in this request (`coveredLine`): another would only pile up behind it.
  const queued: { request?: number; windows: Set<number> } = { windows: new Set() };
  // Brief fronts in this request (`FRONT_MAX`): each one flashes a window at the person.
  const fronts: { request?: number; n: number } = { n: 0 };
  return {
    decl: {
      name: "computer",
      description: DESCRIPTION + (allowed ? FOREGROUND_NOTE : ""),
      parameters: {
        type: "object",
        properties: {
          commands: { type: "string", description: "The command lines, separated by newlines." },
          app: { type: "string", description: "The app the input is for (its name or bundle id); default the app this request named, opened or activated (open_app, desk activate, ui_snapshot with app), else the app in front. Always give it." },
          window: { type: "string", description: "Part of the title of the app's window the input is for, when the task names a window: it is acted on where it is, also covered or on another desktop. Default the request's target window, if any." },
          ...(allowed ? { foreground: { type: "boolean", description: "Use the real pointer and keyboard (the person allowed it). Default false: the background." } } : {}),
          irreversible: { type: "boolean", description: "true when this input posts, sends, publishes, deletes, pays or submits something: it needs the person's yes (confirm) first." },
        },
        required: ["commands"],
      },
    },
    scheduling: "when_idle",
    lane: "serial",
    // Lines that only move or wait say `none` (ctx.effect).
    effect: "screen",
    async run(args, ctx: ToolContext) {
      const src = args.commands;
      if (typeof src !== "string") return { ok: false, error: '"commands" must be a string of command lines', line: 0 };
      const parsed = parseCommands(src);
      if (!parsed.ok) return parsed;
      const first = parsed.lines[0]?.line ?? 1;
      if (!ctx.host.input) return { ok: false, code: "NO_PERMISSION", error: `nothing was sent: ${ctx.host.inputWhy ?? "input is not allowed on this machine"}. Tell the person exactly this; nothing else can do the step until they allow it`, line: first };
      let named: string | undefined;
      let from: "private" | "borrow" | undefined;
      let wantWindow: string | undefined;
      try {
        named = optStr(args, "app", 200)?.trim() || undefined;
        wantWindow = optStr(args, "window", 200)?.trim() || undefined;
        const f = optStr(args, "from", 20)?.trim();
        if (f !== undefined && f !== "" && f !== "private" && f !== "borrow") return { ok: false, error: `"from" is "private" or "borrow", not "${f}"`, line: first };
        from = f === "private" || f === "borrow" ? f : undefined;
      } catch (e) {
        return { ...argResult(e), line: first };
      }
      // Set by the Operator's gate (operator.ts): a click named like a publish, send or delete is held here when it lands on a control.
      const gate = typeof args.__gate === "string" ? args.__gate : undefined;
      const gated = (l: Line) => !!gate && (l.op === "click" || l.op === "double" || l.op === "right") && !!l.name && publishVerb(l.name) !== undefined;
      const asked = args.foreground === true || args.foreground === "true";
      const background = ctx.host.targetedInput === true;
      if (asked && !allowed) return { ok: false, error: foregroundRefused, line: first };
      if (!asked && !background && !allowed) return { ok: false, error: noBackground, line: first };
      const mode: InputMode = asked || !background ? "foreground" : "background";
      let app: (App & { front?: true; under?: string; window?: { id: number; title?: string } }) | undefined;
      if (mode === "background") {
        // A system shortcut posted to one app does nothing, yet would answer ok: refused before anything is sent.
        for (const l of parsed.lines) {
          if (l.op !== "key") continue;
          for (const c of l.chords) {
            const sys = systemChord(c);
            if (sys) return systemRefusal(c, sys, l.line);
          }
        }
        // Rule A: the window under the point says the app; a name given is a hint (not when a window is the target already).
        const cur = targetOf(target, ctx.request);
        const under = wantWindow || cur?.window || ctx.windowGrid !== undefined ? undefined : await underPoint(ctx.host, parsed.lines, named, cur);
        if (under && isDenied(under, denyApps)) return { ok: false, error: offLimits(under.app), line: first };
        if (under && under.pid !== cur?.pid) setTarget(target, ctx.request, { app: under.app, ...(under.bundle ? { bundle: under.bundle } : {}), pid: under.pid }, ctx);
        const t = under ?? (await targetApp(ctx.host, named, target, ctx.request, denyApps, ctx));
        if (typeof t === "string") return { ok: false, error: t, line: first };
        app = t;
        if (wantWindow) {
          const w = await findWindow(ctx.host, t, wantWindow);
          if (typeof w === "string") return { ok: false, code: "NOT_FOUND", error: w, line: first };
          setTarget(target, ctx.request, { ...t, window: { id: w.id, ...(w.title ? { title: w.title } : {}) } }, ctx);
          app = { ...t, window: { id: w.id, ...(w.title ? { title: w.title } : {}) } };
        }
      }
      // The target window as it is now (docs/livedesk.md#windows-as-targets): where it is, what covers it.
      let win: Win | undefined;
      if (app?.window) {
        const id = app.window.id;
        const ws = await ctx.host.appWindows(app.pid).catch(() => undefined);
        const w = ws?.find((x) => x.id === id);
        if (!w) return { ok: false, error: `the window ${JSON.stringify((app.window.title ?? "").slice(0, 60))} of ${app.app} is gone (closed?), so nothing was sent: open_app with window again, or ask the person`, line: first, app: app.app };
        win = { w, title: w.title ?? app.window.title ?? "(untitled)", ownGrid: ctx.windowGrid === id };
      }
      if (ctx.signal.aborted) throw new Cancelled();
      ctx.inputMode?.(mode);
      // Only moves and waits: the assistant's pointer went somewhere, nothing in the app changed.
      if (!parsed.lines.some((l) => l.op !== "move" && l.op !== "wait")) ctx.effect?.("none");

      // ⌘A, ⌘V, ⌘C, ⌘X to a Chromium app go nowhere by its pid (its menu takes them; measured on the rig): refused
      // before anything is sent, naming the commands that do it, so the model does not try them (2026-12-16: it
      // clicked a label, sent key cmd+a and then replace, and the field kept its old text).
      if (app && (app.web === true || isChromium(app.bundle) || (!app.bundle && isChromiumName(app.app)))) {
        for (const l of parsed.lines) {
          if (l.op !== "key") continue;
          const c = l.chords.find(editChord);
          if (c) return { ok: false, error: editChordRefusal(c, app.app), line: l.line, app: app.app };
        }
      }

      const size = { w: ctx.host.width, h: ctx.host.height };
      const r = new Runner(ctx.host, ctx.signal, timing, pointer, app ? { pid: app.pid } : undefined, size);
      const clicks: ClickTrace[] = [];
      const notes: string[] = [];
      const skipped = new Set<number>();
      // The read-back of the last type, clear or replace line (docs/livedesk.md#typing-text).
      let typed: Typed | undefined;
      // A Chromium or Electron app: events by pid do not reach its page, and its page is no place to press.
      const chromium = !!app && (app.web === true || isChromium(app.bundle) || (!app.bundle && isChromiumName(app.app)));
      const start = from ?? (chromium ? "private" : "accessibility");
      // A native app's drag and path start on the private rung too (docs/livedesk.md#the-click-ladder, measured
      // 2026-12-17): its focus records let an app that is not active take the press; its other lines as before.
      const startOf = (l: Line) => (from === undefined && !chromium && (l.op === "drag" || l.op === "path") ? "private" : start);
      // The brief front (docs/livedesk.md#brief-front): a target window not in front, brought forward for the lines the covered road cannot do.
      const front = app && win && o.briefFront !== false && ctx.host.targetedInput ? new BriefFront(ctx.host, app, win.w, ctx) : undefined;
      // The brief front of the climb (rule D) for an app's window that is not the target window.
      let auto: BriefFront | undefined;
      /**
       * Rule C: after a road with no sign of delivery, the window's picture says whether the line took; when it
       * did not change at all, up once more (a click: straight to the universal road, once). Undefined: took, or
       * nothing more to try (the line stands as delivered); `stop`: the batch ends with only the person's reason.
       */
      const climb = async (l: Line, p: Point, wid: number, before: Gray, trace: ClickTrace, foundRole: string | undefined): Promise<{ stop: string } | undefined> => {
        const a = app as App;
        const changed = async (limitMs: number) => {
          const t0 = performance.now();
          for (;;) {
            await sleep(climbAt.pollMs, ctx.signal, () => new Cancelled());
            const g = await look(ctx.host, wid);
            if (!g) return undefined;
            if (compare(before, g).changed) return true;
            if (performance.now() - t0 >= limitMs) return false;
          }
        };
        const click = l.op === "click" || l.op === "double" || l.op === "right";
        const said: string[] = [];
        let rung = trace.rung;
        for (;;) {
          if (rung !== "private" && rung !== "event") break;
          const took = await changed(climbAt.limitMs);
          if (took !== false) {
            if (said.length) said.push(`${rung}: ${took ? "took" : "could not be seen"}`);
            break;
          }
          said.push(`${rung}: no visible change`);
          // A click a second time could undo or double what the first did, if it took unseen: never one held for the
          // person's yes, never on a control its name found (a page's button takes the private click, measured; on the
          // rig of 2026-12-17 a button whose effect shows nothing was clicked twice), only on a surface or an unknown
          // point (a canvas, a game), and only once, on the universal road.
          if (click && (gated(l) || (foundRole && (TOGGLE_ROLES.has(foundRole) || !SURFACE_ROLES.has(foundRole.toLowerCase()))))) {
            said.push("not tried again: a second click could undo or repeat it");
            break;
          }
          const next: "private" | "borrow" | undefined = click ? "borrow" : rung === "event" && ladder.private && !/private/.test(trace.why ?? "") ? "private" : "borrow";
          if (!ladder[next]) {
            said.push(`${next}: off here`);
            break;
          }
          if (next === "borrow") {
            const f = await ctx.host.frontmostApp().catch(() => undefined);
            if (f?.pid !== a.pid && !front?.open && !auto?.open) {
              // Rule D: the universal road needs the window in front; brought forward briefly, then put back.
              if (o.briefFront === false || !ctx.host.targetedInput) {
                said.push("borrow: the window is not in front and the brief front is off");
                break;
              }
              if (fronts.request !== ctx.request) Object.assign(fronts, { request: ctx.request, n: 0 });
              if (fronts.n >= FRONT_MAX) {
                said.push(`borrow: the window was brought forward ${fronts.n} times for this task already, the most there is`);
                break;
              }
              fronts.n++;
              auto = new BriefFront(ctx.host, a, { id: wid }, ctx);
              const pts = l.op === "path" ? [l.points[0] as Point, l.points[l.points.length - 1] as Point] : linePoints(l);
              const refusedFront = await auto.begin(`line ${l.line} (${label(l)}) showed no change by the ${rung} route`, pts);
              if (refusedFront) return { stop: refusedFront };
              // In front, the window is drawn: a line that took unseen shows now, and is not sent again.
              const late = await changed(climbAt.frontLimitMs);
              if (late) {
                said.push(`${rung}: took (seen once the window was in front)`);
                break;
              }
            }
          }
          const input = roadInputOf(l, size, timing.pathMs, PATH.maxMs) as RoadInput;
          const d = await deliver(ctx.host, a, "x" in input ? { x: input.x, y: input.y } : p, input, next, ladder);
          if ("stop" in d) return { stop: d.stop };
          Object.assign(trace, d.trace, { line: l.line });
          if (auto?.open || front?.open) trace.front = true;
          rung = d.trace.rung;
          if (rung === "borrow" || rung === "event") {
            const took = await changed(climbAt.limitMs);
            said.push(`${rung}: ${took === true ? "took" : took === false ? "no visible change either" : "could not be seen"}`);
            break;
          }
          if (click) break;
        }
        if (said.length) trace.tried = said.join("; ");
        return undefined;
      };
      let hoverNoted = false;
      let ran = 0;
      let current: Line | undefined;
      let out: Record<string, unknown> | undefined;
      try {
        out = await (async (): Promise<Record<string, unknown>> => {
      try {
        for (const [i, line] of parsed.lines.entries()) {
          let l = line;
          current = l;
          if (ctx.signal.aborted) throw new Cancelled();
          if (!app && gated(l)) return { ok: false, code: "NEEDS_YES", error: gate, line: l.line, ran };
          if (i > 0) await r.pause();
          let element: string | undefined;
          let foundRole: string | undefined;
          // The window the line's first point is on (for the climb's pictures).
          let lineWin: number | undefined;
          if (app && win && l.op !== "wait") {
            // A target window: the line's points to the screen, and where the window is not on top, by accessibility alone.
            const pts = linePoints(l);
            const both = pts.map((p) => bothOf(win as Win, p));
            // Held in front for this run (the brief front): the ordinary ladder from here on.
            let top = front?.open || (both.length ? (await Promise.all(both.map((b) => onTop(ctx.host, win as Win, b.onDisplay)))).every(Boolean) : (win as Win).w.onScreen && windowFacts((win as Win).w).inFront);
            if (!top && l.op === "scroll" && queued.request === ctx.request && queued.windows.has(win.w.id)) {
              skipped.add(l.line);
              notes.push(`line ${l.line}: a scroll of this window is already queued in this request (sent, waiting for the browser to draw the window): nothing more was sent. Go on with the next part of the task`);
              if (parsed.lines.length === 1) ctx.effect?.("none");
              ran++;
              continue;
            }
            let covered: Awaited<ReturnType<typeof coveredLine>> | undefined;
            // Covered, the element is only known once pressed: held without looking.
            if (!top && gated(l)) return { ok: false, code: "NEEDS_YES", error: gate, line: l.line, ran, mode, app: app.app, ...(clicks.length ? { clicks } : {}) };
            // A click a later line of this call types after, in a browser page: that page takes the focus only from a
            // click with its window in front (on the rig of 2026-12-16 the covered press of Draft.js's placeholder hit
            // a group, the typing in front then went nowhere), so the window comes forward from the click on.
            const typesAfter = chromium && !!front && !top && (l.op === "click" || l.op === "double") && parsed.lines.slice(i + 1).some((x) => x.op === "type" || x.op === "key");
            if (!top) {
              covered = typesAfter
                ? { front: "a later line types where this click puts the focus, and a browser page takes the focus only from a click with its window in front" }
                : await coveredLine(ctx.host, app, win, l, both[0]?.inWin, { ...(both[0] ? { display: both[0].onDisplay } : {}), wheel: chromium && ladder.private, front: !!front, chromium });
              if ("front" in covered && front) {
                const kind = kindOf(l);
                const show = win.w.onScreen && both[0] ? { at: both[0].onDisplay } : {};
                if (fronts.request !== ctx.request) Object.assign(fronts, { request: ctx.request, n: 0 });
                if (fronts.n >= FRONT_MAX) {
                  ctx.show({ phase: "failed", kind, label: label(l), ...show });
                  return { ok: false, error: `line ${l.line} (${label(l)}): ${covered.front}, but the window was brought forward ${fronts.n} times for this task already, the most there is, so nothing was sent: each time flashes it at the person. Finish with what is done (done when the task's parts are), or needs_person naming this step. ${NO_GUESS}`, line: l.line, ran, mode, app: app.app, ...(clicks.length ? { clicks } : {}) };
                }
                fronts.n++;
                // The rest of the run's points, so the helper waits until the window is on top at each of them.
                // A path by its ends (the helper looks at a few points only).
                const rest = parsed.lines.slice(i).flatMap((x) => (x.op === "path" ? [x.points[0] as Point, x.points[x.points.length - 1] as Point] : linePoints(x))).map((p) => bothOf(win as Win, p).onDisplay);
                const refusedFront = await front.begin(`line ${l.line} (${label(l)}): ${covered.front}`, rest);
                if (refusedFront) {
                  ctx.show({ phase: "failed", kind, label: label(l), ...show });
                  return { ok: false, error: `${refusedFront}. ${NO_GUESS}`, line: l.line, ran, mode, app: app.app, ...(clicks.length ? { clicks } : {}) };
                }
                top = true;
              }
            }
            if (!top && covered && !("front" in covered)) {
              const c = covered;
              const kind = kindOf(l);
              const show = win.w.onScreen && both[0] ? { at: both[0].onDisplay } : {};
              if ("stop" in c) {
                ctx.show({ phase: "failed", kind, label: label(l), ...show });
                return { ok: false, error: `${c.stop}. ${NO_GUESS}`, line: l.line, ran, mode, app: app.app, ...(clicks.length ? { clicks } : {}) };
              }
              if ("skip" in c) {
                if (c.skip) notes.push(`line ${l.line}: ${c.skip}`);
                if (!c.queued) skipped.add(l.line);
                if (c.queued) {
                  if (queued.request !== ctx.request) {
                    queued.request = ctx.request;
                    queued.windows.clear();
                  }
                  queued.windows.add(win.w.id);
                  clicks.push({ line: l.line, op: "scroll", rung: "private", why: "queued: a wheel to a window not in front" });
                  // Its effect may come long after: the screen is not judged on it.
                  if (parsed.lines.length === 1) ctx.effect?.("none");
                }
                ran++;
                continue;
              }
              ctx.show({ phase: "start", kind, label: label(l), ...show });
              clicks.push({ line: l.line, ...c.trace });
              ctx.show({ phase: "done", kind, label: label(l), ...show });
              ran++;
              continue;
            }
            // On top where it lands: the ordinary ladder, at the screen's points.
            if (win.ownGrid) l = withPoints(l, both.map((b) => b.onDisplay));
          }
          if (app) {
            // A click that names what it clicks goes to that element's centre, not where the eye put it.
            // A click the next line types after (type, clear, replace) that is not on a text field: the field at or
            // nearest that point gets it (2026-12-16: the Operator clicked the label "Draft.js" and the static
            // placeholder "What's happening?", and the text then went nowhere).
            const typesNext = l.op === "click" && parsed.lines.slice(i + 1).find((x) => x.op !== "wait")?.op === "type";
            // The name's lookup, once per line.
            let hit: Awaited<ReturnType<typeof byName>> | undefined;
            if (typesNext && l.op === "click" && ctx.host.axEditableNear) {
              const b = l.name ? await byName(ctx.host, app, l.at, l.name, front?.open === true) : undefined;
              hit = b;
              const onField = b?.found && EDITABLE_ROLES.has(b.found.role);
              // A name not found near the point: the point as given (rule B), not a text field near a point the model
              // misjudged, which is a guess (on the rig: the input box instead of Draft.js).
              if (!onField && !(b && !b.found)) {
                const near = ctx.host.axEditableNear.bind(ctx.host);
                // Near the element the name found (Draft's placeholder), not the model's point: on the rig the point
                // 300 250 for "What's happening?" was nearer the input box above, and the text went there.
                const at = b?.found ? b.at : l.at;
                // Just raised: Chrome's accessibility may list no window for a moment (as for byName).
                const ed = await (async () => {
                  const t0 = performance.now();
                  for (;;) {
                    try {
                      return await near(app.pid, at.x, at.y);
                    } catch (e) {
                      if (e instanceof Cancelled) throw e;
                      const noWindow = e instanceof AxError && /no window open to look in/.test(errText(e));
                      if (!noWindow || !front?.open || performance.now() - t0 >= RAISED_LOOKUP.maxMs) return undefined;
                      await new Promise((r) => setTimeout(r, RAISED_LOOKUP.pollMs));
                    }
                  }
                })();
                if (ed?.box && ed.distance <= EDITABLE_NEAR_MAX) {
                  const said = b?.found ? pressedWords(b.found) : l.name ? JSON.stringify(l.name) : "the point";
                  notes.push(`line ${l.line}: ${said} is not a text field, so the click went to the ${ed.role === "textarea" ? "editor" : "text field"} ${ed.distance ? "nearest to it" : "there"}${ed.name ? ` (${JSON.stringify(ed.name.slice(0, 40))})` : ""}, which the next line types into`);
                  element = `${ed.role}${ed.name ? ` ${JSON.stringify(ed.name.slice(0, 40))}` : ""}`;
                  l = { ...l, at: centre(ed.box) } as Line;
                }
              }
            }
            if ((l.op === "click" || l.op === "double" || l.op === "right") && l.name && !element) {
              const b = hit ?? (await byName(ctx.host, app, l.at, l.name, front?.open === true));
              if (b.note) notes.push(`line ${l.line}: ${b.note}`);
              // The gate on the act, not the word: a control (button, link, menu item) named so needs the yes; a text field or a label does not.
              if (gated(l) && (!b.found || GATE_ROLES.has(b.found.role))) return { ok: false, code: "NEEDS_YES", error: gate, line: l.line, ran, mode, app: app.app, ...(clicks.length ? { clicks } : {}) };
              if (gated(l) && b.found) notes.push(`line ${l.line}: not held for a yes: ${pressedWords(b.found)} is not a button, link or menu item`);
              if (b.found) {
                element = pressedWords(b.found);
                foundRole = b.found.role;
              }
              l = { ...l, at: b.at };
            }
            // Background: the target was checked against the deny list once; each pointer line must land on its window.
            // Every point of a path as of a drag (a point the line repeats is asked once: a closed shape ends where it began).
            const landed = new Set<string>();
            for (const p of linePoints(l)) {
              const key = `${p.x} ${p.y}`;
              if (landed.has(key)) continue;
              const keep = (w: number) => {
                if (!landed.size) lineWin = w;
              };
              let miss = await landsOn(ctx.host, app, p, keep);
              // Just raised (a switch of desktops slides for about a second): the window server may show the old
              // front window there for a moment (the rig session of 2026-12-16), so it is looked at again.
              const t0 = performance.now();
              while (miss && front?.open && performance.now() - t0 < RAISED_LOOKUP.maxMs) {
                await new Promise((r) => setTimeout(r, RAISED_LOOKUP.pollMs));
                miss = await landsOn(ctx.host, app, p, keep);
              }
              if (miss) return { ok: false, error: l.op === "path" ? `line ${l.line} (a path): ${miss}` : miss, line: l.line, ran, mode, app: app.app };
              landed.add(key);
            }
            if (l.op === "type") {
              const refusedType = await checkFocusIn(ctx.host, app.pid);
              if (refusedType) return { ok: false, error: refusedType, line: l.line, ran, mode, app: app.app };
            }
          } else {
            // Checked before every line that sends input: a click may have brought a denied app forward.
            if (l.op !== "wait") {
              const denied = await checkFront(ctx.host, denyApps);
              if (denied) return { ok: false, error: denied, line: l.line, ran };
            }
            if (l.op === "type") {
              const refusedType = await checkFocus(ctx.host);
              if (refusedType) return { ok: false, error: refusedType, line: l.line, ran };
            }
          }
          if (ctx.signal.aborted) throw new Cancelled();
          const at = linePoints(l)[0];
          if (app && l.op === "move" && chromium) {
            // Measured 2026-12-16: no rung makes a Chromium page see a hover in the background; nothing is sent.
            pointer.last = l.at;
            ctx.show({ phase: "done", kind: "pointer", label: label(l), at: l.at });
            if (!hoverNoted) notes.push(`line ${l.line}: a hover does not reach ${app.app}'s page in the background, so the move only showed your pointer; what opens on hover will not open. Click instead, or ask the person`);
            hoverNoted = true;
            ran++;
            continue;
          }
          // Text by the typing ladder, read back (docs/livedesk.md#typing-text): Enter and Tab stay keys.
          if (app && l.op === "type" && ctx.host.typeText && from !== "borrow") {
            const tl = l;
            const parts = tl.text.split(/([\n\t])/);
            const road = chromium || from === "private" ? "private" : "event";
            ctx.show({ phase: "start", kind: "type", label: label(tl) });
            let done = false;
            for (const [k, part] of parts.entries()) {
              if (part === "\n" || part === "\t") {
                await r.run({ op: "key", chords: [{ mods: [], key: part === "\n" ? { code: "Enter", key: "Enter" } : { code: "Tab", key: "Tab" }, text: part === "\n" ? "enter" : "tab" }] });
                continue;
              }
              if (!part && !(k === 0 && tl.clear)) continue;
              const t = await typeLine(ctx.host, app.pid, { ...tl, text: part, ...(k === 0 && tl.clear ? { clear: true as const } : {}) } as Extract<Line, { op: "type" }>, road, win?.w.id);
              if (t === undefined) {
                // No field the ladder can read here (a Tab went to one): what is left goes as events, and nothing is said to be read back.
                if (k > 0) l = { op: "type", line: tl.line, text: parts.slice(k).join("") };
                typed = undefined;
                done = false;
                break;
              }
              if ("error" in t) {
                ctx.show({ phase: "failed", kind: "type", label: label(tl) });
                return { ok: false, error: `line ${tl.line}: ${t.error}`, line: tl.line, ran, mode, app: app.app, ...(clicks.length ? { clicks } : {}) };
              }
              typed = t;
              ctx.typed?.({
                how: t.how,
                match: t.match,
                wanted: [...t.wanted].length,
                got: [...t.got].length,
                ms: t.ms,
                ...(t.tries ? { tries: t.tries } : {}),
                ...(t.rereads ? { rereads: t.rereads } : {}),
                ...(t.cleared !== undefined ? { cleared: t.cleared } : {}),
                ...(t.selectAll ? { selectAll: t.selectAll } : {}),
                ...(t.match ? {} : typedPeek(t.got)),
              });
              done = true;
              if (!t.match) break;
            }
            if (done) {
              ctx.show({ phase: typed?.match === false ? "failed" : "done", kind: "type", label: label(tl) });
              clicks.push({ line: tl.line, op: "type", rung: typed?.road ?? road, why: `typed by ${typed?.how}${typed?.match ? ", read back" : ", read back WRONG"}` });
              ran++;
              continue;
            }
          }
          // Keys and text by the private rung only when asked (the borrowed pointer carries none: they go by pid then).
          const keysByRoad = (l.op === "type" || l.op === "key") && from === "private";
          // A native app's double, right and scroll go by pid first (from moves them up the ladder); its drag and path start private.
          if (app && ((LADDER_OPS.has(l.op) && (l.op === "click" || startOf(l) !== "accessibility")) || keysByRoad)) {
            // Down the ladder, one rung delivers the line (docs/livedesk.md#the-click-ladder).
            // A Chromium page's stroke by the private rung within the time Chrome holds a synthetic drag (`PATH.chromiumMs`).
            const fast = chromium && startOf(l) === "private";
            const input = roadInputOf(l, size, fast ? chromiumStepMs(l, timing.pathMs) : timing.pathMs, fast ? PATH.chromiumMs : PATH.maxMs) as RoadInput;
            const p = "x" in input ? { x: input.x, y: input.y } : (pointer.last ?? { x: 0.5, y: 0.5 });
            const kind = kindOf(l);
            ctx.show({ phase: "start", kind, label: label(l), ...("x" in input ? { at: p } : {}) });
            // Rule C: the window's picture before, for a line the tool may have to carry up a road.
            const wid = LADDER_OPS.has(l.op) ? lineWin : undefined;
            const before = wid !== undefined ? await look(ctx.host, wid) : undefined;
            const d = await deliver(ctx.host, app, p, input, startOf(l), ladder);
            if ("stop" in d) {
              ctx.show({ phase: "failed", kind, label: label(l), ...("x" in input ? { at: p } : {}) });
              return { ok: false, error: `${d.stop}. ${NO_GUESS}`, line: l.line, ran, mode, app: app.app, ...(clicks.length ? { clicks } : {}) };
            }
            const trace: ClickTrace = { line: l.line, ...(l.op !== "click" ? { op: l.op as NonNullable<ClickTrace["op"]> } : {}), ...d.trace, ...(element && !d.trace.element ? { element } : {}), ...(front?.open ? { front: true as const } : {}) };
            // A Chromium page takes no pointer event by pid (measured): one that no later rung could carry is refused, not sent blindly.
            if (trace.rung === "event" && chromium && LADDER_OPS.has(l.op)) {
              ctx.show({ phase: "failed", kind, label: label(l), at: p });
              return {
                ok: false,
                error: `${label(l)} could not be delivered to ${app.app}'s page in the background (${trace.why ?? "no later rung here"}), and as an event by pid it does not reach a Chromium page, so nothing was sent. Use ui_snapshot and ui_act on the element, or ask the person. ${NO_GUESS}`,
                line: l.line,
                ran,
                mode,
                app: app.app,
                ...(clicks.length ? { clicks } : {}),
              };
            }
            if (trace.rung === "private" && before && wid !== undefined) {
              const c = await climb(l, p, wid, before, trace, foundRole);
              if (c) {
                ctx.show({ phase: "failed", kind, label: label(l), at: p });
                return { ok: false, error: `${c.stop}. ${NO_GUESS}`, line: l.line, ran, mode, app: app.app, ...(clicks.length ? { clicks } : {}) };
              }
            }
            clicks.push(trace);
            if (trace.rung !== "event") {
              const end = l.op === "drag" ? l.to : l.op === "path" ? (l.points[l.points.length - 1] as Point) : d.at;
              if ("x" in input) pointer.last = end;
              const words = trace.pressed ?? trace.element;
              ctx.show({ phase: "done", kind, label: trace.rung === "accessibility" ? `${trace.action === "focus" ? "focus" : "press"} ${words?.slice(0, 40) ?? ""}`.trim() : label(l), ...("x" in input ? { at: l.op === "path" ? end : d.at } : {}) });
              ran++;
              continue;
            }
            if (l.op === "click" || l.op === "double" || l.op === "right") l = { ...l, at: d.at };
            await r.run(l);
            // Events by pid: no sign of delivery either.
            if (before && wid !== undefined) {
              const c = await climb(l, p, wid, before, trace, foundRole);
              if (c) {
                ctx.show({ phase: "failed", kind, label: label(l), at: p });
                return { ok: false, error: `${c.stop}. ${NO_GUESS}`, line: l.line, ran, mode, app: app.app, ...(clicks.length ? { clicks } : {}) };
              }
            }
            const shown = l.op === "path" ? l.points[l.points.length - 1] : "at" in l ? l.at : at;
            ctx.show({ phase: "done", kind, label: label(l), ...(shown ? { at: shown } : {}) });
            ran++;
            continue;
          } else ctx.show({ phase: "start", kind: kindOf(l), label: label(l), ...(at ? { at } : {}) });
          await r.run(l);
          const shownAt = l.op === "path" ? l.points[l.points.length - 1] : "at" in l ? l.at : at;
          ctx.show({ phase: "done", kind: kindOf(l), label: label(l), ...(shownAt ? { at: shownAt } : {}) });
          ran++;
        }
        if (!app) return { ok: true, ran, mode };
        const res = backgroundResult(app, parsed.lines, clicks, ran, mode, notes, skipped);
        return typed ? { ...res, typed: typedOut(typed) } : res;
      } catch (e) {
        if (current) ctx.show({ phase: e instanceof Cancelled ? "cancelled" : "failed", kind: kindOf(current), label: label(current) });
        if (e instanceof Cancelled) throw e;
        return { ok: false, error: e instanceof Error ? e.message : String(e), line: current?.line ?? 0, ran };
      } finally {
        r.release();
        if (!ctx.signal.aborted) ctx.wantScreenshot();
        ctx.log(`computer: ${ran}/${parsed.lines.length} lines, ${mode}${app ? ` to ${app.app}` : ""}`);
      }
        })();
      } finally {
        // Put back what was in front, also on an error or a cancel; held until its picture is drawn when the lines ran.
        if (front?.open) await front.end(out !== undefined && !ctx.signal.aborted);
        if (auto?.open) await auto.end(out !== undefined && !ctx.signal.aborted);
      }
      const held = front?.done ?? auto?.done;
      return held ? withFront(out, held, front?.done ? front.prev : (auto?.prev ?? "")) : out;
    },
  };
}
