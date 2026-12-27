/**
 * This computer's Space (docs/electron-desktop.md#this-computers-space): the Server the client
 * carries, installed and managed here through src/main/local-space.ts, never as a child of the app.
 *
 * - At launch: one look; a managed Server older than the payload is upgraded when the Space is
 *   idle (`GET /api/space/activity`), else the update waits for "Update Now" in Settings.
 * - Settings › This Computer's Space: version, running or stopped, where it is installed,
 *   Start / Stop / Restart, Open Logs, the update, Uninstall (the workspace stays). A Server from a
 *   source checkout, or one the client cannot tell, is shown read-only with the reason.
 * - The tray: a status line, and Start while a managed Server is stopped (src/main/tray-menu.ts).
 *
 * The state goes to the window as `features["local-space"]` (`LocalSpaceView`).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { app, clipboard, shell } from "electron";
import { isOwnSpace, LOCAL_LOADING, type LocalSpaceView, type LocalUpdate, seenOwn } from "../../shared/local-space.ts";
import type { Ctx, Feature } from "../ctx.ts";
import { type ActionResult, type InstallHooks, LocalSpace, type LocalState, localView } from "../local-space.ts";

declare module "../../shared/ipc.ts" {
  interface Invokes {
    /** Look again (Settings shows the section). */
    "localSpace.refresh": () => Result<true>;
    "localSpace.start": () => Result<true>;
    "localSpace.stop": () => Result<true>;
    "localSpace.restart": () => Result<true>;
    /** Install the newer Server the client carries now, busy or not. */
    "localSpace.update": () => Result<true>;
    /** Install the Server the client carries on a computer with none, and save it as a Space. */
    "localSpace.install": () => Result<true>;
    /** Remove the managed Server; the workspace stays. */
    "localSpace.uninstall": () => Result<true>;
    /** The log file opened, or on Linux the journal command copied (`copied`). */
    "localSpace.openLogs": () => Result<{ copied?: string }>;
  }
}

/** The payload: `--payload=<dir>`, else the package's resources/space (a development run has none). */
export function payloadDirOf(ctx: Pick<Ctx, "flags">): string | undefined {
  if (ctx.flags.payload) return ctx.flags.payload;
  return app.isPackaged ? join(process.resourcesPath, "space") : undefined;
}

let shared: LocalSpace | undefined;

/**
 * The client's one LocalSpace (the first launch's too: their looks at launch hash and unpack the
 * payload once between them). A run with `--local-ports` (screenshots, tests) is a sandbox: it asks
 * only those ports and the payload's own `space`, never this computer's installed release.
 */
export function localSpaceOf(ctx: Pick<Ctx, "flags" | "platform" | "log">): LocalSpace {
  if (shared) return shared;
  const dir = payloadDirOf(ctx);
  return (shared = new LocalSpace({
    platform: ctx.platform,
    home: homedir(),
    env: process.env,
    ...(dir ? { payloadDir: dir } : {}),
    ...(ctx.flags.localPorts ? { ports: ctx.flags.localPorts, sandbox: true } : {}),
    log: ctx.log,
  }));
}

/** How often the client looks again while it runs, for the tray's line. */
const LOOK_EVERY_MS = 2 * 60_000;

export const localSpaceFeature: Feature = {
  name: "local-space",
  register(ctx) {
    const local = localSpaceOf(ctx);
    let last: LocalState | undefined;
    let update: LocalUpdate | undefined;
    let action: LocalSpaceView["action"];
    let error: string | undefined;
    let failed: LocalSpaceView["action"];
    /** An upgrade is installing: one installer over the prefix at a time, and no Start/Stop meanwhile. */
    let upgrading = false;
    /** The saved Spaces seen to be this Server, kept: it may be stopped at the next start of the client. */
    const kept = ctx.settings.feature<{ own?: unknown }>("local-space")?.own;
    let own = Array.isArray(kept) ? kept.filter((id): id is string => typeof id === "string") : [];
    const learn = (st: LocalState) => {
      const now = seenOwn(own, ctx.connections.all(), { managed: st.kind === "managed", port: st.info?.port, unitRuns: st.info?.running === true, answers: !!st.url });
      if (JSON.stringify(now) === JSON.stringify(own)) return;
      own = now;
      void ctx.settings.setFeature("local-space", { own });
    };
    const publish = () => ctx.state.feature("local-space", last ? localView(last, { own, ...(update ? { update } : {}), ...(action ? { action } : {}), ...(error ? { error } : {}), ...(failed ? { failed } : {}) }) : LOCAL_LOADING);
    publish();

    let looking: Promise<LocalState> | undefined;
    const look = (reuse = false) =>
      (looking ??= local
        .inspect({ reuse })
        .then((st) => {
          last = st;
          learn(st);
          // The update was installed by someone else, or the payload is no longer newer.
          if (!st.update && update?.state !== "updating") update = undefined;
          // It answers: an earlier start that failed says nothing any more.
          if (st.url && (failed === "start" || failed === "restart")) error = failed = undefined;
          publish();
          return st;
        })
        .catch((e) => {
          ctx.log(`local-space: look: ${(e as Error).message}`);
          return last ?? ({ kind: "unknown", update: false } as LocalState);
        })
        .finally(() => (looking = undefined)));

    /**
     * Its saved connection looked at now, not at the monitor's next look (30 s): the window's card
     * goes, and the page loads, as soon as the Space answers.
     */
    const reconnect = async () => {
      const port = last?.info?.port;
      await Promise.all(ctx.connections.all().filter((c) => isOwnSpace(c.url, port)).map((c) => ctx.spaces.refresh(c.id)));
    };
    const up = async (r: ActionResult): Promise<{ ok: boolean; error?: string }> => {
      if (r.ok) await reconnect();
      return !r.ok && r.silent ? { ok: false, error: ctx.i18n.t("localStartSilent") } : r;
    };

    const run = async (what: NonNullable<LocalSpaceView["action"]>, fn: () => Promise<{ ok: boolean; error?: string }>) => {
      if (action || upgrading) return { ok: false as const, error: "busy" };
      action = what;
      error = failed = undefined;
      publish();
      try {
        const r = await fn();
        if (!r.ok) error = r.error;
      } catch (e) {
        error = (e as Error).message;
      } finally {
        if (error) failed = what;
        // Looked at first (a look under way began before), so nothing shows it stopped in between.
        await looking;
        await look();
        action = undefined;
        publish();
      }
      return error ? { ok: false as const, error } : { ok: true as const, data: true as const };
    };

    /** Installs the newer payload over the managed Server; `idleOnly` at launch. */
    const upgrade = async (idleOnly: boolean) => {
      if (action || upgrading) return { ok: false as const, error: "busy" };
      upgrading = true;
      try {
        return await installUpgrade(idleOnly);
      } finally {
        upgrading = false;
      }
    };
    const installUpgrade = async (idleOnly: boolean) => {
      const version = last?.payload?.version ?? "";
      const hooks: InstallHooks = {
        onStage: () => {
          update = { state: "updating", version };
          publish();
        },
      };
      if (idleOnly) {
        const r = await local.upgradeIfIdle(hooks);
        if (r.result === "deferred") update = { state: "deferred", version, items: r.items.map((i) => i.label) };
        else if (r.result === "failed") update = { state: "failed", version, error: r.outcome.tail.at(-1) ?? `exit ${r.outcome.code ?? "?"}` };
        else {
          if (r.result === "upgraded") await reconnect();
          update = undefined;
        }
        if (r.result !== "current") ctx.log(`local-space: launch upgrade to ${version}: ${r.result}`);
      } else {
        update = { state: "updating", version };
        publish();
        const r = await local.upgrade(hooks);
        if (r.ok) await reconnect();
        update = r.ok ? undefined : { state: "failed", version, error: r.tail.at(-1) ?? `exit ${r.code ?? "?"}` };
      }
      await look();
      return update?.state === "failed" ? { ok: false as const, error: update.error } : { ok: true as const, data: true as const };
    };

    ctx.ipc.handle("localSpace.refresh", async () => (await look(), { ok: true, data: true }));
    const start = () => run("start", async () => up(await local.start()));
    ctx.ipc.handle("localSpace.start", start);
    ctx.ipc.handle("localSpace.stop", () => run("stop", () => local.stop()));
    ctx.ipc.handle("localSpace.restart", () => run("restart", async () => up(await local.restart())));
    ctx.ipc.handle("localSpace.uninstall", () => run("uninstall", () => local.uninstall()));
    ctx.ipc.handle("localSpace.update", () => upgrade(false));
    ctx.ipc.handle("localSpace.install", () =>
      run("start", async () => {
        const before = JSON.stringify(ctx.connections.all().map((c) => c.id));
        const out = await local.install();
        if (!out.ok) return { ok: false, error: out.tail.at(-1) ?? out.reason };
        if (!ctx.connections.all().some((c) => c.url === out.url)) {
          const c = await ctx.connections.add(ctx.i18n.t(ctx.platform === "darwin" ? "localSpaceMac" : "localSpaceName"), out.url, { makeDefault: ctx.connections.all().length === 0 });
          // A Space saved while it installed stays the open one.
          if (JSON.stringify(ctx.connections.all().map((x) => x.id).filter((id) => id !== c.id)) === before) ctx.spaces.select(c.id);
        }
        return { ok: true };
      }),
    );
    ctx.ipc.handle("localSpace.openLogs", async () => {
      const logs = last && local.logsPath(last);
      if (!logs) return { ok: false, error: "no log" };
      if (ctx.platform === "linux") {
        // The journal: no file to open, so the command that shows it.
        clipboard.writeText(logs);
        return { ok: true, data: { copied: logs } };
      }
      const err = await shell.openPath(logs);
      return err ? { ok: false, error: err } : { ok: true, data: {} };
    });
    ctx.commands.register("localSpace.start", () => void start());
    // The first launch installed or started it.
    ctx.commands.register("localSpace.look", () => void look());

    // One saved now may be this Server: seen before it is next missed.
    ctx.connections.onChange(() => void look(true));
    void look().then((st) => {
      // Screenshots show the states; they never install.
      if (st.update && !ctx.flags.screenshot) void upgrade(true);
    });
    const timer = setInterval(() => void (action || update?.state === "updating" ? undefined : look(true)), LOOK_EVERY_MS);
    timer.unref?.();
  },
};
