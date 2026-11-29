/**
 * Downloads (docs/electron-desktop.md#downloads; src/main/features/downloads.ts): the list of this
 * run's downloads as the bar shows it, the brief notices, the progress the Dock and the taskbar
 * show, what a failure says, what a page opened only to carry a download becomes, Preferences ›
 * Downloads, and the log line. Pure: no Electron, no DOM.
 *
 * The list is per run and never written to disk. A download's address is kept only in the main
 * process's memory (for Retry); the list the window gets, and the log, carry its name, size and
 * origin, never its path or query (a presigned address holds a token).
 */
import { origin } from "../core/url.ts";

export type DownloadState = "running" | "done" | "failed" | "cancelled";

/** Why a download failed, as far as the client can tell: the folder refused it, the connection broke, or the server gave no file. */
export type DownloadFailure = "folder" | "network" | "server";

export type DownloadView = {
  id: string;
  /** The file's name in the folder ("report (1).pdf"). */
  name: string;
  /** The name the server or page gave ("report.pdf"): two downloads of one file share it. */
  asked: string;
  /** Where it came from: an origin (`https://space.example`), `blob`, `data`, or "" when unknown. */
  from: string;
  received: number;
  /** 0 when the server did not say. */
  total: number;
  state: DownloadState;
  failure?: DownloadFailure;
  /** The file on disk (shown as Open and Show in Folder). Empty until a save dialog picked one. */
  path: string;
  /** The folder's own name, as a notice says it ("Saved to Downloads"). */
  folder: string;
  startedAt: number;
  endedAt?: number;
};

/** A brief notice in the bar: a download started, started again while the same file runs, saved, failed. */
export type DownloadToast = { seq: number; id: string; kind: "start" | "again" | "done" | "failed" };

export type DownloadsView = {
  items: DownloadView[];
  toast: DownloadToast | null;
  /** Bumped when the list should open by itself (Preferences › Open the list when a download starts). */
  openSeq: number;
  /** The progress shown on the Dock, the taskbar or the launcher (`setProgressBar`): -1 none, 0–1, 2 unknown size. */
  progress: number;
  /** The folder files are saved to, and its name. */
  folder: string;
  folderName: string;
  /** The folder is the one `--downloads=<dir>` names (a development or test run), not Preferences'. */
  folderFromFlag: boolean;
};

export const EMPTY_DOWNLOADS: DownloadsView = { items: [], toast: null, openSeq: 0, progress: -1, folder: "", folderName: "", folderFromFlag: false };

/** At most this many downloads stay in the list (the oldest finished go first). */
export const MAX_ITEMS = 50;

export type DownloadEvent =
  | { type: "start"; id: string; name: string; asked: string; from: string; total: number; path: string; folder: string; at: number }
  | { type: "progress"; id: string; received: number; total: number; path?: string }
  | { type: "end"; id: string; state: "completed" | "cancelled" | "interrupted"; received: number; failure?: DownloadFailure; at: number }
  /** A failed one going on again (Retry resumed it): running, without a notice. */
  | { type: "resumed"; id: string }
  /** One finished download off the list, or every finished one without an id. */
  | { type: "clear"; id?: string };

export type DownloadsList = { items: DownloadView[]; toast: DownloadToast | null; seq: number };

export const EMPTY_LIST: DownloadsList = { items: [], toast: null, seq: 0 };

const finished = (d: DownloadView) => d.state !== "running";

/**
 * The list after an event, with the notice it brings: a start says "Downloading …", or "… again"
 * when the same file from the same place is still running (a second click is allowed, as in a
 * browser, but it must not look like nothing happened); the end says "Saved" or what failed. A
 * cancel brings no notice (the person did it) and takes away one about that download.
 */
export function reduceDownloads(list: DownloadsList, e: DownloadEvent): DownloadsList {
  const toast = (id: string, kind: DownloadToast["kind"]): Pick<DownloadsList, "toast" | "seq"> => ({ toast: { seq: list.seq + 1, id, kind }, seq: list.seq + 1 });
  switch (e.type) {
    case "start": {
      if (list.items.some((d) => d.id === e.id)) return list;
      const again = list.items.some((d) => d.state === "running" && d.asked === e.asked && d.from === e.from);
      const item: DownloadView = { id: e.id, name: e.name, asked: e.asked, from: e.from, received: 0, total: Math.max(0, e.total), state: "running", path: e.path, folder: e.folder, startedAt: e.at };
      let items = [item, ...list.items];
      // The oldest finished ones go when the list is full; running ones always stay.
      while (items.length > MAX_ITEMS) {
        const i = items.map(finished).lastIndexOf(true);
        if (i < 0) break;
        items = items.filter((_, j) => j !== i);
      }
      return { items, ...toast(e.id, again ? "again" : "start") };
    }
    case "progress": {
      const items = list.items.map((d) => (d.id === e.id && d.state === "running" ? { ...d, received: Math.max(0, e.received), total: Math.max(0, e.total), ...(e.path ? { path: e.path } : {}) } : d));
      return { ...list, items };
    }
    case "end": {
      const had = list.items.find((d) => d.id === e.id && (d.state === "running" || d.state === "failed"));
      const state: DownloadState = e.state === "completed" ? "done" : e.state === "cancelled" ? "cancelled" : "failed";
      if (!had) return list;
      // A failed one is said once; it may still end for good (cancelled when cleared, or completed).
      if (had.state === "failed" && state === "failed") return list;
      const { failure: _gone, ...was } = had;
      const ended: DownloadView = { ...was, state, received: Math.max(0, e.received), endedAt: e.at, ...(state === "failed" ? { failure: e.failure ?? "network" } : {}) };
      if (state === "done" && ended.total === 0) ended.total = ended.received;
      const items = list.items.map((d) => (d.id === e.id ? ended : d));
      if (state === "cancelled") return { ...list, items, toast: list.toast?.id === e.id ? null : list.toast };
      return { items, ...toast(e.id, state === "done" ? "done" : "failed") };
    }
    case "resumed": {
      const had = list.items.find((d) => d.id === e.id);
      if (!had || had.state !== "failed") return list;
      const { failure: _f, endedAt: _e, ...rest } = had;
      return { ...list, items: list.items.map((d) => (d.id === e.id ? { ...rest, state: "running" as const } : d)), toast: list.toast?.id === e.id ? null : list.toast };
    }
    case "clear": {
      const items = list.items.filter((d) => !finished(d) || (e.id !== undefined && d.id !== e.id));
      const toastGone = list.toast && !items.some((d) => d.id === list.toast!.id);
      return { ...list, items, toast: toastGone ? null : list.toast };
    }
  }
}

/** What runs now: how many, and the share done (null while a running one has no size). */
export function downloadsSummary(items: readonly DownloadView[]): { running: number; failed: number; fraction: number | null } {
  const running = items.filter((d) => d.state === "running");
  const failed = items.filter((d) => d.state === "failed").length;
  if (!running.length) return { running: 0, failed, fraction: null };
  if (running.some((d) => d.total <= 0)) return { running: running.length, failed, fraction: null };
  const total = running.reduce((n, d) => n + d.total, 0);
  const received = running.reduce((n, d) => n + Math.min(d.received, d.total), 0);
  return { running: running.length, failed, fraction: total > 0 ? received / total : 0 };
}

/** The value for `BrowserWindow.setProgressBar`: -1 takes it away, 0–1 a share, 2 an indeterminate bar (a size not known). */
export function progressBarValue(items: readonly DownloadView[]): number {
  const s = downloadsSummary(items);
  if (!s.running) return -1;
  return s.fraction === null ? 2 : Math.min(1, Math.max(0, s.fraction));
}

/** Where a download came from, for the list and the log: an origin only, never a path, a query or a token. */
export function downloadFrom(url: string): string {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase() ?? "";
  if (scheme === "blob") {
    const inner = origin(url.slice(5));
    return inner ?? "blob";
  }
  if (scheme === "data") return "data";
  if (scheme === "http" || scheme === "https") return origin(url) ?? "";
  if (scheme === "aispace-ui") return /^aispace-ui:\/\/([a-z0-9-]+)/i.exec(url)?.[0]?.toLowerCase() ?? "aispace-ui";
  return scheme;
}

/** A download's line in the client's log: its name, size and origin. */
export function downloadLogLine(what: "started" | "saved" | "failed" | "cancelled", d: { name: string; from: string; total: number; received?: number; failure?: DownloadFailure }): string {
  const size = what === "started" ? d.total : (d.received ?? d.total);
  return `download ${what}: ${d.name} (${size > 0 ? `${size} bytes` : "size unknown"}) from ${d.from || "?"}${d.failure ? `, ${d.failure}` : ""}`;
}

/** What a failure was: the folder could not be written, the connection broke part way, or the server gave nothing to save. */
export function failureOf(o: { folderWritable: boolean; received: number; total: number }): DownloadFailure {
  if (!o.folderWritable) return "folder";
  if (o.received > 0 || o.total > 0) return "network";
  return "server";
}

/**
 * What becomes of the page a download came from. A link the rules open as a new tab (a Space's
 * address leaving an app's page or the panel) or a window of the client (a `target=_blank` or
 * `window.open` on the app's own origin) cannot be known beforehand to be a file; when such a tab
 * or window never showed a page and its first load turned out to be a download, it was opened
 * only to carry it, and closes ("close-tab", "close-window"). Any page that showed something stays.
 */
export type CarrierKind = "tab" | "window" | "other";
export function carrierAction(o: { kind: CarrierKind; committed: boolean }): "close-tab" | "close-window" | "keep" {
  if (o.committed || o.kind === "other") return "keep";
  return o.kind === "tab" ? "close-tab" : "close-window";
}

/** Preferences › Downloads: the folder (the system's Downloads when unset), a save dialog for each file, the list opened at each start. */
export type DownloadSettings = { folder?: string; ask: boolean; openList: boolean };

export function parseDownloadSettings(v: unknown): DownloadSettings {
  const o = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const folder = typeof o.folder === "string" && o.folder.length > 0 && o.folder.length < 1024 && isAbsolutePath(o.folder) ? o.folder : undefined;
  return { ...(folder ? { folder } : {}), ask: o.ask === true, openList: o.openList === true };
}

/** A patch from Preferences: `ask` and `openList` as booleans, `folder` null to go back to the system's Downloads. Null when it is anything else. */
export function applyDownloadPatch(s: DownloadSettings, patch: unknown): DownloadSettings | null {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null;
  const p = patch as Record<string, unknown>;
  const keys = Object.keys(p);
  if (!keys.length || keys.some((k) => !["ask", "openList", "folder"].includes(k))) return null;
  if ("ask" in p && typeof p.ask !== "boolean") return null;
  if ("openList" in p && typeof p.openList !== "boolean") return null;
  if ("folder" in p && p.folder !== null) return null;
  const next: DownloadSettings = { ask: "ask" in p ? (p.ask as boolean) : s.ask, openList: "openList" in p ? (p.openList as boolean) : s.openList };
  if (!("folder" in p) && s.folder) next.folder = s.folder;
  return next;
}

/** An absolute path on macOS, Linux (`/…`) or Windows (`C:\…`, `\\server\share`). */
export const isAbsolutePath = (p: string) => p.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");

/** A folder's own name, the last part of its path. */
export const folderName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

/** A size as people read it: "820 KB", "4.3 MB". */
export function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = Math.max(0, n);
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const text = i === 0 ? String(Math.round(v)) : v < 10 ? v.toFixed(1).replace(/\.0$/, "") : String(Math.round(v));
  return `${text} ${units[i]}`;
}
