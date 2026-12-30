/**
 * Live Desk (docs/livedesk.md): one realtime multimodal model that hears the person, watches this
 * machine's screen, speaks, and acts on the screen, all at once. This file is the contract between
 * the parts; each part is built and tested against it alone.
 *
 *   client (Electron)  ══ WS /api/livedesk/live ══  session core  ══ RealtimeSession ══  model
 *     mic, speaker, overlay, hotkeys                     │
 *                                                        └── DeskHost (the desktop helper: frames,
 *                                                            screenshots, input, accessibility tree)
 */

// ───────────────────────────── the model ─────────────────────────────

/** How a tool's result reaches the model: without a reply, when it stops talking, or cutting in. */
export type Scheduling = "silent" | "when_idle" | "interrupt";

/** A tool as declared to the model: JSON Schema parameters, never awaited by the model (`blocking: false`) unless said. */
export type ToolDecl = { name: string; description: string; parameters: Record<string, unknown>; blocking?: boolean };

export type ToolCall = { id: string; name: string; args: Record<string, unknown> };

export type RealtimeEvent =
  | { type: "ready"; model: string }
  /** Speech from the model: signed 16-bit little-endian mono PCM. */
  | { type: "audio"; pcm: Uint8Array; sampleRate: number }
  /** What was said, as text: the person's words (`user`) or the model's (`assistant`). `text` is the whole line so far (each event replaces the last); `final` ends the line. */
  | { type: "transcript"; role: "user" | "assistant"; text: string; final: boolean }
  | { type: "toolCall"; calls: ToolCall[] }
  /** The model withdrew calls it made (the person spoke over them). */
  | { type: "toolCancel"; ids: string[] }
  /** The person spoke over the model: what it was saying is void, queued audio is dropped. */
  | { type: "interrupted" }
  | { type: "turnComplete" }
  | { type: "usage"; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; audioSeconds?: number }
  | { type: "error"; message: string; retryable: boolean }
  | { type: "closed"; reason: string };

export interface RealtimeSession {
  /** Microphone audio: signed 16-bit little-endian mono PCM at 16 kHz, at most 100 ms a call. */
  sendAudio(pcm: Uint8Array): void;
  /** One frame of the continuous, low-rate view of the screen (JPEG). */
  sendFrame(jpeg: Uint8Array): void;
  /** A sharp screenshot the model should look at now (after actions), with a line of text; never starts a spoken reply by itself. */
  sendImage(jpeg: Uint8Array, text?: string): void;
  sendText(text: string): void;
  sendToolResult(call: Pick<ToolCall, "id" | "name">, result: unknown, scheduling: Scheduling): void;
  close(reason?: string): void;
}

export type RealtimeOpen = {
  /** `provider/model` as the gateway names it. */
  model: string;
  system: string;
  tools: ToolDecl[];
  /** BCP 47, or empty for the model's own detection. */
  language?: string;
  onEvent: (e: RealtimeEvent) => void;
};

/** One vendor's realtime protocol behind the common session (Gemini Live first). */
export interface RealtimeAdapter {
  open(o: RealtimeOpen): Promise<RealtimeSession>;
}

// ───────────────────────────── the desk host ─────────────────────────────

/** A node of the accessibility tree. `box` is [x, y, width, height] as fractions (0 to 1) of the captured display. */
export type AxNode = {
  role: string;
  name?: string;
  value?: string;
  /**
   * `@<snapshot id>:e<n>`, valid for that snapshot (the host keeps the last four). On every node that can be
   * acted on, and on a container listed whose children were cut (by `maxNodes`, or the menu bar on macOS):
   * a ref with no `actions` is only for `root`, to read that part.
   */
  ref?: string;
  actions?: AxAction[];
  box?: [number, number, number, number];
  focused?: boolean;
  enabled?: boolean;
  /** An element of a web page (inside a Chromium or WebKit web area) that can be acted on. */
  web?: true;
  children?: AxNode[];
};

/**
 * What `ui_act` can do to an element, the one list (the host checks the helper's answers against it, the
 * tool offers it to the model): macOS `AXPress`, a settable `AXFocused` / `AXValue`, `AXShowMenu`,
 * `AXIncrement`, `AXDecrement`, `AXScrollToVisible`; `select` sets a row's or cell's `AXSelected` (or
 * performs `AXPick`), `confirm` is `AXConfirm` (what Return does in a field), `raise` is a window's
 * `AXRaise` (its app is not activated). Linux offers the first seven only.
 */
export const AX_ACTIONS = ["press", "focus", "setValue", "showMenu", "increment", "decrement", "scrollTo", "select", "confirm", "raise"] as const;
export type AxAction = (typeof AX_ACTIONS)[number];

/**
 * What an element action read back (`DeskHost.axAct`), when the host could: after `setValue`, the
 * element's value as read again, as its length and whether it is exactly the text asked for (never the
 * text, and never anything of a password field, whose value is never set).
 */
export type AxActed = { readBack?: { length: number; equals: boolean } };

export type AxSnapshot = { id: string; app: string; window?: string; /** The app's process, when the helper says it. */ pid?: number; /** false: cut at `maxNodes`; the containers cut carry a ref for `root`. */ complete: boolean; refCount: number; tree: AxNode };

/** The element with the keyboard focus, as `DeskHost.axFocused` reads it; `secure`: a password field (macOS `AXSecureTextField`, AT-SPI `password text`). */
export type AxFocused = { role: string; secure: boolean; name?: string };

/** BUSY: the person is using the pointer or keys (the borrow rung); COVERED: the target's window is not on top at the point, or its app is behind (the borrow rung). */
export type AxErrorCode = "STALE_REF" | "NO_PERMISSION" | "UNSUPPORTED" | "NOT_FOUND" | "FAILED" | "TIMEOUT" | "BUSY" | "COVERED";

export class AxError extends Error {
  constructor(
    readonly code: AxErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type AxSnapshotOptions = { /** An app's name; default the frontmost. */ app?: string; /** One window of that app (`AppWindow.id`); default its focused window. */ window?: number; /** Only nodes that can be acted on, with the containers that lead to them (default true). */ interactive?: boolean; /** Start below this ref. */ root?: string; /** Default 400. */ maxNodes?: number };

/**
 * Where input goes (docs/livedesk.md#two-pointers): absent, the system's own pointer and keyboard focus,
 * which are the person's (foreground); with a target, straight to that app's process (macOS
 * `CGEvent.postToPid`), the real pointer left where it is and the keyboard focus with the app the person
 * uses (background). Only a host whose `targetedInput` is true takes a target.
 */
export type InputTarget = { pid: number };

/** Input on the 0 to 1 fraction grid of the captured display. */
export type DeskInput = (
  | { type: "pointer"; x: number; y: number; buttons: number }
  | { type: "wheel"; x: number; y: number; dx: number; dy: number }
  | { type: "key"; code: string; key: string; down: boolean }
  | { type: "text"; text: string }
) & { target?: InputTarget };

/** The app in front, as `DeskHost.frontmostApp` says it; `pid` when the helper gives it. */
export type FrontApp = { app: string; bundle?: string; window?: string; pid?: number };

/** An app `DeskHost.openApp` found running or launched, without bringing it forward. */
export type OpenedApp = {
  app: string;
  bundle?: string;
  pid: number;
  /** Its frontmost window's title, when it has one on screen. */
  window?: string;
  /** It was not running: it was launched now. */
  launched: boolean;
  /** How many windows it has, on this desktop (Space) or another, minimised ones too (0: none open). */
  windows: number;
  /** How many of them the screen shows now; when the helper does not say, take `windows`. */
  onScreen?: number;
  /** The app is hidden. */
  hidden?: true;
};

/**
 * What `DeskHost.axPressAt` pressed (docs/livedesk.md#two-pointers): a click by accessibility, no event
 * sent. `role` and `name` as a snapshot words them (never a password field's value); `action` is what was
 * done: `press` (`AXPress`), `focus` (a text field's `AXFocused`), `pick` (a menu item's `AXPick`), or
 * `locate`: nothing, the element is inside a web area (`web`), where Chromium answers `AXPress` with success
 * and runs no click handler, so the click goes to its centre by the event rungs; `hit`, when the element is
 * an ancestor of the one at the point (a link around its text), says what was hit.
 */
export type AxPressed = { role: string; name?: string; action: "press" | "focus" | "pick" | "locate"; box?: [number, number, number, number]; hit?: string; web?: true };

/** The element `DeskHost.axFindNamed` found by its name: as a snapshot words it, `distance` in points from the point given (0: it holds it). */
export type AxFound = { role: string; name?: string; box?: [number, number, number, number]; web?: true; distance: number };

/**
 * The click delivery ladder (docs/livedesk.md#two-pointers), in its order: `accessibility` (`axPressAt`,
 * native controls), `event` (input by pid, `send` with a target), `private` (SkyLight's post to the pid,
 * a private macOS interface), `borrow` (the real pointer for one click while the person is not using it);
 * `accessibility (covered)`: the line went to a window that is not in front by accessibility alone
 * (`axPressIn`, `axScrollIn`, `axTypeIn`, docs/livedesk.md#windows-as-targets); `brief front`: the window was
 * brought forward for the lines the covered road cannot do and things were put back (docs/livedesk.md#brief-front),
 * the lines themselves delivered by the rungs above while it was in front.
 */
export const CLICK_RUNGS = ["accessibility", "event", "private", "borrow", "accessibility (covered)", "brief front"] as const;
export type ClickRung = (typeof CLICK_RUNGS)[number];
/** The rungs `DeskHost.inputBy` delivers. */
export type ClickRoad = "private" | "borrow";

/**
 * What one `DeskHost.inputBy` carries, points as fractions of the captured display: a click (left or
 * right, one or two), a move (hover), a scroll (pixels, dy > 0 scrolls down), a drag, a path (one stroke
 * through many points), or keys (chords as
 * `DeskInput` keys name them: a `code` and its `key`, the modifiers' codes; a `code` of "" types `key` as
 * text). The borrow rung carries no keys and no move (the keyboard focus is the person's; a hover would
 * keep the pointer there).
 */
export type RoadInput =
  | { kind: "click"; x: number; y: number; button?: "left" | "right"; count?: 1 | 2 }
  | { kind: "move"; x: number; y: number }
  | { kind: "scroll"; x: number; y: number; dx: number; dy: number }
  | { kind: "drag"; x: number; y: number; x2: number; y2: number }
  /** One stroke: the button down at the first of `points` (x, y), moved through them in order `stepMs` apart, up at the last. */
  | { kind: "path"; x: number; y: number; points: { x: number; y: number }[]; stepMs: number }
  | { kind: "keys"; keys: { code: string; key: string; mods: string[] }[] };

/** What `DeskHost.inputBy` sent: `focus`, the private rung's focus-without-raise records went; `restored`, the borrowed pointer was put back; `ms`, how long it took. */
export type Clicked = { rung: ClickRoad; window?: number; focus?: boolean; restored?: boolean; ms?: number };

/** The topmost window at a point of the captured display, any app's (`DeskHost.windowAt`). */
/**
 * `layer`: the window server's layer (0 for an app's ordinary window; the Dock's bar is 20). `web`: the app is a
 * Chromium browser or an Electron app (Electron's framework in its bundle, whatever its bundle id).
 */
export type WindowAt = { window: number; pid: number; app: string; title?: string; bundle?: string; layer?: number; web?: true };

/**
 * One window of an app (`DeskHost.appWindows`, docs/livedesk.md#windows-as-targets), on this desktop or
 * another, minimised too. `frame` is [x, y, width, height] as fractions of the captured display, unclipped
 * (a window on another desktop has the frame it would have here).
 */
export type AppWindow = {
  /** The window server's id (macOS `CGWindowID`). */
  id: number;
  title?: string;
  frame: [number, number, number, number];
  /** On this desktop and not minimised (the screen could show it). */
  onScreen: boolean;
  /** How much of it the screen shows now: 1 all of it, 0 none (covered by other windows, or not on screen). */
  shown: number;
  /** Accessibility lists it: its tree can be read and acted on (some apps list only the current desktop's windows). */
  ax: boolean;
  minimized?: true;
  /** The app's main window (what keys by pid reach). */
  main?: true;
  /** A browser window's tabs, when asked and its tree has a tab group; only the selected tab's page is in the tree. */
  tabs?: { name: string; selected: boolean }[];
};

/** The window a request is about (docs/livedesk.md#windows-as-targets): which app's, its id and title. */
export type TargetWindow = { pid: number; app: string; id: number; title?: string };

/**
 * What `DeskHost.axPressIn` did in one window by accessibility (the covered-window rung): `press` (`AXPress`,
 * `count` times), `focus` (a text field's `AXFocused`), `pick` (a menu item), `menu` (`AXShowMenu`); `box` as
 * fractions of the WINDOW.
 */
export type AxPressedIn = { role: string; name?: string; action: "press" | "focus" | "pick" | "menu"; box?: [number, number, number, number]; hit?: string; web?: true; count?: number; /** The window's accessibility tree changed after it (its title, a name, a value): what proves it took when the window is not drawn. */ tree?: boolean };

/** How `DeskHost.axScrollIn` scrolled: `page` (a scroll area's page action), `bar` (its scroll bar's value), `reveal` (an element beyond the visible part brought into view; `moved`: it did move). */
export type AxScrolled = { how: "page" | "bar" | "reveal"; role: string; moved?: boolean };

/** What `DeskHost.axTypeIn` typed by accessibility: `how` (`selectedText`: the selection replaced; `value`: added at the end), the field's role and its read-back. */
export type AxTyped = { how: "selectedText" | "value"; role: string; readBack: { length: number; equals: boolean } };

/**
 * How `DeskHost.typeText` put text into the focused field (docs/livedesk.md#typing-text): `paste` (the text on the
 * pasteboard and ⌘V, the person's pasteboard put back), `chunks` (key events carrying pieces of the text), `ax`
 * (the field's selected text set by accessibility).
 */
export type TypeHow = "paste" | "chunks" | "ax";
/** What `DeskHost.typeText` did: the field's text before and after (read back), and for a paste whether the person's pasteboard was put back. */
export type TextTyped = { how: TypeHow; road: "private" | "event"; role: string; ms: number; before: string; after: string; restored?: boolean; landed?: boolean; cleared?: boolean; selectAll?: string; selectMs?: number; clearMs?: number };

/**
 * A window held in front by `DeskHost.frontBegin` (docs/livedesk.md#brief-front): `token` for `frontEnd` (""
 * when it already was in front and nothing was raised), how long it took to show (`raiseMs`), the way that
 * showed it, how long the person's quiet moment was waited for, the app in front before it (`prev`), and
 * whether raising it switched desktops (`desktop`: it was on another Space).
 */
export type FrontBegun = { token: string; raiseMs: number; how: string; waitedMs: number; prev: string; prevPid?: number; desktop: boolean };

/**
 * What `DeskHost.frontEnd` did: `restored` (the app in front before is in front again), `frontMs` (from the
 * window showing to the app before it showing again), `backMs` (the putting back alone), `heldMs` (from
 * showing to the putting back), `why` (not restored: the person changed things meanwhile, or macOS did not),
 * `auto` (put back by the helper's own time limit, no `frontEnd` came in time).
 */
export type FrontBack = { restored: boolean; frontMs: number; raiseMs: number; backMs: number; heldMs: number; why?: string; auto?: true };

/**
 * System-level actions on what is in front (docs/livedesk.md#two-pointers, "by request"): not input for
 * one app, so delivery by pid cannot do them, and each is done by a system API in the helper, never by
 * keystrokes and never moving the pointer. The one list (the host checks the helper's `ready.desk`
 * against it, the `desk` tool offers it, the client has a verb for each):
 *
 * - `show_desktop`: every ordinary app is hidden (`NSRunningApplication.hide`) except the Finder and the
 *   AI Space client, then the Finder is activated.
 * - `activate` (bring an app to the front, launching it when it is not running), `hide`, `unhide`.
 * - `minimize` / `unminimize` a window (`AXMinimized`), `fullscreen` / `exit_fullscreen` (`AXFullScreen`),
 *   `place` (`AXPosition`, `AXSize`: a half or the whole of its screen).
 * - `close_window` (its `AXCloseButton`) and `quit` (`terminate`, never forced): the tool asks the person first.
 */
export const DESK_ACTIONS = ["show_desktop", "activate", "hide", "unhide", "minimize", "unminimize", "fullscreen", "exit_fullscreen", "place", "close_window", "quit"] as const;
export type DeskOp = (typeof DESK_ACTIONS)[number];

/** Where `place` puts a window, within its screen's visible area (the menu bar and the Dock left out). */
export const DESK_PLACES = ["left", "right", "top", "bottom", "maximize", "center"] as const;
export type DeskPlace = (typeof DESK_PLACES)[number];

/** What a `DeskHost.desk` action did, as the helper read it back afterwards. */
export type DeskDone = {
  /** The app it was done to (none for `show_desktop`). */
  app?: string;
  bundle?: string;
  pid?: number;
  /** false: it was already so (hidden, in front, minimised…), nothing changed. */
  changed: boolean;
  /** A few words from the helper on how it went (the fallback it took, what is left to look at). */
  detail?: string;
  /** `show_desktop`: the apps it hid. */
  hidden?: string[];
};

/** What the session core needs from this machine's desktop; the desktop helper behind it. */
export interface DeskHost {
  readonly width: number;
  readonly height: number;
  /** Input can be injected (the system allows it). */
  readonly input: boolean;
  /** Why `input` is false, in words for the person (the missing Accessibility grant and where to give it); undefined when it is true. */
  readonly inputWhy: string | undefined;
  /** The accessibility tree can be read. */
  readonly ax: boolean;
  /**
   * Input with a `target` can be delivered to one app without moving the real pointer (macOS: the helper's
   * `post`). false: no background input, and the tools say so instead of taking the person's pointer. Every
   * member here is required, also of the session's wrapper (session.ts `InputGate.wrap`): an optional one
   * was once left out of the wrapper and the tools silently lost the background.
   */
  readonly targetedInput: boolean;
  /** Low-rate frames of the screen (JPEG), sent only when the picture changed. */
  onFrame(cb: (jpeg: Uint8Array) => void): void;
  /** The person used the mouse or the keyboard themself (not input this host injected). */
  onUserInput(cb: (kind: "pointer" | "key") => void): void;
  /** A sharp screenshot now. */
  screenshot(maxWidth?: number): Promise<{ jpeg: Uint8Array; width: number; height: number }>;
  /** Throws when `input.target` is set and `targetedInput` is not true: targeted input never falls back to the real pointer. */
  send(input: DeskInput): void;
  frontmostApp(): Promise<FrontApp>;
  /**
   * Finds the app running by name or bundle id, or launches it, never activating it (macOS
   * `NSWorkspace.openApplication` with `activates = false`): the person keeps the app they work in.
   * Throws `AxError` (NOT_FOUND: no such app; UNSUPPORTED: not on this system). Needs no Accessibility.
   */
  openApp(name: string): Promise<OpenedApp>;
  /** The topmost window at a point (fractions of the captured display), null when none is there; needs no Accessibility. */
  windowAt(x: number, y: number): Promise<WindowAt | null>;
  /** As `axFocused`, for the focused element of one app (by pid), which need not be the app in front. */
  axFocusedIn(pid: number): Promise<AxFocused | null>;
  /**
   * A click at a point (fractions of the captured display) on app `pid`'s element there, by accessibility
   * (the helper's `ax` `press_at`): the element hit or the nearest ancestor that still holds the point is
   * pressed, a text field focused; no event is sent and no pointer moves. Throws `AxError`: NOT_FOUND when
   * nothing there can be pressed (a canvas, a custom view: send the click by pid instead), FAILED for a
   * disabled control, TIMEOUT when the app did not answer (the press may have happened), UNSUPPORTED when
   * `ax` is false or the helper has no such op.
   */
  axPressAt(pid: number, x: number, y: number): Promise<AxPressed>;
  /**
   * The visible element of app `pid` named `name` (exactly, else one whose name contains it) nearest to a
   * point (fractions of the captured display), its web area included (the helper's `ax` `find_named`).
   * Throws `AxError`: NOT_FOUND, naming what is at the point, when none lies near; UNSUPPORTED without `ax`.
   */
  axFindNamed(pid: number, x: number, y: number, name: string): Promise<AxFound>;
  /**
   * One input (`RoadInput`: a click, a hover, a scroll, a drag, keys) onto app `pid`'s window by a later
   * rung of the ladder (the helper's `ax` `click`); whether it took only the screen tells. Throws `AxError`:
   * UNSUPPORTED (the rung is off, not on this system, or cannot carry that input: try the next), COVERED
   * (the window is not on top there or its app is behind: `desk activate` first), BUSY (the person is
   * using the pointer).
   */
  inputBy(road: ClickRoad, pid: number, input: RoadInput, window?: number): Promise<Clicked>;
  /**
   * The app's windows (docs/livedesk.md#windows-as-targets), front to back, on this desktop or another,
   * minimised too, with how much of each the screen shows; `tabs`: a browser window's tabs. Needs no
   * Accessibility (without it no window is `ax`). Throws `AxError` (UNSUPPORTED: not on this system).
   */
  appWindows(pid: number, o?: { tabs?: boolean }): Promise<AppWindow[]>;
  /** One window alone, as its app draws it, also when it is covered or on another desktop (macOS ScreenCaptureKit). */
  windowShot(window: number, maxWidth?: number): Promise<{ jpeg: Uint8Array; width: number; height: number }>;
  /**
   * The covered-window rung (docs/livedesk.md#windows-as-targets): a click on window `window` of app `pid` by
   * accessibility, the point (fractions of the WINDOW) only a hint when `name` is given (the element of that
   * name nearest to it is pressed), else the element there; nothing is raised, no event is sent. `count` 2
   * presses twice, `menu` shows its menu; `tree` says whether the window's tree changed after it. Throws `AxError` (NOT_FOUND, UNSUPPORTED: accessibility does not
   * list that window; FAILED: a disabled control; TIMEOUT).
   */
  axPressIn(pid: number, window: number, x: number, y: number, o?: { name?: string; count?: 1 | 2; menu?: boolean }): Promise<AxPressedIn>;
  /**
   * A scroll in window `window` by accessibility (no event): a native scroll area's page action or scroll bar,
   * else (a web page) the first element beyond the visible part brought into view. Throws `AxError`
   * (UNSUPPORTED: nothing there can be scrolled this way, the reason in its message; NOT_FOUND).
   */
  axScrollIn(pid: number, window: number, x: number, y: number, dx: number, dy: number): Promise<AxScrolled>;
  /** Text into the field focused in window `window` by accessibility (no key event). Throws `AxError` (NOT_FOUND: no field focused there; UNSUPPORTED: a password field, or no text field). */
  axTypeIn(pid: number, window: number, text: string): Promise<AxTyped>;
  /**
   * Text into app `pid`'s focused field by `how` and `road` (docs/livedesk.md#typing-text), the field cleared
   * first (⌘A, delete) when `clear`, then read back. Throws `AxError` (NOT_FOUND: no field has the focus;
   * UNSUPPORTED: a password field). Absent on a host that cannot (the field is then typed by `send`).
   */
  typeText?(pid: number, o: { text: string; how: TypeHow; road: "private" | "event"; window?: number; clear?: boolean }): Promise<TextTyped>;
  /** What app `pid`'s focused field holds now (the helper's `read_focused`), for the read-back after typing; null when nothing with a text is focused. */
  readFocused?(pid: number): Promise<{ role: string; text?: string } | null>;
  /**
   * The text field or editor of app `pid` that holds the point (fractions of the captured display), else the nearest
   * one within reach (the helper's `editable_near`): a click before typing that landed on a label goes to it
   * (docs/livedesk.md#typing-text). Throws `AxError` NOT_FOUND when none is near.
   */
  axEditableNear?(pid: number, x: number, y: number): Promise<AxFound>;
  /**
   * The brief front (docs/livedesk.md#brief-front): waits up to `waitMs` for the person to be idle, then raises
   * window `window` of app `pid` and brings its app forward until the window server shows it on top at
   * `points` (fractions of the captured display; none: as its app's front window). Throws `AxError` (BUSY: the
   * person did not stop, nothing was raised; FAILED: it did not come, what was in front is back; NOT_FOUND;
   * UNSUPPORTED). Always followed by `frontEnd` with its token; the helper puts things back by itself after 6 s.
   */
  frontBegin(pid: number, window: number, o?: { points?: { x: number; y: number }[]; waitMs?: number }): Promise<FrontBegun>;
  /** Puts back what was in front before `frontBegin`, unless the person changed it meanwhile. */
  frontEnd(token: string): Promise<FrontBack>;
  axSnapshot(o?: AxSnapshotOptions): Promise<AxSnapshot>;
  /** Resolves with what it read back, when the host reads anything back (an older helper answers nothing). */
  axAct(ref: string, action: AxAction, value?: string): Promise<AxActed | void>;
  /**
   * The focused element now, without a snapshot (no ref is made, none is dropped): null when nothing has
   * the focus. Throws `AxError` as `axSnapshot` does (UNSUPPORTED when `ax` is false).
   */
  axFocused(): Promise<AxFocused | null>;
  /** The system-level actions this host can do (the helper's `ready.desk`); empty: none (Linux, view only). */
  readonly deskActions: readonly DeskOp[];
  /**
   * A system-level action the person asked for (`DESK_ACTIONS`): `app` by name or bundle id (default the
   * app in front; required for `activate` and `unhide`), `place` for `place`. Throws `AxError`
   * (UNSUPPORTED: not in `deskActions`; NOT_FOUND: no such app or window; NO_PERMISSION: a window action
   * without the Accessibility grant; FAILED: the system did not do it, with its reason).
   */
  desk(action: DeskOp, o?: { app?: string; place?: DeskPlace; window?: number }): Promise<DeskDone>;
  close(): void;
}

// ───────────────────────────── tools ─────────────────────────────

/** What a tool may show on the person's screen and ask of them, given to every run. */
export interface ToolContext {
  host: DeskHost;
  /**
   * The person's request this run belongs to (a number that grows with each of their instructions), absent
   * before the first. The app a request named is its target (tools/open.ts `DeskTarget`) and only for it.
   */
  request?: number;
  /** Aborted when the person interrupts: a tool stops at the next step and throws `Cancelled`. */
  signal: AbortSignal;
  /** Shown on the overlay while the tool runs. */
  show(a: Omit<ActionEvent, "type" | "id">): void;
  note(n: Omit<NoteEvent, "type">): void;
  clearNotes(): void;
  /**
   * Ask the person aloud and on the overlay; resolves with their answer (the card's keys, or a plain yes or no
   * said aloud), false on an interrupt, at the end, or after 60 s in which nobody spoke. A no drops the serial
   * calls queued behind it.
   */
  confirm(question: string): Promise<boolean>;
  /** How the last `confirm` of this run was settled: `timeout`, nobody answered. */
  confirmEnd?(): "answer" | "timeout" | "interrupt" | "ended" | undefined;
  /**
   * Settles the question open now with the person's answer, as the voice model heard it (`answer`): the
   * question answered, `{ refused }` when the answer cannot be the one to that question, undefined when none is open.
   */
  answerQuestion?(allow: boolean): string | { refused: string } | undefined;
  /**
   * A sharp screenshot is sent to the model after this tool ends (the session core does it once per
   * batch), and this tool's result is held until that screenshot went up, so the model sees the screen
   * before the result that lets it go on.
   */
  wantScreenshot(): void;
  log(line: string): void;
  /**
   * The tool says how it touches the screen in this run, before its first input or action
   * (docs/livedesk.md#two-pointers): `background` (accessibility actions, input sent to one app by pid)
   * leaves the person's pointer and keyboard focus alone, so their own input does not pause it;
   * `foreground` uses the real pointer and keyboard. The session core keeps it per run, `foreground`
   * until the tool says otherwise. Optional for contexts that do not care (a tool calls it with `?.`).
   */
  inputMode?(mode: InputMode): void;
  /**
   * What this run changed, when it differs from the tool's `effect` (docs/livedesk.md#the-claim-check):
   * `open_app` that found the app running launched nothing (`none`), `ui_act` focus changes no content,
   * `computer` lines that only move or wait change nothing. Optional, as `inputMode`.
   */
  effect?(effect: Effect): void;
  /**
   * This run's result goes with another scheduling than the tool's (docs/livedesk.md#one-run-per-intent): an
   * `operate` that started nothing new answers `silent`, so the voice model takes no turn to speak of it.
   */
  scheduling?(s: Scheduling): void;
  /**
   * Starts an Operator run (docs/livedesk.md#the-operator) and resolves with its report when it ends; only the
   * voice model's `operate` has it, and only in operator mode. Rejects when a run is going and `replace` is not
   * true, or there is no Operator.
   */
  operate?(o: { task: string; app?: string; window?: string; replace?: boolean; add?: string }): Promise<OperatorReport | OperateKept>;
  /** Stops the Operator run going now (its report then comes back to `operate`); the task it was on, or undefined when none runs. */
  stopOperating?(why: string): string | undefined;
  /**
   * The request's target window changed (docs/livedesk.md#windows-as-targets): `open_app`, `ui_snapshot`,
   * `computer` or `desk` with a `window` set it, undefined clears it. The session then pictures that window
   * alone for the Operator and its evidence. Optional, as `inputMode`.
   */
  targetWindow?(w: TargetWindow | undefined): void;
  /**
   * The window whose picture this run's grid is on (`AppWindow.id`): the Operator's step was shown that
   * window alone, so its 0 to 1000 points are of the window, not of the screen. Absent: of the screen.
   */
  windowGrid?: number;
  /**
   * The Operator's task, when this run is one of its steps: `desk` brings nothing forward unless the task asks
   * to show or switch to something (docs/livedesk.md#windows-as-targets). Absent for the voice model's calls.
   */
  operatorTask?: string;
  /**
   * The run brought a window forward briefly and put things back (docs/livedesk.md#brief-front): the session
   * traces it and the overlay says so, so the flash is not a mystery. Optional, as `inputMode`.
   */
  front?(f: FrontDone): void;
  /** A `type`, `clear` or `replace` line's read-back (docs/livedesk.md#typing-text), for the trace: `got` only as its length, head and tail. Optional, as `inputMode`. */
  typed?(t: TypedTrace): void;
}

/** One read-back as traced: lengths, whether it matched, and on a mismatch a head and tail of what the field read (80 characters at most). */
export type TypedTrace = { how: TypeHow; match: boolean; wanted: number; got: number; ms: number; tries?: number; rereads?: number; cleared?: boolean; selectAll?: string; head?: string; tail?: string };

/** One brief front as the tool reports it: the window's app, the times, whether things were put back. */
export type FrontDone = { app: string; window: number; frontMs: number; raiseMs: number; backMs: number; restored: boolean; desktop: boolean; how: string; waitedMs: number; why?: string };

// ───────────────────────────── the Operator ─────────────────────────────

/**
 * How an Operator run ended (docs/livedesk.md#the-operator): `done` (its `finish(done)` was accepted against
 * the evidence ledger), `failed` (it could not: its own `finish(failed)`, a limit, the model failing),
 * `needs_person` (a step only the person can do: a password, a choice, a page it cannot reach), `stopped`
 * (the person, the voice model or a newer run stopped it).
 */
export const OPERATOR_OUTCOMES = ["done", "failed", "needs_person", "stopped"] as const;
export type OperatorOutcome = (typeof OPERATOR_OUTCOMES)[number];

/**
 * An `operate` that started no run of its own (docs/livedesk.md#one-run-per-intent): `same`, the running run
 * already has this task; `added`, its words went to the running run as a note; `superseded`, a newer `operate`
 * within the start delay took its place. `task`, `steps` and `doing` are of the run that goes on.
 */
export type OperateKept = { kept: "same" | "added" | "superseded"; task: string; steps: number; doing?: string };

/** What an Operator run reports back to the voice model, as `operate`'s result. */
export type OperatorReport = {
  outcome: OperatorOutcome;
  /** One sentence: the Operator's own words, or the session's when a limit ended it. */
  summary: string;
  /** The steps after which the screen changed (or the tool proved its effect), from the evidence ledger, in order. */
  changed: string[];
  steps: number;
  ms: number;
  /** `summary` is the Operator's own sentence, written in the person's language to be said as it is (else the session's words, in English). */
  spoken?: boolean;
  /** A newer run took over from it (`replace`): the voice model need not speak of this report. */
  quiet?: boolean;
};

/** One message of an Operator's conversation (OpenAI Chat's shape, which the gateway forwards as it is). */
export type OperatorMessage =
  | { role: "system" | "user"; content: string | ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } })[] }
  | { role: "assistant"; content: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] }
  | { role: "tool"; tool_call_id: string; content: string };

/** `inputTokens` without what the model's vendor read from its cache. */
export type TokenCounts = { inputTokens: number; outputTokens: number; cacheReadTokens?: number };

/** What one Operator model request answered: its tool calls (the loop runs the first), any words, what it cost. */
export type OperatorReply = { calls: ToolCall[]; text?: string; usage?: TokenCounts; ms: number };

/** The Operator's model: plain request and response, vision and tools (operator.ts `gatewayOperatorModel`, fake_model.ts `FakeOperatorModel`). */
export interface OperatorModel {
  /** `provider/model` as the gateway names it. */
  readonly model: string;
  step(req: { messages: OperatorMessage[]; tools: ToolDecl[]; signal: AbortSignal }): Promise<OperatorReply>;
  /** The run is over (called once): the model writes its one ledger row for all the run's requests. */
  finish?(run: { ok: boolean; error?: string; startedAt: number; durationMs: number; steps: number }): void;
}

/**
 * What a successful run of a tool changed, for the session's claim check (docs/livedesk.md#the-claim-check):
 * `none` a read or a question (`ui_snapshot`, `screenshot`, `confirm`); `opened` an app was launched;
 * `screen` input or an element action that can change an app's content; `overlay` a note on the overlay;
 * `work` work handed to an AI runtime. Only `screen` and `work` count as having done what the person asked.
 */
export type Effect = "none" | "opened" | "screen" | "overlay" | "work";

export type InputMode = "background" | "foreground";

export class Cancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

export interface Tool {
  decl: ToolDecl;
  /**
   * How its result is scheduled. `when_idle` for what the model must go on from (a screen action, a
   * reading of the screen, slow work): a `silent` result does not give it another turn, so it would wait
   * mute for the person to speak. `silent` only for what it needs no answer to (a note on the overlay).
   */
  scheduling: Scheduling;
  /**
   * `serial`: runs in the action queue, one at a time, in order (anything that touches the screen).
   * `background`: starts at once beside the queue (slow work that does not touch the screen).
   */
  lane: "serial" | "background";
  /** What a successful run changes, unless the run says otherwise (`ToolContext.effect`). Declared by each tool, never guessed from its name. */
  effect: Effect;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown>;
}

// ───────────────────────────── the client socket ─────────────────────────────

/** Client → session core, as JSON text. Binary frames are microphone PCM (16 kHz, signed 16-bit, mono, at most 100 ms). */
export type ClientMessage =
  | { type: "start"; language?: string }
  | { type: "text"; text: string }
  /** Stop what is being said and done now (the hotkey, Esc); the session stays open. */
  | { type: "interrupt" }
  | { type: "confirm"; id: string; allow: boolean }
  /** Pause or resume actions; speech goes on. */
  | { type: "pause"; paused: boolean }
  | { type: "stop" };

export type SessionState = "connecting" | "listening" | "thinking" | "speaking" | "acting" | "paused" | "ended";

/** What an action does, for the overlay's drawing: one per `computer` line, `element` for `ui_act`. */
export type ActionKind = "pointer" | "click" | "drag" | "scroll" | "type" | "key" | "wait" | "element";

export type ActionEvent = {
  type: "action";
  id: string;
  phase: "start" | "done" | "cancelled" | "failed";
  kind: ActionKind;
  /** A few words for the overlay ("click Save", "type 12 characters"). */
  label: string;
  /** Where on the screen, as fractions: a point and, for an element, its box. */
  at?: { x: number; y: number };
  box?: { x: number; y: number; w: number; h: number };
};

export type NoteEvent = { type: "note"; id: string; text: string; /** Fractions of the screen; omitted = the overlay's default corner. */ x?: number; y?: number };

/** Session core → client, as JSON text. Binary frames are the model's speech (PCM, `ready.audio.sampleRate`). */
export type ServerMessage =
  /** `display`: the captured display's id as the helper reports it (macOS: the CGDirectDisplayID, which is Electron's `Display.id`), when it does. */
  | { type: "ready"; id: string; model: string; input: boolean; ax: boolean; screen: { width: number; height: number }; display?: number; audio: { sampleRate: number } }
  | { type: "state"; state: SessionState; reason?: string }
  /** `text` is the whole line so far: it replaces the line's last caption; `final` ends the line. */
  | { type: "caption"; role: "user" | "assistant"; text: string; final: boolean }
  | ActionEvent
  | NoteEvent
  | { type: "notes.clear" }
  | { type: "confirm"; id: string; question: string }
  /** The question `id` is settled, however: the card goes (`answer`: from the client or said aloud). */
  | { type: "confirm.done"; id: string; allow: boolean; reason: "answer" | "timeout" | "interrupt" | "ended" }
  /**
   * The session checked the model's finished turn against what was done (docs/livedesk.md#the-claim-check):
   * since the person's last request nothing in an app was changed, so the model was asked to check and
   * correct itself. `text`: the same in English, for a client without words of its own.
   */
  | { type: "check"; text: string }
  /**
   * The Operator's progress (docs/livedesk.md#the-operator): `started` with the task, `step` with what it does
   * now (its step number), `done` with how it ended (`outcome`) and its summary; `front` when a window was brought
   * forward briefly (docs/livedesk.md#brief-front), `ms` how long it was in front. `text`: the Server's words, in English.
   */
  | { type: "operator"; phase: "started" | "step" | "done" | "front"; text: string; step?: number; outcome?: OperatorOutcome; ms?: number }
  /** Drop the speech still queued for the speaker (the person spoke over it). */
  | { type: "flush" }
  | { type: "error"; code: "invalid_request" | "local_only" | "no_model" | "no_host" | "unavailable" | "busy"; message: string }
  | { type: "closed"; reason: string };

// ───────────────────────────── the status ─────────────────────────────

/** `GET /api/livedesk/status` (api.ts): whether a session could open now, and if not, why. */
export type LivedeskStatus = {
  ok: true;
  /** SPACE_LIVEDESK=1. */
  on: boolean;
  /** The voice model a session would use: the realtime model, or the cascade's chat model. */
  model?: string;
  /** Which voice that is (docs/livedesk.md#cascade): a realtime model, or the cascade of speech recognition, a chat model and speech synthesis. Absent in the dry run. */
  voice?: "realtime" | "cascade";
  /**
   * The Operator (docs/livedesk.md#the-operator): `on` when the voice model hands screen work to it, its model,
   * and `note` saying why the session runs in single-model mode when it is off.
   */
  operator: { on: boolean; model?: string; note?: string };
  viewOnly: boolean;
  /** A session is open now. */
  active: boolean;
  idleMs: number;
  maxMs: number;
  /** Why a session cannot open, in words; empty when it can. */
  missing: string[];
};
