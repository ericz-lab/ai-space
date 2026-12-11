import { ServiceError, type ServiceStatus, realServiceDeps, serviceInfo, serviceInstall, serviceRemove, serviceRestart, serviceStart, serviceStatus, serviceStop, serviceWorkspace } from "../space/services/server.ts";
import { noMore, parseArgs } from "./args.ts";
import type { Ctx, Noun } from "./types.ts";

/**
 * ai-space's own installation on this machine (docs/release.md): `space service` drives its
 * background service under systemd, launchd or the Task Scheduler (`space upgrade` in upgrade.ts,
 * `space uninstall` in uninstall.ts). They touch the disk and the service manager directly, so they
 * work with ai-space down.
 */

/** The service functions' dependencies on this machine, logging to stderr unless `--json`. */
export const deps = (ctx: Ctx, over: { root?: string; bun?: string } = {}) => ({ ...realServiceDeps(ctx.flags.json ? () => {} : (l) => ctx.io.err(`[service] ${l}`), over), env: ctx.io.env });

function show(ctx: Ctx, s: ServiceStatus): void {
  ctx.print.kv([
    ["service", `${s.name} (${s.manager})`],
    ["state", !s.installed ? "not installed" : s.running ? `running, pid ${s.pid}` : `${s.enabled ? "stopped" : "stopped, off at login"} (${s.detail})`],
    ["file", s.file],
    ["workspace", s.workspace],
    ["logs", s.logs],
  ]);
}

async function guarded(ctx: Ctx, work: () => Promise<ServiceStatus>): Promise<number> {
  try {
    const s = await work();
    if (ctx.flags.json) ctx.print.data({ ok: true, ...s });
    else show(ctx, s);
    return 0;
  } catch (e) {
    if (!(e instanceof ServiceError)) throw e;
    if (ctx.flags.json) ctx.print.data({ ok: false, code: e.code, error: e.message });
    else ctx.io.err(`error: ${e.message}`);
    return 1;
  }
}

const plain = (fn: typeof serviceStatus) => (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  return guarded(ctx, () => fn(deps(ctx)));
};

const install = (ctx: Ctx, argv: string[]) => {
  const p = parseArgs(argv, { root: { kind: "value" }, bun: { kind: "value" } });
  noMore(p.positional, 0);
  return guarded(ctx, () => serviceInstall(deps(ctx, { ...(typeof p.flags.root === "string" ? { root: p.flags.root } : {}), ...(typeof p.flags.bun === "string" ? { bun: p.flags.bun } : {}) })));
};

const workspace = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const path = await serviceWorkspace(deps(ctx));
  if (ctx.flags.json) ctx.print.data({ ok: true, workspace: path });
  else ctx.print.line(path);
  return 0;
};

const info = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const i = await serviceInfo(deps(ctx));
  if (ctx.flags.json) {
    ctx.print.data({ ok: true, ...i });
    return 0;
  }
  const from = !i.installed ? "-" : i.source === "release" ? `a release, ${i.prefix}${i.release ? ` (${i.release.version}, ${i.release.commit.slice(0, 12)})` : ""}` : i.source === "checkout" ? `a checkout, ${i.root}` : `unknown (${i.root ?? "no directory in the unit"})`;
  ctx.print.kv([
    ["service", `${i.name} (${i.manager})`],
    ["state", !i.installed ? "not installed" : i.running ? `running, pid ${i.pid}` : "stopped"],
    ["runs", from],
    ["workspace", i.workspace],
    ["port", String(i.port)],
    ["logs", i.logs],
  ]);
  return 0;
};

export const serviceNoun: Noun = {
  name: "service",
  summary: "ai-space's own background service on this machine (systemd on Linux, launchd on a Mac, the Task Scheduler on Windows)",
  defaultVerb: "status",
  verbs: {
    status: { usage: "", summary: "the unit, whether it runs, its workspace, where its log is", run: plain(serviceStatus) },
    install: { usage: "[--root <dir>] [--bun <path>]", summary: "write the unit for this code and workspace and (re)start it; what deploy/install.sh runs", run: install },
    start: { usage: "", summary: "start it and keep it on at login", run: plain(serviceStart) },
    stop: { usage: "", summary: "stop it (its work drains) and keep it off until started again", run: plain(serviceStop) },
    restart: { usage: "", summary: "restart it, for example after editing .env", run: plain(serviceRestart) },
    remove: { usage: "", summary: "stop and unregister it; the program and the workspace stay", run: plain(serviceRemove) },
    info: { usage: "", summary: "read only: whether the unit is installed and runs, the code it runs (a release under <prefix>/current, or a checkout), that release's RELEASE.json, the workspace and its port", run: info },
    workspace: { usage: "", summary: "print the workspace it runs on: SPACE_HOME, else the installed unit's, else ~/.ai-space", run: workspace },
  },
};
