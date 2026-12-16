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
 * System shortcuts (`SYSTEM_CHORDS`: Spotlight, the app switcher, Mission Control, Show Desktop…) are
 * the system's, not an app's: sent to one app by pid they do nothing and the result would say ok. So in
 * the background a batch with one is refused before anything is sent, naming the `desk` action that does
 * it when there is one (docs/livedesk.md#two-pointers). Media, volume and brightness keys have no name
 * here at all (`SYSTEM_KEYS`): the parser says they are not supported.
 */
import { Cancelled, type ActionKind, type DeskHost, type DeskInput, type DeskOp, type InputMode, type InputTarget, type Tool, type ToolContext } from "../types.ts";
import { argResult, optStr, sleep } from "./args.ts";
import { checkFocus, checkFocusIn, checkFront, isDenied, NO_GUESS, offLimits } from "./guard.ts";
import type { DeskTarget } from "./open.ts";

export type KeySpec = { code: string; key: string };
export type Chord = { mods: KeySpec[]; key: KeySpec; text: string };
type Point = { x: number; y: number };

export type Command =
  | { op: "click" | "double" | "right" | "move"; at: Point }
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
    case "right":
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

function label(c: Command): string {
  switch (c.op) {
    case "click":
      return "click";
    case "double":
      return "double-click";
    case "right":
      return "right-click";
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

const DESCRIPTION = `Mouse and keyboard input for one app, in the background: it goes to that app alone (app, else the app open_app opened, else the app in front), the person's own pointer does not move and their keyboard stays theirs. One command a line, run in order; coordinates are on a 0 to 1000 grid of the whole screen as the screenshot shows it (0 0 top left, 1000 1000 bottom right), and a pointer line must land on that app's own window where it is visible.
Commands: click x y | double x y | right x y | move x y | drag x1 y1 x2 y2 | scroll x y dx dy (pixels, dy > 0 scrolls down) | type "text" (a JSON string: \\n is Enter, \\" a quote) | key cmd+shift+s (modifiers cmd ctrl alt shift; keys enter tab esc space backspace delete up down left right home end pageup pagedown f1-f12 or one character; several chords separated by spaces) | wait ms (at most 5000).
System shortcuts (cmd+space, cmd+tab, ctrl+arrows, F11, cmd+shift+4…) are the system's, not the app's: they are refused; to show the desktop or switch, hide or minimise apps use desk. Prefer ui_act when the element has a ref. A sharp screenshot follows the batch: check that it took effect (some apps ignore input they get in the background). Example:
click 500 40
type "weather in Seoul\\n"
wait 800`;

/** With the person's leave (SPACE_LIVEDESK_FOREGROUND), the model may ask for the real pointer and keyboard. */
const FOREGROUND_NOTE = `
foreground: true uses the real pointer and keyboard instead (the person allowed it): the pointer moves and the app comes forward. Only when the background could not do it.`;

/** Chromium and Electron apps known to drop clicks posted to them in the background (their web content does). */
const CHROMIUM_BUNDLES = ["com.google.chrome", "org.chromium.chromium", "com.microsoft.edgemac", "com.brave.browser", "com.vivaldi.vivaldi", "company.thebrowser.browser", "com.operasoftware.opera", "com.tinyspeck.slackmacgap", "com.microsoft.vscode", "com.hnc.discord", "notion.id", "com.electron."];
const isChromium = (bundle?: string) => !!bundle && CHROMIUM_BUNDLES.some((b) => bundle.toLowerCase().startsWith(b));

const foregroundRefused =
  "taking the person's pointer and keyboard is not allowed here (SPACE_LIVEDESK_FOREGROUND is off). Do it in the background (ui_act, or computer without foreground), or ask the person to do this step or to allow taking the pointer";
const noBackground =
  "this machine cannot send input to one app in the background, and taking the person's pointer and keyboard is not allowed (SPACE_LIVEDESK_FOREGROUND is off). Use ui_snapshot and ui_act, or tell the person what to do";

/** The grid point of a fraction, as the model wrote it. */
const grid = (p: Point) => `${Math.round(p.x * 1000)} ${Math.round(p.y * 1000)}`;

type App = { app: string; bundle?: string; pid: number };

/** Which app background input goes to; a string is the error for the model. */
async function targetApp(host: DeskHost, named: string | undefined, target: DeskTarget, denyApps: string[]): Promise<App | string> {
  let app: App | undefined;
  if (named) {
    if (isDenied({ app: named }, denyApps)) return offLimits(named);
    const want = named.toLowerCase();
    const cur = target.current;
    if (cur && (cur.app.toLowerCase() === want || cur.bundle?.toLowerCase() === want)) app = cur;
    else {
      try {
        const o = await host.openApp(named);
        app = { app: o.app, ...(o.bundle ? { bundle: o.bundle } : {}), pid: o.pid };
      } catch (e) {
        return `${named} could not be found: ${e instanceof Error ? e.message : String(e)}`;
      }
      target.current = app;
    }
  } else if (target.current) {
    app = target.current;
  } else {
    try {
      const f = await host.frontmostApp();
      if (!f.pid) return 'the app in front did not say its process: name the app (app: "TextEdit") or call open_app first';
      app = { app: f.app, ...(f.bundle ? { bundle: f.bundle } : {}), pid: f.pid };
    } catch (e) {
      return `the system could not tell which app is in front (${e instanceof Error ? e.message : String(e)}): name the app (app: "TextEdit") or call open_app first`;
    }
  }
  return isDenied(app, denyApps) ? offLimits(app.app) : app;
}

/** Null when a pointer line at `p` lands on the target's own window, else the error for the model. */
async function landsOn(host: DeskHost, app: App, p: Point): Promise<string | null> {
  let w: Awaited<ReturnType<DeskHost["windowAt"]>>;
  try {
    w = await host.windowAt(p.x, p.y);
  } catch (e) {
    return `the window at ${grid(p)} could not be told (${e instanceof Error ? e.message : String(e)}), so nothing was sent`;
  }
  if (w && w.pid === app.pid) return null;
  const there = w ? `${w.app}'s window is on top there` : "no window is there";
  return `${app.app} has no visible window at ${grid(p)} (${there}), so nothing was sent: input in the background lands only on the app's own window where the screen shows it. Use ui_act on that app, or ask the person to bring its window up`;
}

/**
 * The tool, with the pointer's last position kept across its runs (so the next move glides from there).
 * `foreground`: the person allowed taking their pointer and keyboard (SPACE_LIVEDESK_FOREGROUND), on the
 * model's explicit ask, or always on a machine with no background input. `target`: the session's target
 * app, shared with `open_app`.
 */
export function computerTool(denyApps: string[], timing: Timing = HUMAN, o: { foreground?: boolean; target?: DeskTarget } = {}): Tool {
  const pointer: { last: Point | null } = { last: null };
  const target = o.target ?? {};
  const allowed = o.foreground === true;
  return {
    decl: {
      name: "computer",
      description: DESCRIPTION + (allowed ? FOREGROUND_NOTE : ""),
      parameters: {
        type: "object",
        properties: {
          commands: { type: "string", description: "The command lines, separated by newlines." },
          app: { type: "string", description: "The app the input is for (its name or bundle id); default the app open_app opened, else the app in front." },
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
      try {
        named = optStr(args, "app", 200)?.trim() || undefined;
      } catch (e) {
        return { ...argResult(e), line: first };
      }
      const asked = args.foreground === true || args.foreground === "true";
      const background = ctx.host.targetedInput === true;
      if (asked && !allowed) return { ok: false, error: foregroundRefused, line: first };
      if (!asked && !background && !allowed) return { ok: false, error: noBackground, line: first };
      const mode: InputMode = asked || !background ? "foreground" : "background";
      let app: App | undefined;
      if (mode === "background") {
        // A system shortcut posted to one app does nothing, yet would answer ok: refused before anything is sent.
        for (const l of parsed.lines) {
          if (l.op !== "key") continue;
          for (const c of l.chords) {
            const sys = systemChord(c);
            if (sys) return systemRefusal(c, sys, l.line);
          }
        }
        const t = await targetApp(ctx.host, named, target, denyApps);
        if (typeof t === "string") return { ok: false, error: t, line: first };
        app = t;
      }
      if (ctx.signal.aborted) throw new Cancelled();
      ctx.inputMode?.(mode);
      // Only moves and waits: the assistant's pointer went somewhere, nothing in the app changed.
      if (!parsed.lines.some((l) => l.op !== "move" && l.op !== "wait")) ctx.effect?.("none");

      const r = new Runner(ctx.host, ctx.signal, timing, pointer, app ? { pid: app.pid } : undefined);
      let ran = 0;
      let current: Line | undefined;
      try {
        for (const [i, l] of parsed.lines.entries()) {
          current = l;
          if (ctx.signal.aborted) throw new Cancelled();
          if (i > 0) await r.pause();
          if (app) {
            // Background: the target was checked against the deny list once; each pointer line must land on its window.
            const points = l.op === "drag" ? [l.from, l.to] : "at" in l ? [l.at] : [];
            for (const p of points) {
              const miss = await landsOn(ctx.host, app, p);
              if (miss) return { ok: false, error: miss, line: l.line, ran, mode, app: app.app };
            }
            if (l.op === "type") {
              const refused = await checkFocusIn(ctx.host, app.pid);
              if (refused) return { ok: false, error: refused, line: l.line, ran, mode, app: app.app };
            }
          } else {
            // Checked before every line that sends input: a click may have brought a denied app forward.
            if (l.op !== "wait") {
              const denied = await checkFront(ctx.host, denyApps);
              if (denied) return { ok: false, error: denied, line: l.line, ran };
            }
            if (l.op === "type") {
              const refused = await checkFocus(ctx.host);
              if (refused) return { ok: false, error: refused, line: l.line, ran };
            }
          }
          if (ctx.signal.aborted) throw new Cancelled();
          const at = l.op === "drag" ? l.from : "at" in l ? l.at : undefined;
          ctx.show({ phase: "start", kind: kindOf(l), label: label(l), ...(at ? { at } : {}) });
          await r.run(l);
          ctx.show({ phase: "done", kind: kindOf(l), label: label(l), ...(at ? { at } : {}) });
          ran++;
        }
        if (!app) return { ok: true, ran, mode };
        return {
          ok: true,
          ran,
          mode,
          app: app.app,
          check: `sent to ${app.app} alone; whether it took shows only on the screenshot: an app that ignores input it gets in the background shows no change. Then use ui_act, or tell the person plainly that it did not take and that they can do it themself. ${NO_GUESS}`,
          ...(isChromium(app.bundle) && parsed.lines.some((l) => l.op === "click" || l.op === "double" || l.op === "right" || l.op === "drag")
            ? { warning: `${app.app} is a Chromium or Electron app: its web content is known to ignore clicks sent in the background. Keys usually work; prefer ui_act` }
            : {}),
        };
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
