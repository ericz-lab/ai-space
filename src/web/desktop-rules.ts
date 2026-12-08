import type { Quality } from "../space/desktop/protocol.ts";
import type { Key } from "./messages.ts";

/**
 * The Desktop window's rules that need no DOM (docs/desktop.md#the-viewer): what a machine's card
 * says, an ended session's reason in words, the recent sessions of every machine as one list, the
 * keys a Mac sends to another system, the picture's size on the stage, and the choices remembered
 * per machine. Desktop.tsx and DesktopViews.tsx draw them; desktop-rules.test.ts pins them.
 */

export type { Quality };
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
  /** The host can lock its screen for the viewer (Linux); absent from an older host, which offered it on Linux only in effect. */
  lockable?: boolean;
  qualities?: Quality[];
  /** The panel asking is on this very machine: its card is the screen being looked at. Absent from an older host. */
  here?: boolean;
  machines: Machine[];
  recent?: DeskRecord[];
};

export const QUALITIES: Quality[] = ["auto", "full", "sharp", "balanced", "smooth"];
export type Scale = "fit" | "fill" | "native";
export const SCALES: Scale[] = ["fit", "fill", "native"];

// ---------------------------------------------------------------- a machine's card

export type MachineState = "ready" | "lockedAuto" | "lockedManual" | "checking" | "off" | "unsupported" | "down";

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
  if (st?.locked === true) return st.unlock ? "lockedAuto" : "lockedManual";
  return "ready";
}

/** A locked screen still connects: the host unlocks it, or answers `screen locked` in words. */
export const connectable = (s: MachineState): boolean => s === "ready" || s === "lockedAuto" || s === "lockedManual";

export const stateKey: Record<MachineState, Key> = {
  ready: "desk.state.ready",
  lockedAuto: "desk.state.lockedAuto",
  lockedManual: "desk.state.lockedManual",
  checking: "desk.state.checking",
  off: "desk.state.off",
  unsupported: "desk.state.unsupported",
  down: "desk.state.down",
};

/** The dot's colour class for a state. */
export const stateTone = (s: MachineState): "ok" | "warn" | "idle" | "bad" => (s === "ready" ? "ok" : s === "lockedAuto" || s === "lockedManual" ? "warn" : s === "down" ? "bad" : "idle");

/** Where the machine is, from its peer name and the link the hub reports; none when unknown. */
export function whereKey(m: Machine): Key | undefined {
  if (!m.peer) return "desk.where.local";
  if (m.link === "mesh-direct") return "desk.where.direct";
  if (m.link === "mesh-relay") return "desk.where.relay";
  if (m.link === "hub") return "desk.where.hub";
  return undefined;
}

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
const ANSWERS = new Set(["screen locked", "screen locked: unlock failed", "locked by the viewer", "idle", "killed", "shutdown", "closed"]);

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

// ---------------------------------------------------------------- numbers

export const fmtRate = (kbps: number): string => (kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbit/s` : `${Math.round(kbps)} kbit/s`);
/** An encoder element's name as people know it: `x264enc` is x264. */
export const encoderName = (e?: string | null): string => (e ? e.replace(/enc$/, "") : "");

// ---------------------------------------------------------------- remembered choices

export type Prefs = { quality: Quality; viewOnly: boolean; scale: Scale; metaAsCtrl: boolean; stats: boolean };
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
