import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SPACE_ROOT } from "../space/config.ts";
import { ServiceError, type ServiceStatus, ownedByLocalApp, planUninstall, readRelease, realServiceDeps, releasePrefix, runUninstall, releaseInstaller, serviceInfo, serviceInstall, serviceRemove, serviceRestart, serviceStart, serviceStatus, serviceStop, serviceWorkspace } from "../space/service.ts";
import { noMore, parseArgs } from "./args.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * ai-space's own installation on this machine (docs/release.md): `space service` drives its
 * background service under systemd, launchd or the Task Scheduler, `space upgrade --from` installs a Server archive over
 * this release installation, `space uninstall` removes it, `space open` opens the panel. They touch the disk and
 * the service manager directly, so they work with ai-space down.
 */

const deps = (ctx: Ctx, over: { root?: string; bun?: string } = {}) => ({ ...realServiceDeps(ctx.flags.json ? () => {} : (l) => ctx.io.err(`[service] ${l}`), over), env: ctx.io.env });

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

// ------------------------------------------------------------------ upgrade

/** Numeric comparison of `major.minor.patch`; anything after the numbers is ignored. */
export function newer(a: string, b: string): boolean {
  const n = (v: string) => v.replace(/^v/, "").split(/[.+-]/).slice(0, 3).map((x) => Number(x) || 0);
  const [x, y] = [n(a), n(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

/** Where a newer Server comes from now that a release publishes no Server archive of its own. */
export const UPGRADE_POINTER = [
  "AI Space Desktop updates the Server on a computer with the desktop app: it carries the Server and installs its newer one when it starts.",
  "A headless machine runs the Server from source (deploy/install.sh, docs/install.md) and is updated with git.",
  "To install a Server archive by hand: space upgrade --from ai-space-<version>-<os>-<arch>.tar.gz",
].join(" ");

/** The system in a Server archive's RELEASE.json. */
const archiveOs = (platform: string): string => (platform === "darwin" ? "macos" : platform === "win32" ? "windows" : platform);

/** The unpacked release directory in `dir`: the one entry with a RELEASE.json, or `dir` itself. */
async function unpackedRelease(dir: string): Promise<string | undefined> {
  if (await readRelease(dir)) return dir;
  const found: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) if (e.isDirectory() && (await readRelease(join(dir, e.name)))) found.push(join(dir, e.name));
  return found.length === 1 ? found[0] : undefined;
}

function refuse(ctx: Ctx, message: string): number {
  if (ctx.flags.json) ctx.print.data({ ok: false, error: message });
  else ctx.io.err(`error: ${message}`);
  return 1;
}

/**
 * `space upgrade` of the code at `root`. A release publishes no Server archive any more (AI Space
 * Desktop carries the Server and installs its own), so there is nothing to download: `--from`
 * installs a Server archive at hand over this installation, same program directory, same
 * workspace, through the archive's own installer, which switches `current`, restarts the service,
 * waits for its health check and puts the previous release back when the new one does not answer
 * (release/install.sh, install.ps1). `root` is a parameter so tests can name a release tree.
 */
export const upgradeAt = (root: string) => async (ctx: Ctx, argv: string[]): Promise<number> => {
  const { flags, positional } = parseArgs(argv, { from: { kind: "value" }, check: { kind: "bool" }, force: { kind: "bool" } });
  noMore(positional, 0);
  const d = deps(ctx);
  const here = await readRelease(await realpath(root).catch(() => root));
  const prefix = await releasePrefix(root);
  const workspace = await serviceWorkspace(d);
  if (await ownedByLocalApp(workspace)) throw new UsageError("this workspace belongs to the AI Space app (the retired Local edition), which may run its own background service on it; remove that service from the app first");
  if (!here || !prefix) throw new UsageError(`${root} is a checkout, not a release: update it with git pull, then ${d.platform === "win32" ? "space service install" : "bash deploy/install.sh"}`);
  if (flags.check) {
    if (ctx.flags.json) ctx.print.data({ ok: true, installed: here.version, commit: here.commit, prefix });
    else ctx.print.lines([`ai-space ${here.version} (${here.commit.slice(0, 12)}) is installed in ${prefix}`, UPGRADE_POINTER]);
    return 0;
  }
  if (typeof flags.from !== "string") throw new UsageError(UPGRADE_POINTER);
  const archive = resolve(ctx.io.cwd, flags.from);
  if (!(await Bun.file(archive).exists())) return refuse(ctx, `${archive} does not exist`);
  const tmp = await mkdtemp(join(tmpdir(), "ai-space-upgrade-"));
  try {
    const tar = d.platform === "win32" ? join(ctx.io.env.SystemRoot?.trim() || ctx.io.env.windir?.trim() || "C:\\Windows", "System32", "tar.exe") : "tar";
    const unpack = Bun.spawn([tar, "-xzf", archive, "-C", tmp], { env: ctx.io.env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    const [unpacked, unpackErr] = await Promise.all([unpack.exited, new Response(unpack.stderr).text()]);
    if (unpacked !== 0) return refuse(ctx, `could not unpack ${archive}: ${unpackErr.trim() || `tar exited with ${unpacked}`}`);
    const dir = await unpackedRelease(tmp);
    const next = dir ? await readRelease(dir) : undefined;
    if (!dir || !next) return refuse(ctx, `${archive} is not a Server archive (no RELEASE.json)`);
    if (next.product !== "ai-space") return refuse(ctx, `${archive} is not an ai-space Server archive (product ${next.product})`);
    const os = archiveOs(d.platform);
    if (next.os !== os) return refuse(ctx, `${archive} is the Server for ${next.os ?? "an unnamed system"}, and this is ${os}`);
    if (!flags.force && next.version === here.version && next.commit === here.commit) {
      if (ctx.flags.json) ctx.print.data({ ok: true, installed: here.version, upToDate: true });
      else ctx.print.line(`ai-space ${here.version} (${here.commit.slice(0, 12)}) is already installed`);
      return 0;
    }
    if (!flags.force && newer(here.version, next.version)) return refuse(ctx, `${archive} holds ai-space ${next.version}, older than the installed ${here.version}; --force installs it anyway (docs/release.md#rollback)`);
    const installer = releaseInstaller(d.platform, ctx.io.env);
    const script = join(dir, installer.asset);
    if (!(await Bun.file(script).exists())) return refuse(ctx, `${archive} has no ${installer.asset}`);
    ctx.io.err(`[upgrade] ai-space ${here.version} → ${next.version}`);
    const proc = Bun.spawn(installer.argv(script), {
      env: { ...ctx.io.env, AI_SPACE_PREFIX: prefix, SPACE_HOME: workspace, AI_SPACE_NO_OPEN: "1" },
      stdin: "ignore",
      stdout: ctx.flags.json ? "ignore" : "inherit",
      stderr: "inherit",
    });
    const code = await proc.exited;
    if (ctx.flags.json) ctx.print.data({ ok: code === 0, from: here.version, to: next.version });
    return code === 0 ? 0 : 1;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
};

export const upgradeNoun: Noun = {
  name: "upgrade",
  bare: true,
  summary: "install a Server archive over this release installation (the workspace is kept); AI Space Desktop updates the Server it carries itself",
  defaultVerb: "run",
  verbs: { run: { usage: "--from <archive.tar.gz> [--force] | --check", summary: "unpack the archive, check its RELEASE.json (ai-space, this system, not older, not the same build), run its installer, restart the service, roll back if it does not answer; --force installs an older or the same build; --check prints the installed version and where a newer one comes from", run: upgradeAt(SPACE_ROOT) } },
};

// ---------------------------------------------------------------- uninstall

const uninstall = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { workspace: { kind: "bool" }, yes: { kind: "bool", alias: "y" }, "dry-run": { kind: "bool" } });
  noMore(positional, 0);
  const d = deps(ctx);
  let plan;
  try {
    plan = await planUninstall(d, { workspace: Boolean(flags.workspace) });
  } catch (e) {
    if (!(e instanceof ServiceError)) throw e;
    if (ctx.flags.json) ctx.print.data({ ok: false, code: e.code, error: e.message });
    else ctx.io.err(`error: ${e.message}`);
    return 1;
  }
  if (flags["dry-run"]) {
    if (ctx.flags.json) ctx.print.data({ ok: true, dryRun: true, ...plan });
    else {
      ctx.print.lines(plan.steps.length ? ["would:", ...plan.steps.map((s) => `  ${s.detail}`)] : ["nothing to remove"]);
      if (plan.kept.length) ctx.print.lines(["keeps:", ...plan.kept.map((k) => `  ${k}`)]);
    }
    return 0;
  }
  if (!plan.steps.length) {
    if (ctx.flags.json) ctx.print.data({ ok: true, ...plan });
    else ctx.print.line("nothing to remove");
    return 0;
  }
  if (!flags.yes) {
    if (!ctx.io.isTTY) throw new UsageError("uninstall asks before it removes anything; pass --yes to go ahead without a terminal (--dry-run shows what it would do)");
    for (const s of plan.steps) ctx.io.err(`  ${s.detail}`);
    for (const k of plan.kept) ctx.io.err(`  keeps ${k}`);
    const answer = (await ctx.io.prompt(flags.workspace ? "Delete ai-space AND all its data? Type yes: " : "Remove ai-space from this machine? [y/N] ")).trim().toLowerCase();
    if (flags.workspace ? answer !== "yes" : !["y", "yes"].includes(answer)) return ctx.io.err("nothing removed"), 1;
  }
  await runUninstall(d, plan);
  if (ctx.flags.json) ctx.print.data({ ok: true, ...plan });
  else {
    ctx.print.line("ai-space removed");
    for (const k of plan.kept) ctx.print.line(`kept ${k}`);
  }
  return 0;
};

export const uninstallNoun: Noun = {
  name: "uninstall",
  bare: true,
  summary: "remove ai-space from this machine: its service, the apps' services, the program; the workspace only with --workspace",
  defaultVerb: "run",
  verbs: { run: { usage: "[--workspace] [--yes] [--dry-run]", summary: "stop and unregister the services and delete the program; --workspace also deletes every app, database and setting", run: uninstall } },
};

// --------------------------------------------------------------------- open

/** The program that opens an address in the user's browser, when this session has a screen. */
export function opener(env: Record<string, string | undefined>, platform = process.platform, which: (name: string) => string | null = Bun.which): string[] | undefined {
  if (env.SSH_CONNECTION?.trim()) return undefined;
  if (platform === "darwin") return ["open"];
  if ((env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim()) && which("xdg-open")) return ["xdg-open"];
  return undefined;
}

const open = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { print: { kind: "bool" } });
  noMore(positional, 0);
  const c = await ctx.client();
  const url = `${c.url}/`;
  const cmd = flags.print ? undefined : opener(ctx.io.env);
  const opened = cmd ? (await Bun.spawn([...cmd, url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited) === 0 : false;
  if (ctx.flags.json) ctx.print.data({ ok: true, url, opened });
  else ctx.print.line(url);
  if (!opened && !flags.print && !ctx.flags.json && ctx.io.env.SSH_CONNECTION?.trim()) {
    const port = new URL(url).port || "80";
    ctx.io.err(`over SSH the panel is on this machine's loopback; from your own computer: ssh -L ${port}:127.0.0.1:${port} <this machine>, then open ${url}`);
  }
  return 0;
};

export const openNoun: Noun = {
  name: "open",
  bare: true,
  summary: "open the panel in the browser, or print its address",
  defaultVerb: "run",
  verbs: { run: { usage: "[--print]", summary: "the panel of the ai-space this command talks to; --print only prints the address", run: open } },
};
