import type { Quality, SourceDisplay, SourceRef, SourceWindow } from "../../space/desktop/protocol.ts";
import type { Key } from "../messages.ts";

/**
 * The Desktop window's rules that need no DOM (docs/desktop.md#the-viewer): what a machine's card
 * says, an ended session's reason in words, the recent sessions of every machine as one list, the
 * keys a Mac sends to another system, the picture's size on the stage, the sources a host offers and
 * a switch's reason in words, and the choices remembered per machine. Desktop.tsx and DesktopViews.tsx
 * draw them; desktop-rules.test.ts pins them.
 */

export type { Quality, SourceDisplay, SourceRef, SourceWindow };
export type SourceKind = "displays" | "windows";
export type Link = "mesh-direct" | "mesh-relay" | "hub";
export type Machine = { name: string; peer?: string; enabled: boolean; health: "ok" | "down"; link?: Link };
export type DeskRecord = { id: string; startedAt: number; endedAt?: number; reason?: string; path: string; mode: string; agent: string; frames: number; bytes: number };
/** `GET /api/desktop` (or a peer's): fields a host that predates them leaves out are optional. */
export type DeskStatus = {
  enabled: boolean;
  probing?: boolean;
  source?: string;
  encoder?: string;
  modes: string[];
  missing: string[];
  viewOnly: boolean;
  passphrase: boolean;
  idleMs?: number;
  maxSessions?: number;
  active?: number;
  platform?: string;
  /** The host's system has a desktop host, whether or not it is enabled; absent from an older host. */
  supported?: boolean;
  locked?: boolean | null;
  unlock?: boolean;
  /** A session shows the lock screen, and the password is typed there (X11); absent from an older host, which refused. */
  lockShown?: boolean;
  /** The host can lock its screen for the viewer (Linux); absent from an older host, which offered it on Linux only in effect. */
  lockable?: boolean;
  qualities?: Quality[];
  /** The panel asking is on this very machine: its card is the screen being looked at. Absent from an older host. */
  here?: boolean;
  /** What a viewer may pick to watch besides the main display (macOS); absent where the host offers nothing or predates sources. */
  sources?: SourceKind[];
  /** macOS: the program the grants go to, as System Settings lists it; absent from an older host, whose program was bun. */
  program?: string;
  machines: Machine[];
  recent?: DeskRecord[];
};

export const QUALITIES: Quality[] = ["auto", "full", "sharp", "balanced", "smooth"];
export type Scale = "fit" | "fill" | "native";
export const SCALES: Scale[] = ["fit", "fill", "native"];

// ---------------------------------------------------------------- a machine's card

export type MachineState = "ready" | "lockedAuto" | "lockedShown" | "lockedManual" | "checking" | "off" | "unsupported" | "down";

/** The probe's line for a system with no desktop host yet (src/space/desktop/helper.ts), read from an older host without `supported`. */
const NO_HOST = /^no desktop host for /;

/** Whether the host's system has no desktop host: its `supported`, else (an older host) the probe's line. */
export const unsupportedHost = (st?: DeskStatus): boolean => (st?.supported !== undefined ? st.supported === false : Boolean(st?.missing.some((x) => NO_HOST.test(x))));

/**
 * What a machine's card says. `st` is that machine's own status (this machine's, or the peer's
 * fetched separately), unknown when it was not fetched or failed: then the machine list's word stands.
 */
export function machineState(m: Machine, st?: DeskStatus): MachineState {
  if (m.health !== "ok") return "down";
  if (unsupportedHost(st)) return "unsupported";
  if (!m.enabled) return st?.probing ? "checking" : "off";
  if (st?.locked === true) return st.unlock ? "lockedAuto" : st.lockShown ? "lockedShown" : "lockedManual";
  return "ready";
}

const LOCKED: readonly MachineState[] = ["lockedAuto", "lockedShown", "lockedManual"];

/** A locked screen still connects: the host unlocks it, shows it, or answers `screen locked` in words. */
export const connectable = (s: MachineState): boolean => s === "ready" || LOCKED.includes(s);

export const stateKey: Record<MachineState, Key> = {
  ready: "desk.state.ready",
  lockedAuto: "desk.state.lockedAuto",
  lockedShown: "desk.state.lockedShown",
  lockedManual: "desk.state.lockedManual",
  checking: "desk.state.checking",
  off: "desk.state.off",
  unsupported: "desk.state.unsupported",
  down: "desk.state.down",
};

/** The dot's colour class for a state. */
export const stateTone = (s: MachineState): "ok" | "warn" | "idle" | "bad" => (s === "ready" ? "ok" : LOCKED.includes(s) ? "warn" : s === "down" ? "bad" : "idle");

/** Where the machine is, from its peer name and the link the hub reports; none when unknown. */
export function whereKey(m: Machine): Key | undefined {
  if (!m.peer) return "desk.where.local";
  if (m.link === "mesh-direct") return "desk.where.direct";
  if (m.link === "mesh-relay") return "desk.where.relay";
  if (m.link === "hub") return "desk.where.hub";
  return undefined;
}

/** The host shows a virtual screen of its own (SPACE_DESKTOP_VIRTUAL), not the screen at the machine. */
export const isVirtual = (st?: { source?: string } | null): boolean => st?.source === "virtual";

export type Os = "linux" | "mac" | "windows" | "unknown";
export const osOf = (platform?: string): Os => (platform === "linux" ? "linux" : platform === "darwin" ? "mac" : platform === "win32" ? "windows" : "unknown");

// ---------------------------------------------------------------- why a session ended

/**
 * An end reason (the host's `closed`, the socket's close reason, an audit row's `reason`) as a
 * sentence key. `detail` is the host's own words, shown after a sentence that cannot say it all.
 */
export function reasonKey(reason?: string): { key: Key; detail?: string } {
  const r = (reason ?? "").trim();
  if (!r) return { key: "desk.why.unknown" };
  const exact: Record<string, Key> = {
    idle: "desk.why.idle",
    killed: "desk.why.killed",
    shutdown: "desk.why.shutdown",
    closed: "desk.why.closed",
    lost: "desk.why.lost",
    dropped: "desk.why.dropped",
    "screen locked": "desk.why.locked",
    "screen locked: unlock failed": "desk.why.unlockFailed",
    "locked by the viewer": "desk.why.lockedByViewer",
    "passphrase wrong": "desk.why.passWrong",
    "frames too large for the path": "desk.why.tooLarge",
  };
  const k = exact[r];
  if (k) return { key: k };
  if (r.includes("declined")) return { key: "desk.why.declined" };
  if (r.includes("nobody answered")) return { key: "desk.why.noAnswer" };
  if (r.includes("the portal refused")) return { key: "desk.why.portal", detail: r };
  if (r.startsWith("helper exited") || r.startsWith("helper:")) return { key: "desk.why.helper", detail: r };
  if (r.startsWith("desktop is not enabled")) return { key: "desk.why.off" };
  return { key: "desk.why.unknown", detail: r };
}

// ---------------------------------------------------------------- a dropped connection

/** The waits before each attempt to reconnect after a drop, well inside the host's 30 s relock grace. */
export const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000];

/** Reasons that are the host's answer, not a broken path: connecting again would get the same answer. */
const ANSWERS = new Set(["screen locked", "screen locked: unlock failed", "locked by the viewer", "idle", "killed", "shutdown", "closed", "frames too large for the path"]);

/**
 * Whether a session that closed by itself (the viewer did not leave) is tried again: not when the
 * host said why (a `closed` or `error` message), nor for a reason that is an answer (above, a
 * passphrase, the helper's own words); a socket that just dropped, or a bridge that failed on the way, is.
 */
export function reconnects(reason: string | undefined, hostSaid: boolean): boolean {
  if (hostSaid) return false;
  const r = (reason ?? "").trim();
  if (ANSWERS.has(r) || r.startsWith("passphrase") || r.startsWith("helper") || r.startsWith("desktop is not enabled")) return false;
  const k = reasonKey(r).key;
  return k === "desk.why.unknown" || k === "desk.why.dropped";
}

// ---------------------------------------------------------------- recent sessions

export type RecentRow = DeskRecord & { machine: string };

/** Every status's recent rows as one list, newest first, at most `limit`; a row seen twice (the same id from two answers) once. */
export function mergeRecent(lists: { machine: string; recent?: DeskRecord[] }[], limit = 6): RecentRow[] {
  const seen = new Set<string>();
  const rows: RecentRow[] = [];
  for (const l of lists)
    for (const r of l.recent ?? []) {
      const id = `${l.machine}\u0000${r.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      rows.push({ ...r, machine: l.machine });
    }
  return rows.sort((a, b) => b.startedAt - a.startedAt).slice(0, limit);
}

// ---------------------------------------------------------------- keys

/** A Mac viewer, by what the browser says it runs on. */
export function isMacViewer(nav: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } } | undefined): boolean {
  if (!nav) return false;
  const p = nav.userAgentData?.platform || nav.platform || "";
  if (p) return /^mac/i.test(p);
  return /Macintosh|Mac OS X/.test(nav.userAgent ?? "");
}

/** Whether "lock and disconnect" is offered: the host says it can lock, or an older host without the field runs Linux. */
export const offersLock = (status?: { lockable?: boolean; platform?: string } | null): boolean => (typeof status?.lockable === "boolean" ? status.lockable : status?.platform === "linux");

/** Whether "⌘ as Ctrl" is offered: a Mac viewer on a host that is not a Mac (a host of unknown system too). */
export const offersMetaAsCtrl = (macViewer: boolean, hostPlatform?: string): boolean => macViewer && hostPlatform !== "darwin";

/** A key's code as the host gets it: with "⌘ as Ctrl" on, the Command keys are the Control keys. */
export function mapKeyCode(code: string, metaAsCtrl: boolean): string {
  if (!metaAsCtrl) return code;
  return code === "MetaLeft" ? "ControlLeft" : code === "MetaRight" ? "ControlRight" : code;
}

/** The combinations a browser keeps to itself, sent as buttons. */
export const SPECIAL_KEYS: { id: string; label: Key; codes: string[] }[] = [
  { id: "cad", label: "desk.key.ctrlAltDel", codes: ["ControlLeft", "AltLeft", "Delete"] },
  { id: "super", label: "desk.key.super", codes: ["MetaLeft"] },
  { id: "alttab", label: "desk.key.altTab", codes: ["AltLeft", "Tab"] },
  { id: "esc", label: "desk.key.esc", codes: ["Escape"] },
  { id: "print", label: "desk.key.print", codes: ["PrintScreen"] },
  { id: "taskmgr", label: "desk.key.ctrlShiftEsc", codes: ["ControlLeft", "ShiftLeft", "Escape"] },
];

/** The most text one `text` message carries (the host types at most this much). */
export const MAX_TEXT = 2000;
export function clipText(text: string): { text: string; cut: boolean } {
  const chars = [...text];
  return chars.length > MAX_TEXT ? { text: chars.slice(0, MAX_TEXT).join(""), cut: true } : { text, cut: false };
}

// ---------------------------------------------------------------- the picture on the stage

/**
 * The canvas's CSS size on a stage: `fit` inside it and never above 1:1, `fill` inside it at any
 * size, `native` at 1:1 (CSS pixels; the stage scrolls). The canvas's box is the drawn picture, so
 * pointer fractions read from its bounding rect stay right in every scale.
 */
export function pictureSize(stage: { w: number; h: number }, pic: { w: number; h: number }, scale: Scale): { w: number; h: number } {
  if (!pic.w || !pic.h) return { w: 0, h: 0 };
  if (scale === "native" || !stage.w || !stage.h) return { w: pic.w, h: pic.h };
  let k = Math.min(stage.w / pic.w, stage.h / pic.h);
  if (scale === "fit") k = Math.min(k, 1);
  return { w: Math.max(1, Math.floor(pic.w * k)), h: Math.max(1, Math.floor(pic.h * k)) };
}

// ---------------------------------------------------------------- the cursor

/**
 * The host's pointer as the viewer draws it (docs/desktop.md#the-cursor): a PNG of `imageWidth` by
 * `imageHeight` pixels, shown `width` by `height` picture pixels with its hot spot at `hotX`, `hotY`.
 */
export type CursorShape = { url: string; imageWidth: number; imageHeight: number; width: number; height: number; hotX: number; hotY: number };

/** The smallest and largest a drawn cursor gets, in CSS pixels (a browser ignores a CSS cursor over 128). */
const CURSOR_MIN = 12;
const CURSOR_MAX = 96;

/**
 * The cursor's CSS size and hot spot at `k` CSS pixels per picture pixel: the size it has in the picture,
 * so it matches what the host shows in every scale, but never under CURSOR_MIN nor over CURSOR_MAX.
 */
export function cursorBox(shape: Pick<CursorShape, "width" | "height" | "hotX" | "hotY">, k: number): { w: number; h: number; hotX: number; hotY: number } {
  const big = Math.max(shape.width, shape.height, 0.5);
  const s = Math.min(Math.max(Number.isFinite(k) && k > 0 ? k : 1, CURSOR_MIN / big), CURSOR_MAX / big);
  const w = shape.width * s;
  const h = shape.height * s;
  return { w, h, hotX: Math.min(Math.round(shape.hotX * s), Math.max(0, Math.ceil(w) - 1)), hotY: Math.min(Math.round(shape.hotY * s), Math.max(0, Math.ceil(h) - 1)) };
}

/**
 * The CSS `cursor` that draws the host's shape at the viewer's own pointer, so it moves with the hand at
 * once: the PNG at the resolution that makes it `cursorBox` wide (sharp on a HiDPI screen), its hot spot,
 * and `fallback` for a browser that refuses the image.
 */
export function cursorCss(shape: CursorShape, k: number, fallback = "crosshair"): string {
  const b = cursorBox(shape, k);
  const res = Math.round((shape.imageWidth / Math.max(b.w, 0.5)) * 1000) / 1000;
  return `-webkit-image-set(url("${shape.url}") ${res}x) ${b.hotX} ${b.hotY}, ${fallback}`;
}

// ---------------------------------------------------------------- sources

/** The program a Mac host's grants go to: its status's, else `bun`, which an older host's helper ran under. */
export const macProgram = (st?: { program?: string }): string => st?.program || "bun";

/** The kinds of source a host offers the viewer (only these two names, in this order). */
export const sourceKinds = (st?: { sources?: string[] }): SourceKind[] => (["displays", "windows"] as const).filter((k) => st?.sources?.includes(k));

/** Whether `ref` is what the session captures now. */
export const sameSource = (a: SourceRef | undefined, b: SourceRef): boolean => !!a && (b.window !== undefined ? a.window === b.window : a.window === undefined && a.display === b.display);

/** A display's line in the menu: its name, and its pixels as a hint. */
export const displayHint = (d: SourceDisplay): string => (d.pixelWidth && d.pixelHeight ? `${d.pixelWidth}×${d.pixelHeight}` : d.width && d.height ? `${d.width}×${d.height}` : "");

/** The windows in the menu: those on screen first, then by app and title; the host's own order within. */
export function sortWindows(ws: SourceWindow[]): SourceWindow[] {
  return ws.map((w, i) => ({ w, i })).sort((a, b) => Number(b.w.onScreen) - Number(a.w.onScreen) || a.w.app.localeCompare(b.w.app) || a.i - b.i).map((x) => x.w);
}

/**
 * A switch the host made by itself, or one that did not go as asked, in words for a passing chip; null
 * when there is nothing to say (a switch as asked, a window that changed size). `detail` is the host's
 * own words for a reason with no sentence of its own.
 */
export function sourceReasonKey(reason?: string): { key: Key; detail?: string } | null {
  const r = (reason ?? "").trim();
  if (!r || r === "resized") return null;
  if (r === "window closed") return { key: "desk.src.windowClosed" };
  if (/^no window /.test(r)) return { key: "desk.src.windowGone" };
  if (/^no display /.test(r)) return { key: "desk.src.displayGone" };
  return { key: "desk.src.fellBack", detail: r };
}

/**
 * The body of a session's request. A new session asks for the display remembered for the machine (a
 * window's id does not outlive the window, so windows are not remembered); a reconnection or a quality
 * change keeps what the session showed. Only kinds the host offers; nothing for a host without sources.
 */
export function sessionBody(quality: Quality, st: { sources?: string[] } | undefined, prefs: { display?: number }, keep?: SourceRef): Record<string, unknown> {
  const kinds = sourceKinds(st);
  if (keep?.window !== undefined && kinds.includes("windows")) return { quality, window: keep.window };
  if (keep?.display !== undefined && kinds.length) return { quality, display: keep.display };
  if (prefs.display !== undefined && kinds.includes("displays")) return { quality, display: prefs.display };
  return { quality };
}

// ---------------------------------------------------------------- numbers

export const fmtRate = (kbps: number): string => (kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbit/s` : `${Math.round(kbps)} kbit/s`);
/** An encoder element's name as people know it: `x264enc` is x264. */
export const encoderName = (e?: string | null): string => (e ? e.replace(/enc$/, "") : "");

// ---------------------------------------------------------------- remembered choices

/** `display`: the display last picked on that machine (its host's id), asked for when a session opens. */
export type Prefs = { quality: Quality; viewOnly: boolean; scale: Scale; metaAsCtrl: boolean; stats: boolean; display?: number };
export const DEFAULT_PREFS: Prefs = { quality: "auto", viewOnly: false, scale: "fit", metaAsCtrl: true, stats: false };
export const PREFS_KEY = "desktop-prefs";

type Store = { getItem(k: string): string | null; setItem(k: string, v: string): void };

/** One machine's choices, the defaults for anything missing or unreadable. */
export function loadPrefs(store: Store | undefined, machine: string): Prefs {
  try {
    const all = JSON.parse(store?.getItem(PREFS_KEY) ?? "{}") as Record<string, Partial<Prefs>>;
    const p = all?.[machine] ?? {};
    return {
      quality: QUALITIES.includes(p.quality as Quality) ? (p.quality as Quality) : DEFAULT_PREFS.quality,
      viewOnly: typeof p.viewOnly === "boolean" ? p.viewOnly : DEFAULT_PREFS.viewOnly,
      scale: SCALES.includes(p.scale as Scale) ? (p.scale as Scale) : DEFAULT_PREFS.scale,
      metaAsCtrl: typeof p.metaAsCtrl === "boolean" ? p.metaAsCtrl : DEFAULT_PREFS.metaAsCtrl,
      stats: typeof p.stats === "boolean" ? p.stats : DEFAULT_PREFS.stats,
      ...(typeof p.display === "number" && Number.isInteger(p.display) && p.display >= 0 ? { display: p.display } : {}),
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function savePrefs(store: Store | undefined, machine: string, prefs: Prefs): void {
  try {
    let all: Record<string, Prefs> = {};
    try {
      const parsed = JSON.parse(store?.getItem(PREFS_KEY) ?? "{}");
      if (parsed && typeof parsed === "object") all = parsed;
    } catch {
      /* a broken entry is replaced */
    }
    all[machine] = prefs;
    store?.setItem(PREFS_KEY, JSON.stringify(all));
  } catch {
    /* storage blocked: the choice lasts for this page */
  }
}

/** The host's lowest video bitrate (rate.ts RATE_FLOOR_KBPS). */
const LOWEST_KBPS = 300;
/**
 * Whether the path cannot carry even the lowest video: the host is at its floor and still held for more
 * than half the time. A long delay alone is not that: video over a far path arrives late but moves, and
 * pictures would arrive as late and move less (docs/desktop.md#two-modes).
 */
export function videoDoesNotFit(i: { held?: number; targetKbps?: number }): boolean {
  return i.targetKbps !== undefined && i.targetKbps <= LOWEST_KBPS && (i.held ?? 0) > 0.5;
}
