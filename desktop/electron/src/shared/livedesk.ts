/**
 * Live Desk in the client (docs/electron-desktop.md#live-desk, the design docs/livedesk.md): the
 * pure rules of the session the main process runs (src/main/livedesk.ts) over the Server's
 * `WS /api/livedesk/live`. The messages are the Server's own contract,
 * src/space/livedesk/types.ts (`ClientMessage`, `ServerMessage`), imported as types; what comes in
 * is decoded here (`parseServerMessage`), never cast.
 *
 * - The global shortcut's choices (Settings › Live Desk), kept in `features.livedesk`, with the
 *   switch that lets screen recordings show the overlay (`recordable`).
 * - The hotkey's rules: a press starts; while it runs a press interrupts, a second one within 1.5 s
 *   stops (`HotkeyRules`).
 * - The keys that answer a confirm and the Esc that interrupts an action: registered only while
 *   they mean something.
 * - Which display the overlay covers (`pickDisplay`): the one the helper captures (`ready.display`,
 *   else told by its size), else the one under the pointer.
 */
import { boolean, type Decoder, isFields, lenient, number, object, oneOf, optional, string, tagged } from "../../../../src/space/decode.ts";
import type { ActionKind, ClientMessage, ServerMessage, SessionState } from "../../../../src/space/livedesk/types.ts";
import type { Result } from "./ipc.ts";
import type { Platform } from "./platform.ts";

export type { ActionEvent, ClientMessage, ServerMessage, SessionState } from "../../../../src/space/livedesk/types.ts";

/** The Server's routes (docs/livedesk.md#shape). */
export const LIVEDESK_STATUS = "/api/livedesk/status";
export const LIVEDESK_SOCKET = "/api/livedesk/live";

// ---------------------------------------------------------------- the shortcut

/**
 * The shortcut's choices: Off, ⌃⌘J (the default), ⌃⌘K, ⇧⌘J; Ctrl+Alt and Ctrl+Shift elsewhere.
 * None is Quick Chat's (src/shared/quick-chat.ts), Quick Order's (quick-order.ts) or the menus'
 * (menu.ts); voice input holds a lone modifier (src/shared/hold-key.ts), which a chord with a
 * letter cancels, so the two never meet. Ctrl+Alt+L is not offered: KDE and older Ubuntu lock the
 * screen with it.
 */
export const LIVEDESK_SHORTCUTS = ["off", "ctrl-mod-j", "ctrl-mod-k", "mod-shift-j"] as const;
export type LiveDeskShortcutId = (typeof LIVEDESK_SHORTCUTS)[number];
export const DEFAULT_LIVEDESK_SHORTCUT: LiveDeskShortcutId = "ctrl-mod-j";

/** Electron's accelerator for a choice; null for Off. */
export function liveDeskAccelerator(id: LiveDeskShortcutId, platform: Platform): string | null {
  const mac = platform === "darwin";
  switch (id) {
    case "off":
      return null;
    case "ctrl-mod-j":
      return mac ? "Control+Command+J" : "Control+Alt+J";
    case "ctrl-mod-k":
      return mac ? "Control+Command+K" : "Control+Alt+K";
    case "mod-shift-j":
      return mac ? "Command+Shift+J" : "Control+Shift+J";
  }
}

/** A choice as Settings, the tray and the overlay show it ("⌃⌘ J", "Ctrl+Alt+J"); "" for Off. */
export function liveDeskShortcutText(id: LiveDeskShortcutId, platform: Platform): string {
  const mac = platform === "darwin";
  switch (id) {
    case "off":
      return "";
    case "ctrl-mod-j":
      return mac ? "⌃⌘ J" : "Ctrl+Alt+J";
    case "ctrl-mod-k":
      return mac ? "⌃⌘ K" : "Ctrl+Alt+K";
    case "mod-shift-j":
      return mac ? "⇧⌘ J" : "Ctrl+Shift+J";
  }
}

/**
 * The two keys that answer a confirm card, registered only while one is shown. A chord, so typing
 * a "y" or an "n" into the app in front is never taken. Not Ctrl+Alt elsewhere: on a layout with
 * AltGr that is AltGr+Y/N, which types characters (Polish ń).
 */
export function confirmKeys(platform: Platform): { yes: string; no: string; yesText: string; noText: string } {
  return platform === "darwin"
    ? { yes: "Control+Command+Y", no: "Control+Command+N", yesText: "⌃⌘ Y", noText: "⌃⌘ N" }
    : { yes: "Control+Shift+Y", no: "Control+Shift+N", yesText: "Ctrl+Shift+Y", noText: "Ctrl+Shift+N" };
}

/**
 * What Live Desk keeps in its settings (`features.livedesk`): the shortcut, and whether screen
 * recordings may show the overlay (`recordable`, off by default: the overlay is left out of every
 * capture, the model's frames included).
 */
export type LiveDeskSettings = { shortcut: LiveDeskShortcutId; recordable: boolean };

export function parseLiveDeskSettings(v: unknown): LiveDeskSettings {
  const o = isFields(v) ? v : {};
  return {
    shortcut: (LIVEDESK_SHORTCUTS as readonly string[]).includes(o.shortcut as string) ? (o.shortcut as LiveDeskShortcutId) : DEFAULT_LIVEDESK_SHORTCUT,
    recordable: o.recordable === true,
  };
}

/** Whether the overlay shows in screenshots and recordings: the setting, or `--livedesk-recordable` for this run. */
export const overlayRecordable = (s: LiveDeskSettings, forced: boolean): boolean => forced || s.recordable;

/**
 * The overlay window's content protection as `recordable` says (macOS `NSWindowSharingNone`, Windows
 * `WDA_EXCLUDEFROMCAPTURE`): when the window is made, and again at once when the switch changes.
 */
export function applyRecordable(win: { isDestroyed(): boolean; setContentProtection(on: boolean): void } | null, recordable: boolean): void {
  if (win && !win.isDestroyed()) win.setContentProtection(!recordable);
}

/**
 * What Settings and the tray read of Live Desk (`state.features.livedesk`): `recordable` is what the
 * overlay does now, `recordableForced` that `--livedesk-recordable` turned it on for this run.
 */
export type LiveDeskState = {
  shortcut: LiveDeskShortcutId;
  accelerator: string | null;
  registered: boolean;
  taken: boolean;
  wayland: boolean;
  /** What starts this client from a system shortcut. */
  command: string;
  running: boolean;
  recordable: boolean;
  recordableForced: boolean;
};

// ---------------------------------------------------------------- the hotkey

/** Two presses this close end the session; one alone interrupts (docs/livedesk.md#interrupts-and-safety). */
export const DOUBLE_PRESS_MS = 1500;

export type HotkeyAction = "start" | "interrupt" | "stop";

/**
 * The hotkey (and `--livedesk`, and the tray's item while idle): idle, a press starts. While a
 * session runs, a press interrupts, and a press within 1.5 s of that one stops. The press that
 * started does not count towards the double: a second press right after starting interrupts the
 * greeting, a third ends it.
 */
export class HotkeyRules {
  private last = Number.NEGATIVE_INFINITY;

  press(now: number, running: boolean): HotkeyAction {
    if (!running) {
      this.last = Number.NEGATIVE_INFINITY;
      return "start";
    }
    if (now - this.last <= DOUBLE_PRESS_MS) {
      this.last = Number.NEGATIVE_INFINITY;
      return "stop";
    }
    this.last = now;
    return "interrupt";
  }

  reset(): void {
    this.last = Number.NEGATIVE_INFINITY;
  }
}

// ---------------------------------------------------------------- the messages

const fraction: Decoder<number> = number;
const point = object({ x: fraction, y: fraction });
const states = ["connecting", "listening", "thinking", "speaking", "acting", "paused", "ended"] as const satisfies readonly SessionState[];
const errorCodes = ["invalid_request", "local_only", "no_model", "no_host", "unavailable", "busy"] as const;
const operatorOutcomes = ["done", "failed", "needs_person", "stopped"] as const;
const actionKinds = ["pointer", "click", "drag", "scroll", "type", "key", "wait", "element"] as const satisfies readonly ActionKind[];

const serverMessage: Decoder<ServerMessage> = tagged("type", {
  ready: object({
    type: oneOf(["ready"]),
    id: string,
    model: string,
    input: boolean,
    ax: boolean,
    screen: object({ width: number, height: number }),
    // A wrong id is dropped, not the session: the size still places the overlay.
    display: lenient(number),
    audio: object({ sampleRate: number }),
  }),
  state: object({ type: oneOf(["state"]), state: oneOf(states), reason: optional(string) }),
  caption: object({ type: oneOf(["caption"]), role: oneOf(["user", "assistant"]), text: string, final: boolean }),
  action: object({
    type: oneOf(["action"]),
    id: string,
    phase: oneOf(["start", "done", "cancelled", "failed"]),
    // A kind a newer Server adds is drawn as a plain action, not dropped.
    kind: (raw, path) => lenient(oneOf(actionKinds))(raw, path) ?? "element",
    label: string,
    // A wrong place is dropped, not the whole action: the label is still worth showing.
    at: lenient(point),
    box: lenient(object({ x: fraction, y: fraction, w: fraction, h: fraction })),
  }),
  note: object({ type: oneOf(["note"]), id: string, text: string, x: lenient(fraction), y: lenient(fraction) }),
  "notes.clear": object({ type: oneOf(["notes.clear"]) }),
  confirm: object({ type: oneOf(["confirm"]), id: string, question: string }),
  "confirm.done": object({ type: oneOf(["confirm.done"]), id: string, allow: boolean, reason: oneOf(["answer", "timeout", "interrupt", "ended"]) }),
  check: object({ type: oneOf(["check"]), text: string }),
  operator: object({
    type: oneOf(["operator"]),
    phase: oneOf(["started", "step", "done", "front"]),
    text: string,
    step: lenient(number),
    // How long a window was brought forward (docs/livedesk.md#brief-front).
    ms: lenient(number),
    // An outcome a newer Server adds is drawn as a plain end, not dropped.
    outcome: lenient(oneOf(operatorOutcomes)),
  }),
  flush: object({ type: oneOf(["flush"]) }),
  error: object({ type: oneOf(["error"]), code: oneOf(errorCodes), message: string }),
  closed: object({ type: oneOf(["closed"]), reason: string }),
});

/** A text frame of the socket as a `ServerMessage`; null for anything else (a newer Server's message is skipped, not fatal). */
export function parseServerMessage(text: string): ServerMessage | null {
  try {
    return serverMessage(JSON.parse(text) as unknown, "$");
  } catch {
    return null;
  }
}

export const clientMessage = (m: ClientMessage): string => JSON.stringify(m);

/**
 * `GET /api/livedesk/status` (types.ts `LivedeskStatus`): whether a session can open there, and if not,
 * why (`missing`, joined). Read leniently: a reply without `on` is "off"; an older Server that has no
 * such route answers 404, which the caller says as "this Space has no Live Desk".
 */
export function parseStatus(v: unknown): { on: boolean; missing: string[]; reason?: string } {
  if (!isFields(v)) return { on: false, missing: [] };
  const on = v.on === true;
  const missing = Array.isArray(v.missing) ? v.missing.filter((m): m is string => typeof m === "string" && m.length > 0).map((m) => m.slice(0, 300)).slice(0, 8) : [];
  const reason = missing.join("; ").slice(0, 300);
  return { on, missing, ...(reason ? { reason } : {}) };
}

// ---------------------------------------------------------------- the display

export type DisplayInfo = { id: number; bounds: { x: number; y: number; width: number; height: number }; scaleFactor: number };

/**
 * The display the overlay covers: the one the helper says it captures (`ready.display`, the same id as
 * Electron's on macOS) when one has it. Else by `ready.screen`, the size of the captured display
 * (docs/livedesk.md: fractions are of that display): a display whose size in pixels or in points is that
 * one is it. With none or several matching, the one under the pointer.
 */
export function pickDisplay(displays: readonly DisplayInfo[], underPointer: number, screen?: { width: number; height: number }, display?: number): number {
  if (display !== undefined && displays.some((d) => d.id === display)) return display;
  if (screen && screen.width > 0 && screen.height > 0) {
    const near = (a: number, b: number) => Math.abs(a - b) <= 2;
    const same = (d: DisplayInfo) => (near(d.bounds.width, screen.width) && near(d.bounds.height, screen.height)) || (near(d.bounds.width * d.scaleFactor, screen.width) && near(d.bounds.height * d.scaleFactor, screen.height));
    const hits = displays.filter(same);
    if (hits.some((d) => d.id === underPointer)) return underPointer;
    if (hits.length === 1) return hits[0]!.id;
    // The aspect alone (the helper may scale its frames down).
    const ratio = screen.width / screen.height;
    const shaped = displays.filter((d) => Math.abs(d.bounds.width / d.bounds.height - ratio) < 0.01);
    if (!shaped.some((d) => d.id === underPointer) && shaped.length === 1) return shaped[0]!.id;
  }
  return underPointer;
}

// ---------------------------------------------------------------- the overlay's channels

/**
 * Between the overlay's preload (src/preload/livedesk-overlay.ts) and the main process
 * (src/main/livedesk-overlay.ts): `push` (what to draw), `speaker` (the model's PCM), `micStart`
 * and `micStop` go to the page; `mic` (the microphone's state) and `micAudio` (its PCM) come from it.
 */
export const LD = {
  push: "livedesk-overlay:push",
  speaker: "livedesk-overlay:speaker",
  micStart: "livedesk-overlay:mic-start",
  micStop: "livedesk-overlay:mic-stop",
  mic: "livedesk-overlay:mic",
  micAudio: "livedesk-overlay:mic-audio",
} as const;

declare module "./ipc.ts" {
  interface Invokes {
    /** Settings › Live Desk: the global shortcut. */
    "liveDesk.setShortcut": (id: LiveDeskShortcutId) => Result<true>;
    /** Settings › Live Desk: whether screen recordings (and the model's frames) show the overlay. */
    "liveDesk.setRecordable": (on: boolean) => Result<true>;
    /** Settings' Start Live Desk: the same as a press of the hotkey. */
    "liveDesk.toggle": () => void;
  }
}
