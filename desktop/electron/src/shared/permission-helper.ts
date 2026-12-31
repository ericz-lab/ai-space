/**
 * The permission helper's rules (docs/electron-desktop.md#the-permission-helper): on macOS a small
 * panel beside System Settings holds this app's icon, to drag into the list of Accessibility or
 * Screen & System Audio Recording. Which permissions it is for, which bundle is dragged, where the
 * panel stands, when it leaves, and what it says. Pure; the flow is src/main/permission-helper.ts,
 * the window src/main/features/permission-helper.ts, its page src/renderer/permission-helper/.
 */
import type { Rect } from "./overlay.ts";
import type { Platform } from "./platform.ts";
import type { Grant, PermissionKind } from "./voice.ts";

/** What System Settings takes a dropped app for. The microphone's list takes none: only the system's prompt adds an app there. */
/** `files`: Full Disk Access, for the browser's "Import from Chrome" (main/browser/chrome-import.ts). */
export type HelpKind = "accessibility" | "screen" | "files";

export const helps = (platform: Platform, kind: PermissionKind | HelpKind): kind is HelpKind => platform === "darwin" && (kind === "accessibility" || kind === "screen" || kind === "files");

/**
 * The .app this process runs from, by its executable (`<bundle>.app/Contents/MacOS/<name>`): what is
 * dragged, never a path from a page. Null when it is in none, and for a copy macOS runs from a
 * read-only stand-in place (App Translocation: opened from the downloads without being moved): that
 * path is gone after a restart, so a grant given to it would not last.
 */
export function bundleOf(execPath: string): string | null {
  const m = /^(\/.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath);
  return m && !m[1]!.includes("/AppTranslocation/") ? m[1]! : null;
}

/** The app's name as the person sees it in Finder and in the list. */
export const bundleName = (bundle: string) => bundle.slice(bundle.lastIndexOf("/") + 1).replace(/\.app$/, "");

// ---------------------------------------------------------------- System Settings' window

/** One look at System Settings: whether it runs, where its window is (null: it has none), and whether that is on screen now. */
export type SettingsLook = { running: boolean; window: Rect | null; onScreen: boolean };

/** A line of the watch (src/main/mac/settings-watch.ts); null for anything else. */
export function parseLook(line: string): SettingsLook | null {
  const m = /^([01]) ([01])(?: (-?\d+) (-?\d+) (\d+) (\d+))?$/.exec(line.trim());
  if (!m) return null;
  const window = m[3] === undefined ? null : { x: Number(m[3]), y: Number(m[4]), width: Number(m[5]), height: Number(m[6]) };
  return { running: m[1] === "1", window, onScreen: !!window && m[2] === "1" };
}

/** How long System Settings may take to start before the panel leaves. */
export const START_GRACE_MS = 15_000;
/** Quit, after it was seen: a moment, for a restart of it. */
export const GONE_MS = 1500;
/** Its window off the screen (closed, minimized, on another Space) for this long is taken as closed. */
export const AWAY_MS = 10_000;

/**
 * Whether the panel leaves because System Settings did. `openedAt` is when its pane was asked for,
 * `seenAt` when its window was last on screen, `ranAt` when it last ran. With no look at all (the
 * watch does not work here) the panel stays until it is closed.
 */
export function settingsLeft(o: { now: number; openedAt: number; seenAt?: number; ranAt?: number; look?: SettingsLook }): boolean {
  if (!o.look || o.look.onScreen) return false;
  if (o.seenAt === undefined) return !o.look.running && o.now - o.openedAt >= START_GRACE_MS;
  if (!o.look.running) return o.now - (o.ranAt ?? o.seenAt) >= GONE_MS;
  return o.now - o.seenAt >= AWAY_MS;
}

// ---------------------------------------------------------------- where the panel stands

export const HELPER = { width: 264, minHeight: 80, maxHeight: 480, gap: 12 } as const;

/** Which side of System Settings the panel is on (its arrow points back); none when it stands alone or over it. */
export type Side = "right" | "left" | "below";
export type Place = { x: number; y: number; side?: Side };

const clamp = (v: number, lo: number, hi: number) => Math.round(Math.max(lo, Math.min(v, Math.max(lo, hi))));

/** Beside the window: to its right, else its left, both level with its middle, else below it; always inside the work area. */
export function placeBeside(o: { window: Rect; work: Rect; width: number; height: number; gap?: number }): Place {
  const { window: w, work, width, height } = o;
  const gap = o.gap ?? HELPER.gap;
  const inX = (x: number) => clamp(x, work.x, work.x + work.width - width);
  const inY = (y: number) => clamp(y, work.y, work.y + work.height - height);
  const y = inY(w.y + (w.height - height) / 2);
  const right = w.x + w.width + gap;
  if (right >= work.x && right + width <= work.x + work.width) return { x: Math.round(right), y, side: "right" };
  const left = w.x - gap - width;
  if (left >= work.x && left + width <= work.x + work.width) return { x: Math.round(left), y, side: "left" };
  const x = inX(w.x + (w.width - width) / 2);
  const below = w.y + w.height + gap;
  if (below >= work.y && below + height <= work.y + work.height) return { x, y: Math.round(below), side: "below" };
  // No room on any side (a large window on a small display): over its right edge, beside the list.
  return { x: inX(right), y };
}

/** With no window to stand beside: the right edge of the work area, level with its middle. */
export function placeAlone(o: { work: Rect; width: number; height: number }): Place {
  return { x: Math.round(o.work.x + Math.max(0, o.work.width - o.width - 24)), y: clamp(o.work.y + (o.work.height - o.height) / 2, o.work.y, o.work.y + o.work.height - o.height) };
}

/** Moved by the person: it keeps that place relative to the window as the window moves, inside the work area. */
export function placeKept(o: { window: Rect; offset: { x: number; y: number }; work: Rect; width: number; height: number }): Place {
  return {
    x: clamp(o.window.x + o.offset.x, o.work.x, o.work.x + o.work.width - o.width),
    y: clamp(o.window.y + o.offset.y, o.work.y, o.work.y + o.work.height - o.height),
  };
}

// ---------------------------------------------------------------- the permission

/** `drag`: not allowed yet; `restart`: allowed, but not to this running process; `allowed`: works now. */
export type HelpPhase = "drag" | "restart" | "allowed";

/**
 * Accessibility reaches a running app at once. Screen Recording may not: macOS answers a process
 * from what it knew when the process first asked, so a new process of this app is asked as well
 * (`fresh`), and allowed there but not here means a restart.
 */
export function phaseOf(kind: HelpKind, own: Grant | undefined, fresh: boolean | undefined): HelpPhase {
  if (own === "granted") return "allowed";
  return kind === "screen" && fresh ? "restart" : "drag";
}

export const POLL_MS = 1000;
/** How often a new process is asked (Screen Recording only): it costs a process each time. */
export const FRESH_MS = 2000;
/** How long the panel waits unseen for System Settings' window before it shows alone. */
export const REVEAL_MS = 2500;
/** How long "Allowed" shows before the panel closes. */
export const ALLOWED_MS = 1600;

/** Flags that ask for one thing at a launch; a restart must not do it again, nor start without its window. */
const ONCE = /^(--(hidden|dictate|note|livedesk|quick-chat|quick-order)$|--(route|open)=|aispace:)/i;

/** The arguments of the restarted client: this run's (`process.argv` without the executable), less what was asked once. */
export const restartArgs = (args: readonly string[]) => args.filter((a) => !ONCE.test(a));

// ---------------------------------------------------------------- the panel's page

export type PermissionHelperView = {
  lang: "en" | "zh";
  dark: boolean;
  kind: HelpKind;
  phase: HelpPhase;
  /** The app's name in the list, and its icon (a data: picture; the page draws none until it came). */
  app: string;
  icon?: string;
  side?: Side;
};

/** `window.permissionHelper`, the panel's bridge (src/preload/permission-helper.ts). */
export type PermissionHelperBridge = {
  onView(fn: (v: PermissionHelperView) => void): void;
  /** The height the page needs (CSS px). */
  resize(height: number): void;
  /** The icon is being dragged: the main process starts the file drag, of the bundle it knows. */
  drag(): void;
  /** The pointer is over the panel, or left it: Esc closes it only meanwhile (the panel never has the keyboard). */
  over(on: boolean): void;
  close(): void;
  /** Screen Recording allowed, not yet to this process: quit and open again. */
  restart(): void;
};

/** The bridge's channels (ipcMain side: src/main/features/permission-helper.ts). */
export const PH = {
  view: "permission-helper:view",
  resize: "permission-helper:resize",
  drag: "permission-helper:drag",
  over: "permission-helper:over",
  close: "permission-helper:close",
  restart: "permission-helper:restart",
} as const;

/** The command other features run (`ctx.commands.run(PERMISSION_HELP, …)`) from a click; `done` once the panel is gone. */
export const PERMISSION_HELP = "permission.help";
export type PermissionHelp = { kind: HelpKind; done?: (granted: boolean) => void };
