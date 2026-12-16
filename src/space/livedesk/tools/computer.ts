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
 * In the background every pointer line (click, double, right, drag, scroll) goes down the delivery ladder
 * (docs/livedesk.md#the-click-ladder), one rung per line, and the result says which rung (`rung`, and each
 * line's in `clicks` with how long it took):
 *   1. `accessibility` (`DeskHost.axPressAt`), plain clicks only: a native control at the point, or its
 *      nearest ancestor that can be pressed, is pressed (a text field focused), and no event is sent at
 *      all. Inside a web area the element is only located, and the click goes to its centre by rung 3.
 *   2. `event`: the input posted to the app's pid, where nothing can be pressed (a canvas, a custom view);
 *      a native app's double, right, drag, scroll, keys and text start here.
 *   3. `private` (`DeskHost.inputBy`): SkyLight's private post to the pid with focus-without-raise (and a
 *      decoy click before a click or a drag), which Chromium's renderer takes; a Chromium or Electron app's
 *      pointer lines start here (measured 2026-12-16: events by pid reach none of them).
 *   4. `borrow`: the person's real pointer for one line while they are not using it, put back after; no
 *      keys and no hover.
 * Keys and text go by pid (`event`) everywhere, Chromium too (measured: its page takes them); `from:
 * "private"` sends them by the private rung instead. A hover (`move`) reaches no Chromium page in the
 * background by any rung (measured), so it is not sent there and the result says so.
 * A rung that cannot run here (off, not on this macOS) passes to the next; one that delivered ends the
 * line, as the helper cannot know whether it took: the session's `screen` field in the result says
 * (docs/livedesk.md#did-the-screen-change), and after no visible change the model may send the same click
 * again from a later rung (`from`). A click line may carry the name of what it clicks
 * (`click 470 175 "Show 70 posts"`): the element of that name nearest the point is clicked at its centre,
 * and when none is near the click is refused once, saying what is at the point.
 * System shortcuts (`SYSTEM_CHORDS`: Spotlight, the app switcher, Mission Control, Show Desktop…) are
 * the system's, not an app's: sent to one app by pid they do nothing and the result would say ok. So in
 * the background a batch with one is refused before anything is sent, naming the `desk` action that does
 * it when there is one (docs/livedesk.md#two-pointers). Media, volume and brightness keys have no name
 * here at all (`SYSTEM_KEYS`): the parser says they are not supported.
 */
import { AxError, Cancelled, type ActionKind, type AxFound, type AxPressed, type ClickRung, type DeskHost, type DeskInput, type DeskOp, type InputMode, type InputTarget, type RoadInput, type Tool, type ToolContext } from "../types.ts";
import { argResult, optStr, sleep } from "./args.ts";
import { checkFocus, checkFocusIn, checkFront, isDenied, NO_GUESS, offLimits } from "./guard.ts";
import { type DeskTarget, setTarget, targetOf } from "./open.ts";

export type KeySpec = { code: string; key: string };
export type Chord = { mods: KeySpec[]; key: KeySpec; text: string };
type Point = { x: number; y: number };

export type Command =
  | { op: "click" | "double" | "right"; at: Point; /** What it clicks, as the screen names it. */ name?: string }
  | { op: "move"; at: Point }
  | { op: "drag"; from: Point; to: Point }
  | { op: "scroll"; at: Point; dx: number; dy: number }
  | { op: "type"; text: string }
  | { op: "key"; chords: Chord[] }
  | { op: "wait"; ms: number };

export type Line = Command & { line: number };

export type Parsed = { ok: true; lines: Line[] } | { ok: false; error: string; line: number };

const MAX_LINES = 50;
const MAX_TEXT = 2000;
const MAX_WAIT = 5000;
const MAX_SCROLL = 5000;
const MAX_NAME = 200;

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
  plus: { code: "Equal", key: "+" },
};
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
  const named = NAMED[name.toLowerCase()];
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
  if (SYSTEM_KEYS.has(keyName.toLowerCase())) return `"${keyName}" is a system key (media, volume, brightness, Mission Control…): no tool here presses it; tell the person plainly that it is not supported and that they can press it themself`;
  const k = keyOf(keyName);
  if (!k) return `unknown key "${keyName}"`;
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
    case "scroll": {
      if (words.length !== 4) return `scroll: expected x y dx dy`;
      const p = points(words.slice(0, 2), 1);
      if (typeof p === "string") return `scroll: ${p}`;
      const dx = num(words[2]);
      const dy = num(words[3]);
      if (dx === null || dy === null) return "scroll: dx and dy must be numbers";
      if (Math.abs(dx) > MAX_SCROLL || Math.abs(dy) > MAX_SCROLL) return `scroll: dx and dy are at most ${MAX_SCROLL}`;
      return { op, at: p[0] as Point, dx, dy };
    }
    case "type": {
      if (!rest.startsWith('"')) return 'type: the text must be a JSON string in double quotes, like type "hello\\n"';
      let text: unknown;
      try {
        text = JSON.parse(rest);
      } catch {
        return "type: not a valid JSON string (escape quotes as \\\" and backslashes as \\\\)";
      }
      if (typeof text !== "string") return "type: not a JSON string";
      if (text === "") return "type: empty text";
      if (text.length > MAX_TEXT) return `type: at most ${MAX_TEXT} characters a line`;
      return { op, text };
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
      return `unknown command "${op}" (click, double, right, move, drag, scroll, type, key, wait)`;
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
export type Timing = { steps: number; stepMs: number; pressMs: number; lineMs: number };
export const HUMAN: Timing = { steps: 4, stepMs: 30, pressMs: 40, lineMs: 80 };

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
      return "drag";
    case "scroll":
      return c.dy > 0 ? "scroll down" : c.dy < 0 ? "scroll up" : "scroll";
    // Never the text itself: the overlay may be seen by others, and the text may be private.
    case "type":
      return `type ${[...c.text].length} character${[...c.text].length === 1 ? "" : "s"}`;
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
Commands: click x y "name" | double x y "name" | right x y "name" | move x y | drag x1 y1 x2 y2 | scroll x y dx dy (pixels, dy > 0 scrolls down) | type "text" (a JSON string: \\n is Enter, \\" a quote) | key cmd+shift+s (modifiers cmd ctrl alt shift; keys enter tab esc space backspace delete up down left right home end pageup pagedown f1-f12 or one character; several chords separated by spaces) | wait ms (at most 5000).
Always give the name of what you click as the screen shows it, a JSON string after the point (click 470 175 "Show 70 posts"): the click goes to the centre of the element of that name nearest the point, and is refused once when none is near; leave it out only for what has no name (a spot on a canvas). In a browser or an Electron app, click straight from the screenshot this way (no ui_snapshot first) and scroll with scroll x y dx dy at the place to scroll. Each pointer line is delivered one way at a time and the result says which (rung): a native button by accessibility, a browser's page by the browser's own route, else as a mouse event; when the result says screen: no visible change, it names the next way to try with from. A hover (move) does not reach a browser's page in the background. System shortcuts (cmd+space, cmd+tab, ctrl+arrows, F11, cmd+shift+4…) are the system's, not the app's: they are refused; to show the desktop or switch, hide or minimise apps use desk. In a native app prefer ui_act when the element has a ref. The result says whether the screen changed, and a sharp screenshot follows the batch (some apps ignore input they get in the background). Example:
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
  action?: AxPressed["action"];
  /** The element the click went to the centre of (by its name, or located in a web area). */
  element?: string;
  /** The borrowed pointer was put back where the person left it. */
  restored?: boolean;
  /** Why the rungs before this one did not deliver it. */
  why?: string;
};

/** The rung after `r`, for a line that did not take; none after borrowing the pointer (and none for keys after private). */
const NEXT_RUNG: Partial<Record<ClickRung, "private" | "borrow">> = { accessibility: "private", event: "private", private: "borrow" };

/** Pointer lines the ladder's later rungs carry. */
type LadderOp = "click" | "double" | "right" | "drag" | "scroll";
const LADDER_OPS: ReadonlySet<string> = new Set<LadderOp>(["click", "double", "right", "drag", "scroll"]);

/** A line as the later rungs carry it (`DeskHost.inputBy`); none for a move or a wait. */
export function roadInputOf(l: Command): RoadInput | undefined {
  switch (l.op) {
    case "click":
      return { kind: "click", x: l.at.x, y: l.at.y };
    case "double":
      return { kind: "click", x: l.at.x, y: l.at.y, count: 2 };
    case "right":
      return { kind: "click", x: l.at.x, y: l.at.y, button: "right" };
    case "drag":
      return { kind: "drag", x: l.from.x, y: l.from.y, x2: l.to.x, y2: l.to.y };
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
    if (r.pressed.box) at = centre(r.pressed.box);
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
      if (road === "borrow" && code === "BUSY") return { stop: `${what}: ${errText(e)}. Wait until the person stops, then send the line again with from: "borrow", or use ui_snapshot and ui_act` };
      if (code === "COVERED") return { stop: `${what}: ${errText(e)}` };
      passed.push(`${road}: ${errText(e)}`);
    }
  }
  return { trace: { rung: "event", ...(element ? { element } : {}), why: passed.join("; ").slice(0, 300) }, at };
}

/**
 * The point of a click that names what it clicks: the centre of the element of that name nearest `p`.
 * `refuse`: none is near and this exact click was not refused before (it is refused once: sent again as it
 * is, it goes to the point given). `note`: the name could not be looked up, the point given is used.
 */
async function byName(host: DeskHost, app: App, p: Point, name: string, refused: Set<string>): Promise<{ at: Point; found?: AxFound; note?: string } | { refuse: string }> {
  if (!host.ax) return { at: p, note: "the name was not looked up (the accessibility tree cannot be read here): clicked at the point given" };
  try {
    const f = await host.axFindNamed(app.pid, p.x, p.y, name);
    return { at: f.box ? centre(f.box) : p, found: f };
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    if (!(e instanceof AxError) || e.code !== "NOT_FOUND") return { at: p, note: `the name could not be looked up (${errText(e).slice(0, 120)}): clicked at the point given` };
    const key = `${app.pid} ${grid(p)} ${name.toLowerCase()}`;
    if (refused.has(key)) return { at: p, note: `no element named ${JSON.stringify(name)} is near there; clicked at the point given, as it was sent again` };
    refused.add(key);
    // The model went quiet after a refusal that named the far match's point (2026-12-16): the line to send is spelled out.
    const far = /elsewhere, at (\d+) (\d+)/.exec(errText(e));
    const resend = far ? ` If that is the one you mean, send the batch again from this line with the point ${far[1]} ${far[2]} and the same name.` : "";
    return { refuse: `${errText(e)}. Nothing was clicked, nor the lines after it.${resend} Else look at the screenshot again and give the name the screen shows at the point you mean; the same line sent again clicks the point as given` };
  }
}

/** The grid point of a fraction, as the model wrote it. */
const grid = (p: Point) => `${Math.round(p.x * 1000)} ${Math.round(p.y * 1000)}`;

export type App = { app: string; bundle?: string; pid: number };

/**
 * Which app background input goes to (docs/livedesk.md#two-pointers): the app named, which becomes the
 * request's target; else the request's target; else, when the request has named none yet, the app in
 * front, which the result then names (`front`). A string is the error for the model.
 */
async function targetApp(host: DeskHost, named: string | undefined, target: DeskTarget, request: number | undefined, denyApps: string[]): Promise<(App & { front?: true }) | string> {
  let app: (App & { front?: true }) | undefined;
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
        return `${named} could not be found: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (!isDenied(app, denyApps)) setTarget(target, request, app);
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
export async function landsOn(host: DeskHost, app: App, p: Point): Promise<string | null> {
  let w: Awaited<ReturnType<DeskHost["windowAt"]>>;
  try {
    w = await host.windowAt(p.x, p.y);
  } catch (e) {
    return `the window at ${grid(p)} could not be told (${e instanceof Error ? e.message : String(e)}), so nothing was sent`;
  }
  if (w && w.pid === app.pid) return null;
  const there = w ? `${w.app}'s window is on top there` : "no window is there";
  return `${app.app} has no visible window at ${grid(p)} (${there}), so nothing was sent: input in the background lands only on the app's own window where the screen shows it, and its window may be on another desktop, covered or minimised. Bring it forward with desk activate ${JSON.stringify(app.app)} first, then look at the screenshot; or use ui_act on that app`;
}

/** Said first in a result whose input went to the app in front because the request had named no app. */
export const frontNamed = (app: string) =>
  `to ${app}, the app in front: no app was named in this request. If the person meant another app, this went to the wrong one: say so, and name the app (computer with app, open_app or desk activate) from now on`;

/** What a background batch tells the model: which rung each click took, and what to look at. */
function backgroundResult(app: App & { front?: true }, lines: Line[], clicks: ClickTrace[], ran: number, mode: InputMode, notes: string[]): Record<string, unknown> {
  const delivered = (l: Line) => clicks.some((c) => c.line === l.line && c.rung !== "event");
  // Lines that went as events by pid: everything but moves, waits and the clicks a rung other than events delivered.
  const evented = lines.filter((l) => l.op !== "move" && l.op !== "wait" && !delivered(l));
  const verb = (c: ClickTrace) => (c.op === "double" ? "double-clicked" : c.op === "right" ? "right-clicked" : c.op === "drag" ? "dragged" : c.op === "scroll" ? "scrolled" : c.op === "type" ? "typed" : c.op === "key" ? "pressed the keys" : "clicked");
  const said = clicks.map((c) => {
    if (c.rung === "accessibility") return `${c.action === "focus" ? "focused" : "pressed"} ${c.pressed} by accessibility (no event, no pointer moved)`;
    const what = c.element ? ` on ${c.element}` : "";
    if (c.rung === "private") return `${verb(c)}${what} through the private route to ${app.app} alone (no pointer moved)`;
    if (c.rung === "borrow") return `${verb(c)}${what} with the person's pointer, borrowed while they were not using it${c.restored === false ? " (they moved it meanwhile, so it was left there)" : " and put back"}`;
    return "";
  }).filter(Boolean);
  const last = clicks[clicks.length - 1];
  const next = last ? NEXT_RUNG[last.rung] : undefined;
  const keysLast = last?.op === "type" || last?.op === "key";
  const retry = next && !(keysLast && next === "borrow") ? ` If screen says no visible change, send the same line again with from: "${next}" (the next way of delivering it), once.` : "";
  const check = evented.length
    ? `${said.length ? `${said.join("; ")}; the rest was ` : ""}sent to ${app.app} alone as events; whether it took shows in this result's screen (else on the screenshot): an app that ignores input it gets in the background shows no change.${retry} Then use ui_snapshot and ui_act, or tell the person plainly that it did not take. ${NO_GUESS}`
    : `${said.join("; ")}. Whether it took shows in this result's screen (else on the screenshot): look before you say it is done.${retry}`;
  // Pointer lines posted to a Chromium or Electron app's pid: known not to reach its web content.
  const postedClicks = evented.some((l) => LADDER_OPS.has(l.op));
  return {
    ok: true,
    ran,
    mode,
    app: app.app,
    ...(app.front ? { sentTo: frontNamed(app.app) } : {}),
    ...(last ? { rung: last.rung } : {}),
    ...(clicks.length ? { clicks } : {}),
    check,
    ...(notes.length ? { notes } : {}),
    ...(isChromium(app.bundle) && postedClicks
      ? {
          warning: `${app.app} is a Chromium or Electron app: a click sent to it as an event in the background is known not to reach its web content, so this one most likely did not take. Do not send it again as it was: call ui_snapshot with app "${app.app}" (its page is in the tree) and ui_act press on the element's ref. Tell the person to click it themself only if that fails too`,
        }
      : {}),
  };
}

/**
 * The tool, with the pointer's last position kept across its runs (so the next move glides from there).
 * `foreground`: the person allowed taking their pointer and keyboard (SPACE_LIVEDESK_FOREGROUND), on the
 * model's explicit ask, or always on a machine with no background input. `target`: the request's target
 * app, shared with `open_app`. `ladder`: which of the click ladder's later rungs may run (default both).
 */
export function computerTool(denyApps: string[], timing: Timing = HUMAN, o: { foreground?: boolean; target?: DeskTarget; ladder?: Partial<Ladder> } = {}): Tool {
  const pointer: { last: Point | null } = { last: null };
  const target = o.target ?? {};
  const allowed = o.foreground === true;
  const ladder: Ladder = { private: o.ladder?.private !== false, borrow: o.ladder?.borrow !== false };
  // Named clicks refused once (nothing of that name near the point): sent again as they were, they go.
  const refused = new Set<string>();
  return {
    decl: {
      name: "computer",
      description: DESCRIPTION + (allowed ? FOREGROUND_NOTE : ""),
      parameters: {
        type: "object",
        properties: {
          commands: { type: "string", description: "The command lines, separated by newlines." },
          app: { type: "string", description: "The app the input is for (its name or bundle id); default the app this request named, opened or activated (open_app, desk activate, ui_snapshot with app), else the app in front. Always give it." },
          from: { type: "string", enum: ["private", "borrow"], description: 'Background clicks only: start the click at a later way of delivering it, when the result said so because the last one did not take ("private", then "borrow"). Default: the first that fits the app.' },
          ...(allowed ? { foreground: { type: "boolean", description: "Use the real pointer and keyboard (the person allowed it). Default false: the background." } } : {}),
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
      if (!ctx.host.input) return { ok: false, error: "input is not allowed on this machine; tell the person what to do instead", line: first };
      let named: string | undefined;
      let from: "private" | "borrow" | undefined;
      try {
        named = optStr(args, "app", 200)?.trim() || undefined;
        const f = optStr(args, "from", 20)?.trim();
        if (f !== undefined && f !== "" && f !== "private" && f !== "borrow") return { ok: false, error: `"from" is "private" or "borrow", not "${f}"`, line: first };
        from = f === "private" || f === "borrow" ? f : undefined;
      } catch (e) {
        return { ...argResult(e), line: first };
      }
      const asked = args.foreground === true || args.foreground === "true";
      const background = ctx.host.targetedInput === true;
      if (asked && !allowed) return { ok: false, error: foregroundRefused, line: first };
      if (!asked && !background && !allowed) return { ok: false, error: noBackground, line: first };
      const mode: InputMode = asked || !background ? "foreground" : "background";
      let app: (App & { front?: true }) | undefined;
      if (mode === "background") {
        // A system shortcut posted to one app does nothing, yet would answer ok: refused before anything is sent.
        for (const l of parsed.lines) {
          if (l.op !== "key") continue;
          for (const c of l.chords) {
            const sys = systemChord(c);
            if (sys) return systemRefusal(c, sys, l.line);
          }
        }
        const t = await targetApp(ctx.host, named, target, ctx.request, denyApps);
        if (typeof t === "string") return { ok: false, error: t, line: first };
        app = t;
      }
      if (ctx.signal.aborted) throw new Cancelled();
      ctx.inputMode?.(mode);
      // Only moves and waits: the assistant's pointer went somewhere, nothing in the app changed.
      if (!parsed.lines.some((l) => l.op !== "move" && l.op !== "wait")) ctx.effect?.("none");

      const r = new Runner(ctx.host, ctx.signal, timing, pointer, app ? { pid: app.pid } : undefined);
      const clicks: ClickTrace[] = [];
      const notes: string[] = [];
      // A Chromium or Electron app: events by pid do not reach its page, and its page is no place to press.
      const chromium = !!app && (isChromium(app.bundle) || (!app.bundle && isChromiumName(app.app)));
      const start = from ?? (chromium ? "private" : "accessibility");
      let hoverNoted = false;
      let ran = 0;
      let current: Line | undefined;
      try {
        for (const [i, line] of parsed.lines.entries()) {
          let l = line;
          current = l;
          if (ctx.signal.aborted) throw new Cancelled();
          if (i > 0) await r.pause();
          let element: string | undefined;
          if (app) {
            // A click that names what it clicks goes to that element's centre, not where the eye put it.
            if ((l.op === "click" || l.op === "double" || l.op === "right") && l.name) {
              const b = await byName(ctx.host, app, l.at, l.name, refused);
              if ("refuse" in b) {
                // Nothing of that name is visible: most often because the app's window is not on screen there at all.
                const miss = await landsOn(ctx.host, app, l.at);
                return { ok: false, error: miss ?? b.refuse, line: l.line, ran, mode, app: app.app, ...(clicks.length ? { clicks } : {}) };
              }
              if (b.note) notes.push(`line ${l.line}: ${b.note}`);
              if (b.found) element = pressedWords(b.found);
              l = { ...l, at: b.at };
            }
            // Background: the target was checked against the deny list once; each pointer line must land on its window.
            const points = l.op === "drag" ? [l.from, l.to] : "at" in l ? [l.at] : [];
            for (const p of points) {
              const miss = await landsOn(ctx.host, app, p);
              if (miss) return { ok: false, error: miss, line: l.line, ran, mode, app: app.app };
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
          const at = l.op === "drag" ? l.from : "at" in l ? l.at : undefined;
          if (app && l.op === "move" && chromium) {
            // Measured 2026-12-16: no rung makes a Chromium page see a hover in the background; nothing is sent.
            pointer.last = l.at;
            ctx.show({ phase: "done", kind: "pointer", label: label(l), at: l.at });
            if (!hoverNoted) notes.push(`line ${l.line}: a hover does not reach ${app.app}'s page in the background, so the move only showed your pointer; what opens on hover will not open. Click instead, or ask the person`);
            hoverNoted = true;
            ran++;
            continue;
          }
          // Keys and text by the private rung only when asked (the borrowed pointer carries none: they go by pid then).
          const keysByRoad = (l.op === "type" || l.op === "key") && from === "private";
          // A native app's double, right, drag and scroll go by pid first (from moves them up the ladder).
          if (app && ((LADDER_OPS.has(l.op) && (l.op === "click" || start !== "accessibility")) || keysByRoad)) {
            // Down the ladder, one rung delivers the line (docs/livedesk.md#the-click-ladder).
            const input = roadInputOf(l) as RoadInput;
            const p = "x" in input ? { x: input.x, y: input.y } : (pointer.last ?? { x: 0.5, y: 0.5 });
            const kind = kindOf(l);
            ctx.show({ phase: "start", kind, label: label(l), ...("x" in input ? { at: p } : {}) });
            const d = await deliver(ctx.host, app, p, input, start, ladder);
            if ("stop" in d) {
              ctx.show({ phase: "failed", kind, label: label(l), ...("x" in input ? { at: p } : {}) });
              return { ok: false, error: `${d.stop}. ${NO_GUESS}`, line: l.line, ran, mode, app: app.app, ...(clicks.length ? { clicks } : {}) };
            }
            const trace: ClickTrace = { line: l.line, ...(l.op !== "click" ? { op: l.op as NonNullable<ClickTrace["op"]> } : {}), ...d.trace, ...(element && !d.trace.element ? { element } : {}) };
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
            clicks.push(trace);
            if (trace.rung !== "event") {
              if ("x" in input) pointer.last = l.op === "drag" ? l.to : d.at;
              const words = trace.pressed ?? trace.element;
              ctx.show({ phase: "done", kind, label: trace.rung === "accessibility" ? `${trace.action === "focus" ? "focus" : "press"} ${words?.slice(0, 40) ?? ""}`.trim() : label(l), ...("x" in input ? { at: d.at } : {}) });
              ran++;
              continue;
            }
            if (l.op === "click" || l.op === "double" || l.op === "right") l = { ...l, at: d.at };
          } else ctx.show({ phase: "start", kind: kindOf(l), label: label(l), ...(at ? { at } : {}) });
          await r.run(l);
          ctx.show({ phase: "done", kind: kindOf(l), label: label(l), ...("at" in l ? { at: l.at } : at ? { at } : {}) });
          ran++;
        }
        if (!app) return { ok: true, ran, mode };
        return backgroundResult(app, parsed.lines, clicks, ran, mode, notes);
      } catch (e) {
        if (current) ctx.show({ phase: e instanceof Cancelled ? "cancelled" : "failed", kind: kindOf(current), label: label(current) });
        if (e instanceof Cancelled) throw e;
        return { ok: false, error: e instanceof Error ? e.message : String(e), line: current?.line ?? 0, ran };
      } finally {
        r.release();
        if (!ctx.signal.aborted) ctx.wantScreenshot();
        ctx.log(`computer: ${ran}/${parsed.lines.length} lines, ${mode}${app ? ` to ${app.app}` : ""}`);
      }
    },
  };
}
