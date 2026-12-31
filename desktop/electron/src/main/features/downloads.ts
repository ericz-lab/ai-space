/**
 * Downloads (docs/electron-desktop.md#downloads). Every session a page of the client runs in takes
 * part: each Space's (its app tabs and the windows they open) and the window's own (the panel's
 * frames, Quick Chat). A download is saved in the folder Settings › Downloads names (the
 * system's Downloads by default; `--downloads=<dir>` in a development or test run), under a name
 * `downloadName` makes safe and free, or where a save dialog says when "Ask where to save each
 * file" is on. Then the person sees it:
 *
 * - the list of this run's downloads (`features.downloads`, src/shared/downloads.ts), drawn by the
 *   bar's downloads button and its popover (src/renderer/shell/Downloads.tsx), with Open, Show in
 *   Folder, Cancel, Retry and Clear;
 * - a brief notice in the bar at the start and the end, also while an app's tab is in front;
 * - the progress on the Dock (macOS), the taskbar button (Windows) or the launcher (Linux, where
 *   the desktop shows one), and the Dock's Downloads stack bouncing when one is saved (macOS);
 * - a system notification when one ends while no window of the client has the focus.
 *
 * A tab or a window of the client opened only to carry a download closes itself (views.ts
 * `dropCarrier`). The address of a download stays in memory for Retry only: the list, the log and
 * the disk get its name, size and origin.
 */
import { app, BrowserWindow, dialog, type DownloadItem, Notification, type Session, session as electronSession, shell, type WebContents } from "electron";
import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { downloadName } from "../../shared/app-view.ts";
import { applyDownloadPatch, type DownloadEvent, type DownloadFailure, downloadFrom, downloadLogLine, type DownloadSettings, type DownloadsView, EMPTY_LIST, failureOf, folderName, parseDownloadSettings, progressBarValue, reduceDownloads } from "../../shared/downloads.ts";
import type { Feature } from "../ctx.ts";

declare module "../../shared/ipc.ts" {
  interface Invokes {
    "downloads.open": (id: string) => Result<true>;
    "downloads.show": (id: string) => Result<true>;
    "downloads.cancel": (id: string) => Result<true>;
    "downloads.retry": (id: string) => Result<true>;
    /** One finished download off the list, or all finished ones without an id. */
    "downloads.clear": (id?: string) => Result<true>;
    /** The folder downloads go to, opened in the system's file manager. */
    "downloads.folder": () => Result<true>;
    /** Settings › Downloads: `ask`, `openList`, or `folder: null` for the system's Downloads again. */
    "downloads.set": (patch: { ask?: boolean; openList?: boolean; folder?: null }) => Result<true>;
    /** Settings › Downloads › Change…: a folder picked in the system's dialog. */
    "downloads.pickFolder": () => Result<string | null>;
  }
}

/** How often the list is sent to the window while something runs. */
const PUBLISH_MS = 250;
/** How long a download stays interrupted before it is said to have failed (Chromium's own resumptions come within this). */
const INTERRUPTED_MS = 1500;

type Live = { item: DownloadItem; url: string; session: Session };

export const downloadsFeature: Feature = {
  name: "downloads",
  register(ctx) {
    const quiet = !!ctx.flags.screenshot;
    const settings = (): DownloadSettings => parseDownloadSettings(ctx.settings.feature("downloads"));
    const folder = () => (ctx.flags.downloads ? resolve(ctx.flags.downloads) : (settings().folder ?? app.getPath("downloads")));
    let list = EMPTY_LIST;
    let openSeq = 0;
    let serial = 0;
    const live = new Map<string, Live>();
    /** The paths of downloads still running, so a second one of the same file gets its own name. */
    const reserved = new Set<string>();

    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastProgress = -1;
    const send = () => {
      timer = null;
      const progress = progressBarValue(list.items);
      const view: DownloadsView = { items: list.items, toast: list.toast, openSeq, progress, folder: folder(), folderName: folderName(folder()), folderFromFlag: !!ctx.flags.downloads };
      ctx.state.feature("downloads", view);
      if (progress !== lastProgress) {
        lastProgress = progress;
        const win = ctx.windows.main();
        // The Dock's (macOS), the taskbar button's (Windows) and the launcher's (Linux, Unity's API) progress.
        if (win && !win.isDestroyed()) win.setProgressBar(progress);
      }
    };
    const publish = (now = false) => {
      if (now) {
        if (timer) clearTimeout(timer);
        return send();
      }
      timer ??= setTimeout(send, PUBLISH_MS);
    };
    const apply = (e: DownloadEvent, now = true) => {
      list = reduceDownloads(list, e);
      publish(now);
    };

    const writable = (dir: string) => {
      try {
        accessSync(dir, constants.W_OK);
        return true;
      } catch {
        return false;
      }
    };

    let last: Notification | null = null;
    /** A system notification when the client is not in front (a download from Quick Chat, the window hidden); on a phone always, for want of a bar to say it in. */
    const notify = (title: string, body: string, path?: string) => {
      if (quiet || (!ctx.phone && BrowserWindow.getFocusedWindow()) || !Notification.isSupported()) return;
      last?.close();
      const n = new Notification({ title, body, silent: true });
      if (path) n.on("click", () => (ctx.phone ? void shell.openPath(path) : shell.showItemInFolder(path)));
      n.show();
      if (ctx.phone) last = n;
    };

    const take = (ses: Session, item: DownloadItem, wc: WebContents | undefined) => {
      const id = `d${++serial}`;
      const url = item.getURL();
      const from = downloadFrom(url) || downloadFrom(item.getInitiatorOrigin?.() ?? "");
      const asked = item.getFilename();
      const dir = folder();
      const ask = settings().ask && !quiet;
      // A tab or window opened only for this download goes away (views.ts `dropCarrier`).
      const carried = ctx.tabs.dropCarrier(wc);
      let started = false;
      let path = "";
      const begin = () => {
        if (started) return;
        started = true;
        const name = path ? basename(path) : asked;
        apply({ type: "start", id, name, asked, from, total: item.getTotalBytes(), path, folder: path ? folderName(dirname(path)) : folderName(dir), at: Date.now() });
        ctx.log(downloadLogLine("started", { name, from, total: item.getTotalBytes() }) + (carried ? ` (its ${carried} closed)` : ""));
        if (ctx.phone) notify(ctx.i18n.t("downloadsStarting", { name }), folderName(dir));
        if (settings().openList) {
          openSeq++;
          publish(true);
        }
      };
      if (ask) {
        // The system's save dialog, in the folder of Settings; the list shows it once a place is picked.
        item.setSaveDialogOptions({ defaultPath: join(dir, downloadName(asked, (n) => existsSync(join(dir, n)))) });
      } else {
        try {
          mkdirSync(dir, { recursive: true });
        } catch {}
        const name = downloadName(asked, (n) => reserved.has(join(dir, n)) || existsSync(join(dir, n)));
        path = join(dir, name);
        reserved.add(path);
        item.setSavePath(path);
      }
      live.set(id, { item, url, session: ses });
      if (!ask) begin();
      const failureNow = () => failureOf({ folderWritable: writable(path ? dirname(path) : dir), received: item.getReceivedBytes(), total: item.getTotalBytes() });
      // Chromium resumes a broken download by itself a few times; once it gives up the item stays
      // "interrupted" (resumable, no `done`): an interruption that lasts is said as a failure.
      let broken: ReturnType<typeof setTimeout> | null = null;
      item.on("updated", (_e, state) => {
        if (!path && item.getSavePath()) path = item.getSavePath();
        begin();
        if (state === "interrupted") {
          broken ??= setTimeout(() => {
            broken = null;
            if (item.getState() !== "interrupted") return;
            const failure = failureNow();
            apply({ type: "end", id, state: "interrupted", received: item.getReceivedBytes(), failure, at: Date.now() });
            const name = list.items.find((x) => x.id === id)?.name ?? asked;
            ctx.log(downloadLogLine("failed", { name, from, total: item.getTotalBytes(), received: item.getReceivedBytes(), failure }));
            notify(ctx.i18n.t("downloadsFailedTitle", { name }), ctx.i18n.t(failure === "folder" ? "downloadsFailFolder" : failure === "server" ? "downloadsFailServer" : "downloadsFailNetwork"));
          }, INTERRUPTED_MS);
          return;
        }
        if (broken) clearTimeout(broken);
        broken = null;
        if (list.items.find((x) => x.id === id)?.state === "failed") apply({ type: "resumed", id });
        apply({ type: "progress", id, received: item.getReceivedBytes(), total: item.getTotalBytes(), ...(path ? { path } : {}) }, false);
      });
      item.once("done", (_e, state) => {
        if (broken) clearTimeout(broken);
        reserved.delete(path);
        if (!path && item.getSavePath()) path = item.getSavePath();
        // A save dialog closed without a place: nothing was started, nothing to say.
        if (!started && state === "cancelled") return void live.delete(id);
        begin();
        if (path) apply({ type: "progress", id, received: item.getReceivedBytes(), total: item.getTotalBytes(), path });
        const received = item.getReceivedBytes();
        const failure: DownloadFailure | undefined = state === "interrupted" ? failureNow() : undefined;
        apply({ type: "end", id, state, received, ...(failure ? { failure } : {}), at: Date.now() });
        // A finished one keeps its address for Retry only while it failed or was cancelled.
        if (state === "completed") live.delete(id);
        const d = list.items.find((x) => x.id === id);
        const name = d?.name ?? asked;
        if (state === "completed") {
          ctx.log(downloadLogLine("saved", { name, from, total: item.getTotalBytes(), received }));
          if (ctx.platform === "darwin" && !quiet && path) app.dock?.downloadFinished(path);
          notify(ctx.i18n.t("downloadsSavedTitle", { name }), ctx.i18n.t("downloadsSavedTo", { folder: d?.folder ?? folderName(dir) }), path);
        } else if (state === "interrupted") {
          ctx.log(downloadLogLine("failed", { name, from, total: item.getTotalBytes(), received, ...(failure ? { failure } : {}) }));
          notify(ctx.i18n.t("downloadsFailedTitle", { name }), ctx.i18n.t(failure === "folder" ? "downloadsFailFolder" : failure === "server" ? "downloadsFailServer" : "downloadsFailNetwork"));
        } else ctx.log(downloadLogLine("cancelled", { name, from, total: item.getTotalBytes(), received }));
      });
    };

    // Every session a page of the client runs in: the window's own (panel frames, Quick Chat) and each Space's.
    const hooked = new WeakSet<Session>();
    const hook = (ses: Session) => {
      if (hooked.has(ses)) return;
      hooked.add(ses);
      ses.on("will-download", (_e, item, wc) => take(ses, item, wc));
    };
    hook(electronSession.defaultSession);
    const hookAll = () => {
      for (const sp of ctx.spaces.all()) hook(sp.session);
    };
    hookAll();
    ctx.connections.onChange(hookAll);
    ctx.spaces.onChange(hookAll);
    publish(true);

    const done = (id: unknown) => (typeof id === "string" ? list.items.find((d) => d.id === id) : undefined);
    const ok = { ok: true as const, data: true as const };
    const missing = { ok: false as const, error: "no such download" };
    /** In a test run nothing is opened on the desktop: what would be is logged. */
    const desktop = (what: string, fn: () => unknown) => {
      if (quiet) return ctx.log(`downloads: ${what} (not opened in a test run)`);
      void fn();
    };

    ctx.ipc.handle("downloads.open", (_e, id) => {
      const d = done(id);
      if (!d || d.state !== "done" || !d.path) return missing;
      desktop("open", () => shell.openPath(d.path).then((err) => err && ctx.log(`downloads: open: ${err}`)));
      return ok;
    });
    ctx.ipc.handle("downloads.show", (_e, id) => {
      const d = done(id);
      if (!d || !d.path) return missing;
      desktop("show in folder", () => (existsSync(d.path) ? shell.showItemInFolder(d.path) : shell.openPath(dirname(d.path))));
      return ok;
    });
    ctx.ipc.handle("downloads.cancel", (_e, id) => {
      const d = done(id);
      const l = typeof id === "string" ? live.get(id) : undefined;
      if (!d || d.state !== "running" || !l) return missing;
      l.item.cancel();
      return ok;
    });
    ctx.ipc.handle("downloads.retry", (_e, id) => {
      const d = done(id);
      const l = typeof id === "string" ? live.get(id) : undefined;
      if (!d || (d.state !== "failed" && d.state !== "cancelled") || !l) return missing;
      // The same download goes on where Chromium can resume it; else it starts again as a new one.
      if (l.item.getState() === "interrupted" && l.item.canResume()) {
        apply({ type: "resumed", id: d.id });
        l.item.resume();
        return ok;
      }
      live.delete(d.id);
      apply({ type: "clear", id: d.id });
      l.session.downloadURL(l.url);
      return ok;
    });
    ctx.ipc.handle("downloads.clear", (_e, id) => {
      if (id !== undefined && typeof id !== "string") return missing;
      for (const d of list.items)
        if (d.state !== "running" && (id === undefined || d.id === id)) {
          // A failed one Chromium still holds (interrupted, resumable) is let go of.
          const l = live.get(d.id);
          if (l && l.item.getState() === "interrupted") l.item.cancel();
          live.delete(d.id);
        }
      apply(id === undefined ? { type: "clear" } : { type: "clear", id });
      return ok;
    });
    ctx.ipc.handle("downloads.folder", () => {
      const dir = folder();
      desktop("open the folder", () => {
        try {
          mkdirSync(dir, { recursive: true });
        } catch {}
        return shell.openPath(dir);
      });
      return ok;
    });
    ctx.ipc.handle("downloads.set", async (_e, patch) => {
      const next = applyDownloadPatch(settings(), patch);
      if (!next) return { ok: false, error: "invalid downloads settings" };
      await ctx.settings.setFeature("downloads", next);
      publish(true);
      return ok;
    });
    ctx.ipc.handle("downloads.pickFolder", async (e) => {
      // Asked for by the window's page, or by the settings view on it, which is no window's own page.
      const win = BrowserWindow.fromWebContents(e.sender) ?? ctx.windows.main();
      const opts = { defaultPath: folder(), properties: ["openDirectory" as const, "createDirectory" as const] };
      const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      const picked = r.canceled ? undefined : r.filePaths[0];
      if (!picked) return { ok: true, data: null };
      await ctx.settings.setFeature("downloads", { ...settings(), folder: picked });
      publish(true);
      return { ok: true, data: picked };
    });
  },
};
