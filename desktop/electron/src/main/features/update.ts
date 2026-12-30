/**
 * The client's own update (docs/electron-desktop.md#updates): looks soon after the start and every few
 * hours, fetches and checks the next version by itself, and puts it in this client's place when the
 * client quits. The shell's rail then has "Restart to update" (src/shared/update.ts), and Settings ›
 * General says what is going on. The work is src/main/update/'s; it never restarts the client unasked.
 *
 * The Server inside the next version is not this file's: that client installs it as any newer client
 * does (features/local-space.ts), and while that is under way this client neither restarts nor is replaced.
 */
import { join } from "node:path";
import { app, session, shell } from "electron";
import { type Back, SOURCES, sourceAt } from "../../core/update.ts";
import type { LocalSpaceView } from "../../shared/local-space.ts";
import { restartArgs } from "../../shared/permission-helper.ts";
import { SHELL_TAB } from "../../shared/shell-page.ts";
import { parseAuto, type UpdateView } from "../../shared/update.ts";
import type { Feature } from "../ctx.ts";
import { Base } from "../update/base.ts";
import { updateBegun } from "../update/begin.ts";
import type { Fetch } from "../update/download.ts";
import { Updater } from "../update/updater.ts";

const NAME = "update";
/** The first look, once the start has settled; the next ones; and sooner after one that came to nothing. */
const FIRST_MS = 15_000;
const EVERY_MS = 4 * 60 * 60_000;
const AGAIN_MS = 30 * 60_000;
/** A press waits this long for a fresh word on running turns. */
const TURNS_MS = 1500;

/** A session of its own, in memory: no cookie, no sign-in, no cache, and a name that says nothing of this computer. The system's proxy applies. */
function plainFetch(): Fetch {
  const own = session.fromPartition("update");
  own.setUserAgent("ai-space-desktop");
  return (url, init) => own.fetch(url, { ...init, headers: { ...init.headers, "accept-language": "en" }, credentials: "omit", cache: "no-store" });
}

export const updateFeature: Feature = {
  name: NAME,
  register(ctx) {
    let auto = parseAuto(ctx.settings.feature(NAME));
    let asked = 0;
    // A picture or a driven flow is of this version, whatever else is out.
    const begun = updateBegun();
    if (!begun) {
      ctx.state.feature(NAME, { auto, state: { kind: "off", why: "source" } } satisfies UpdateView);
      for (const c of ["update.check", "update.download", "update.install", "update.openDownload"] as const) ctx.ipc.handle(c, () => ({ ok: true, data: true }));
      ctx.ipc.handle("update.setAuto", () => ({ ok: true, data: true }));
      ctx.commands.register("update.restart", () => {});
      ctx.commands.register("restart", () => {});
      return;
    }
    const from = ctx.flags.updateFrom ? sourceAt(ctx.flags.updateFrom) : null;
    const updater = new Updater({
      version: ctx.version,
      platform: ctx.platform,
      arch: process.arch,
      installer: begun.installer,
      records: begun.records,
      base: new Base(join(ctx.dirs.cache, "update")),
      sources: from ? [from] : SOURCES,
      fetch: plainFetch(),
      auto: () => auto,
      onChange: () => publish(),
      log: ctx.log,
    });
    const args = restartArgs(process.argv.slice(1));
    const settingUp = () => {
      const local = ctx.state.get().features["local-space"] as LocalSpaceView | undefined;
      return !!local?.action || local?.update.state === "updating";
    };
    let held = settingUp();
    const publish = () => ctx.state.feature(NAME, { auto, state: updater.state, asked, held } satisfies UpdateView);
    publish();
    ctx.state.onChange(() => {
      if (held === settingUp()) return;
      held = !held;
      publish();
    });
    if (begun.back) ctx.nav.back(begun.back);

    const cutsOff = () => ctx.busy.now() || ctx.spaces.all().some((sp) => sp.monitor.live.running.length > 0);
    /** The page in front, for the next version to open. */
    const here = (): Back | undefined => {
      const sp = ctx.spaces.selected();
      if (!sp) return undefined;
      const space = sp.conn.id;
      const m = /^\/app\/(.+)$/.exec(ctx.nav.route());
      const tab = m && ctx.tabs.tab(space, decodeURIComponent(m[1]!));
      if (tab && tab.id !== SHELL_TAB) return { space, url: tab.view.webContents.getURL() || tab.home };
      const page = ctx.tabs.shellPage(space)?.getURL() ?? "";
      return { space, ...(page.includes("#") ? { hash: page.slice(page.indexOf("#") + 1) } : {}) };
    };

    let restart: { hidden: boolean; back?: Back } | undefined;
    const restartNow = async (sure: boolean) => {
      if (!updater.ready || restart || settingUp()) return;
      if (!sure) {
        await Promise.race([Promise.all(ctx.spaces.all().map((sp) => sp.monitor.fresh().catch(() => {}))), new Promise((r) => setTimeout(r, TURNS_MS))]);
        if (cutsOff()) {
          asked++;
          return publish();
        }
      }
      // Only once the pages let go: a restart they stopped must not happen at the next quit.
      await ctx.quit(() => {
        if (!updater.ready || restart || settingUp()) return false;
        const back = here();
        restart = { hidden: !ctx.windows.main()?.isVisible(), ...(back ? { back } : {}) };
        return true;
      });
    };
    app.on("will-quit", () => {
      // Asked to end is proof enough that it came up.
      void updater.cameUp();
      if (settingUp()) return;
      updater.handOver({ pid: process.pid, args, restart: !!restart, hidden: restart?.hidden ?? false, ...(restart?.back ? { back: restart.back } : {}) });
    });

    // Every restart the client is asked for goes this way: started again by Electron, the old version would
    // come up while it is being replaced.
    ctx.commands.register("restart", () => {
      if (updater.ready && !settingUp()) return void restartNow(true);
      return ctx.quit(() => {
        app.relaunch({ args });
        return true;
      });
    });
    ctx.commands.register("update.restart", (link) => void restartNow((link as { sure?: boolean } | undefined)?.sure === true));
    ctx.ipc.handle("update.install", async () => (await restartNow(true), { ok: true, data: true }));
    ctx.ipc.handle("update.check", () => (void updater.check({ again: true }), { ok: true, data: true }));
    ctx.ipc.handle("update.download", () => (void updater.check({ again: true, download: true }), { ok: true, data: true }));
    ctx.ipc.handle("update.openDownload", async () => {
      const s = updater.state;
      if (s.kind === "manual") await shell.openExternal(s.url);
      return { ok: true, data: true };
    });
    ctx.ipc.handle("update.setAuto", async (_e, on) => {
      auto = on === true;
      await ctx.settings.setFeature(NAME, { auto });
      publish();
      if (auto && updater.state.kind === "available") void updater.check();
      return { ok: true, data: true };
    });

    const every = ctx.flags.updateEvery;
    const again = () => {
      const next = every ?? (updater.state.kind === "problem" ? AGAIN_MS : EVERY_MS);
      setTimeout(() => void updater.check().finally(again), next);
    };
    // Up: the window's own page has loaded, whatever the Spaces answer. Only then is anything looked at or removed.
    const watch = setInterval(() => {
      const wc = ctx.windows.main()?.webContents;
      if (!wc || wc.isLoading() || !wc.getURL()) return;
      clearInterval(watch);
      void updater
        .cameUp()
        .then(() => updater.resume())
        .finally(() => setTimeout(() => void updater.check().finally(again), every ?? FIRST_MS));
    }, 500);
  },
};
