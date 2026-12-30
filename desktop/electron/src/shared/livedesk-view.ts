/**
 * What the Live Desk overlay draws (docs/electron-desktop.md#live-desk), as a reducer over the
 * Server's messages (src/space/livedesk/types.ts `ServerMessage`) and the client's own notices.
 * Pure and clocked by the caller: the page (src/renderer/livedesk/overlay.tsx) feeds each message
 * with `Date.now()` and draws `DeskView` again on a timer while something moves; the tests feed it
 * a made-up clock.
 *
 * - The state pill: connecting, listening, thinking, speaking, acting, paused.
 * - Captions: the assistant's line streaming in, the person's last line above it; each caption
 *   carries the whole line so far and replaces it; each fades `CAPTION_HOLD_MS` after its `final`.
 * - Actions: a pointer that glides to `at` (a ring when its `kind` is a click), a box outline,
 *   the label; gone on done, cancelled or failed.
 * - Notes typed out at `NOTE_RATE` characters a second; a note replaced types only what was added.
 * - A confirm card until the Server's `confirm.done` (or the client's own answer), an action starts,
 *   or 31 s have passed (a backstop for a `confirm.done` that never came). Not on `acting`: the
 *   confirm runs in the serial lane, so the state is `acting` while it waits.
 */
import type { ActionEvent, ServerMessage, SessionState } from "./livedesk.ts";
import type { Platform } from "./platform.ts";

/** A caption stays this long after its line ended, then fades. */
export const CAPTION_HOLD_MS = 4000;
/** Notes type out at about this many characters a second. */
export const NOTE_RATE = 30;
/** The Server gives up on a confirm after 30 s (ToolContext.confirm); the card goes a moment later. */
export const CONFIRM_MS = 31_000;
/** A notice (an error, a word from the client) stays this long. */
export const NOTICE_MS = 6000;

export type Caption = { text: string; final: boolean; /** When the line ended (0 while it streams). */ endedAt: number };
export type DeskAction = { id: string; label: string; at?: { x: number; y: number }; box?: { x: number; y: number; w: number; h: number }; click: boolean; since: number };
export type DeskNote = { id: string; text: string; x?: number; y?: number; /** Characters already shown when `since` began. */ base: number; since: number };

export type DeskView = {
  state: SessionState;
  user: Caption | null;
  assistant: Caption | null;
  actions: DeskAction[];
  /** Where the drawn pointer stands (it glides from there to the next action's `at`). */
  pointer: { x: number; y: number } | null;
  /** The last click's ring: where and when. */
  ring: { x: number; y: number; at: number } | null;
  notes: DeskNote[];
  confirm: { id: string; question: string; since: number } | null;
  /** `code`: the Server's error code, which the page says in the client's language (`text` is then its detail). */
  notice: { text: string; tone: "info" | "warn"; at: number; code?: string; step?: number; ms?: number } | null;
  ended: { reason: string; at: number } | null;
};

/**
 * The client's own inputs beside the Server's: a word to show, a confirm answered here (the Server's
 * `confirm.done` with its id follows), a fresh start, nothing running (a notice alone, no pill).
 */
export type DeskInput = ServerMessage | { type: "notice"; text: string; tone: "info" | "warn" } | { type: "confirm.answered" } | { type: "reset" } | { type: "idle" };

export const emptyDesk = (): DeskView => ({ state: "connecting", user: null, assistant: null, actions: [], pointer: null, ring: null, notes: [], confirm: null, notice: null, ended: null });

/** The action clicks (a `computer` click line, or a press on an element): a ring is drawn where it lands. */
export const isClick = (a: Pick<ActionEvent, "kind" | "label">) => a.kind === "click" || (a.kind === "element" && /^press\b/.test(a.label));

const chars = (s: string) => Array.from(s);

/** How many characters (code points) two texts share at their start. */
export function commonPrefix(a: string, b: string): number {
  const x = chars(a);
  const y = chars(b);
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  return i;
}

/** How much of a note is shown at `now`: all of it with reduced motion. */
export function noteShown(n: DeskNote, now: number, reduced = false): string {
  const all = chars(n.text);
  if (reduced) return n.text;
  const count = Math.min(all.length, n.base + Math.max(0, Math.floor(((now - n.since) * NOTE_RATE) / 1000)));
  return all.slice(0, count).join("");
}

/** The note done typing at `now`. */
export const noteDone = (n: DeskNote, now: number) => chars(noteShown(n, now)).length >= chars(n.text).length;

/** A note given new text: what was already shown and is still the same stays, only the rest types out. */
export function replaceNote(n: DeskNote, text: string, now: number): DeskNote {
  const shown = chars(noteShown(n, now)).length;
  return { ...n, text, base: Math.min(shown, commonPrefix(n.text, text)), since: now };
}

/** A caption still on screen at `now` (a streaming one always). */
export const captionShown = (c: Caption | null, now: number) => !!c && !!c.text && (!c.final || now - c.endedAt < CAPTION_HOLD_MS);

export const confirmShown = (v: DeskView, now: number) => !!v.confirm && now - v.confirm.since < CONFIRM_MS;
export const noticeShown = (v: DeskView, now: number) => !!v.notice && now - v.notice.at < NOTICE_MS;

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** The line so far replaces the caption (types.ts `caption`); an empty one keeps what the line had. */
function caption(prev: Caption | null, text: string, final: boolean, now: number): Caption {
  const open = prev && !prev.final ? prev.text : "";
  return { text: text || open, final, endedAt: final ? now : 0 };
}

const endCaption = (c: Caption | null, now: number): Caption | null => (c && !c.final ? { ...c, final: true, endedAt: now } : c);

function action(v: DeskView, a: ActionEvent, now: number): DeskView {
  if (a.phase !== "start") return { ...v, actions: v.actions.filter((x) => x.id !== a.id) };
  const at = a.at ? { x: clamp01(a.at.x), y: clamp01(a.at.y) } : a.box ? { x: clamp01(a.box.x + a.box.w / 2), y: clamp01(a.box.y + a.box.h / 2) } : undefined;
  const click = !!at && isClick(a);
  const entry: DeskAction = { id: a.id, label: a.label, ...(a.at && at ? { at } : {}), ...(a.box ? { box: { x: clamp01(a.box.x), y: clamp01(a.box.y), w: clamp01(a.box.w), h: clamp01(a.box.h) } } : {}), click, since: now };
  return {
    ...v,
    actions: [...v.actions.filter((x) => x.id !== a.id), entry],
    ...(at && a.at ? { pointer: at } : {}),
    ...(click && at ? { ring: { ...at, at: now } } : {}),
    // An action means the question was answered (or given up on).
    confirm: null,
  };
}

/** The view after one input at `now`. */
export function reduceDesk(v: DeskView, m: DeskInput, now: number): DeskView {
  switch (m.type) {
    case "reset":
      return emptyDesk();
    case "idle":
      return { ...emptyDesk(), state: "ended" };
    case "notice":
      return { ...v, notice: { text: m.text, tone: m.tone, at: now } };
    case "confirm.answered":
      return { ...v, confirm: null };
    case "confirm.done":
      // Only the question it names: a newer one may already be on the card.
      return v.confirm && v.confirm.id !== m.id ? v : { ...v, confirm: null };
    case "ready":
      // The session is up: "starting…" has said what it had to.
      return { ...v, ended: null, notice: v.notice?.tone === "info" ? null : v.notice };
    case "state": {
      if (m.state === "ended") return { ...v, state: m.state, actions: [], confirm: null, ended: { reason: m.reason ?? "", at: now } };
      // Speaking over the model ends its line where it was.
      const assistant = m.state === "listening" || m.state === "thinking" ? endCaption(v.assistant, now) : v.assistant;
      // `acting` leaves a question on the card: the confirm runs in the serial lane, so it is `acting` while it waits.
      return { ...v, state: m.state, assistant };
    }
    case "caption":
      if (m.role === "user") {
        // The person speaks: the model's line so far is over.
        return { ...v, user: caption(v.user, m.text, m.final, now), assistant: endCaption(v.assistant, now) };
      }
      return { ...v, assistant: caption(v.assistant, m.text, m.final, now) };
    case "flush":
      return { ...v, assistant: endCaption(v.assistant, now) };
    case "action":
      return action(v, m, now);
    case "note": {
      const old = v.notes.find((n) => n.id === m.id);
      const pos = { ...(m.x !== undefined ? { x: clamp01(m.x) } : {}), ...(m.y !== undefined ? { y: clamp01(m.y) } : {}) };
      const next: DeskNote = old ? { ...replaceNote(old, m.text, now), ...pos } : { id: m.id, text: m.text, ...pos, base: 0, since: now };
      return { ...v, notes: old ? v.notes.map((n) => (n.id === m.id ? next : n)) : [...v.notes, next] };
    }
    case "notes.clear":
      return { ...v, notes: [] };
    case "confirm":
      return { ...v, confirm: { id: m.id, question: m.question, since: now } };
    case "error":
      return { ...v, notice: { text: m.message, tone: "warn", at: now, code: m.code } };
    case "operator":
      // The Operator's progress (docs/livedesk.md#the-operator): what it works on, its step, how it ended.
      return { ...v, notice: { text: m.text, tone: m.outcome && m.outcome !== "done" ? "warn" : "info", at: now, code: `operator.${m.phase === "done" ? (m.outcome ?? "done") : m.phase}`, ...(m.step !== undefined ? { step: m.step } : {}), ...(m.ms !== undefined ? { ms: m.ms } : {}) } };
    case "check":
      // The Server caught the model ending a turn with nothing changed (docs/livedesk.md#the-claim-check): the page says it in its words.
      return { ...v, notice: { text: m.text, tone: "warn", at: now, code: "check" } };
    case "closed":
      // Nothing is being done any more: no pointer is left standing on the screen.
      return { ...v, state: "ended", actions: [], pointer: null, ring: null, confirm: null, assistant: endCaption(v.assistant, now), user: endCaption(v.user, now), ended: { reason: m.reason, at: now } };
  }
}

/** Something on screen still moves or will change by itself at `now` (the page keeps its timer running). */
export function animating(v: DeskView, now: number, reduced = false): boolean {
  if (captionShown(v.user, now) || captionShown(v.assistant, now)) return true;
  if (!reduced && v.notes.some((n) => !noteDone(n, now))) return true;
  if (v.ring && now - v.ring.at < 1000) return true;
  return confirmShown(v, now) || noticeShown(v, now);
}

// ---------------------------------------------------------------- the Server's words, in the client's

/**
 * The verbs of an action's label as the Server writes them (src/space/livedesk/tools/computer.ts
 * `label`, tools/ui.ts: the accessibility action and the element's name, tools/open.ts: `open <app>`, tools/desk.ts:
 * the system-level action and the app), each a template of the
 * client's language with `{rest}` for what follows.
 */
export const ACTION_VERBS = ["click", "double-click", "right-click", "move", "drag", "scroll down", "scroll up", "scroll", "type", "key", "wait", "press", "focus", "setValue", "showMenu", "increment", "decrement", "scrollTo", "select", "confirm", "raise", "open",
  // tools/desk.ts: `<action> <app>`, `show_desktop` alone.
  "show_desktop", "activate", "hide", "unhide", "minimize", "unminimize", "fullscreen", "exit_fullscreen", "place", "close_window", "quit"] as const;
/** `type one`: "type 1 character", which a language may say apart from the others. */
export type ActionVerb = (typeof ACTION_VERBS)[number] | "type one";

/** An action's label in the client's language: its verb from `verbs`; a label of another shape as it is. */
export function actionText(label: string, verbs: Partial<Record<ActionVerb, string>>): string {
  // The longest verb first: "scroll down" before "scroll".
  const verb = [...ACTION_VERBS].sort((a, b) => b.length - a.length).find((x) => label === x || label.startsWith(`${x} `));
  if (!verb) return label;
  let rest = label.slice(verb.length).trim();
  // "type 12 characters", "wait 500 ms": the number alone; a label of another shape stays as it is.
  if (verb === "type" || verb === "wait") {
    const n = (verb === "type" ? /^(\d+) characters?$/ : /^(\d+) ms$/).exec(rest)?.[1];
    if (!n) return label;
    rest = n;
  }
  const template = verbs[verb === "type" && rest === "1" ? "type one" : verb];
  if (!template) return label;
  // Nothing after the verb: its quotes go with it.
  return (rest ? template.replace("{rest}", rest) : template.replace(/[“"]?\{rest\}[”"]?/, "")).replace(/\s+/g, " ").trim();
}

/** The Server's reasons for an end (src/space/livedesk/session.ts, host.ts) that the page says in its own words; "" says none. */
export const CLOSED_REASONS = ["stop", "client left", "closed", "idle", "max", "screen locked", "server stopping"] as const;

/** The end's reason as the pill says it: a known one in the client's words ("" for none), another as the Server gave it. */
export function closedText(reason: string, reasons: Partial<Record<(typeof CLOSED_REASONS)[number], string>>): string {
  // The host's own reason comes behind this prefix (session.ts).
  const why = reason.replace(/^screen closed: /, "");
  const known = (CLOSED_REASONS as readonly string[]).includes(why) ? reasons[why as (typeof CLOSED_REASONS)[number]] : undefined;
  return known ?? reason;
}

// ---------------------------------------------------------------- the page's messages

/** The words the page draws, already in the client's language (`{reason}` filled by the page). */
export type DeskWords = {
  states: Record<SessionState, string>;
  hint: string;
  esc: string;
  sayYesNo: string;
  yes: string;
  no: string;
  yesKey: string;
  noKey: string;
  closed: string;
  closedReason: string;
  /** The verbs of action labels (`actionText`). */
  verbs: Partial<Record<ActionVerb, string>>;
  /** The Server's reasons for an end (`closedText`). */
  reasons: Partial<Record<(typeof CLOSED_REASONS)[number], string>>;
  /** The Server's claim check (`check`): it asked the model to check a turn that changed nothing. */
  check: string;
  /** The Operator's progress (`operator`), `{text}` the Server's words and `{step}` the step's number. */
  /** `front`: a window brought forward for a moment (docs/livedesk.md#brief-front), `{text}` its app, `{seconds}` how long. */
  operator: Record<"started" | "step" | "done" | "failed" | "needs_person" | "stopped" | "front", string>;
  /** The Server's error codes, said in the client's language (its message is the detail). */
  errors: Partial<Record<Extract<ServerMessage, { type: "error" }>["code"], string>>;
};

/** What the main process sends the page (src/main/livedesk-overlay.ts): its words and look, then each input. */
export type DeskPush = { kind: "hello"; words: DeskWords; dark: boolean; platform: Platform; shot?: boolean } | { kind: "input"; input: DeskInput };

