import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SPACE_ROOT } from "../space/config.ts";
import { type ReleaseInfo, type ServicePlatform, ServiceError, type ServiceStatus, installedBy, ownedByLocalApp, planUninstall, readRelease, realServiceDeps, releasePrefix, runUninstall, releaseInstaller, serviceInfo, serviceInstall, serviceRemove, serviceRestart, serviceStart, serviceStatus, serviceStop, serviceWorkspace } from "../space/service.ts";
import { noMore, parseArgs } from "./args.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * ai-space's own installation on this machine (docs/release.md): `space service` drives its
 * background service under systemd, launchd or the Task Scheduler, `space upgrade` installs a newer release's Server
 * archive (or one at hand with `--from`) over this release installation, `space uninstall` removes it, `space open` opens the panel. They touch the disk and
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

const REPO = "ericz-lab/ai-space";
/** The R2 mirror of the releases (release/get.sh's MIRROR): `latest/` and `v<version>/`. */
const MIRROR = "https://bucket.ai-space.me/releases";

/** What `space upgrade` says on a Server AI Space Desktop installed: the client upgrades it. */
export const DESKTOP_UPGRADES = [
  "AI Space Desktop installed this Server and upgrades it with the Server it carries, when the client starts and the Space is idle (Settings, This Computer's Space, Update Now).",
  "To install an archive here anyway: space upgrade --from ai-space-<version>-<os>-<arch>.tar.gz; the one-command install (curl -fsSL https://ai-space.me/install.sh | bash) hands this Server to space upgrade.",
].join(" ");

/** The system in a Server archive's name and RELEASE.json. */
const archiveOs = (platform: string): string => (platform === "darwin" ? "macos" : platform === "win32" ? "windows" : platform);

/** The Server archive a release carries for this machine: Windows on Arm runs the x64 one, as release/get.ps1 takes it. */
export function serverArchiveName(version: string, platform: string, arch: string): string {
  const os = archiveOs(platform);
  return `ai-space-${version}-${os}-${os === "windows" ? "x64" : arch === "arm64" ? "arm64" : "x64"}.tar.gz`;
}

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

type ReleaseManifest = { version: string; commit: string; artifacts?: { name: string; size: number; sha256: string }[] };

/**
 * Where a release's files are, in the order they are tried: `AI_SPACE_DOWNLOAD` alone when it is
 * set (a mirror, or `file://` in tests), else the R2 mirror, then GitHub.
 */
export function downloadBases(env: Record<string, string | undefined>, version?: string): string[] {
  const own = env.AI_SPACE_DOWNLOAD?.trim();
  if (own) return [own.replace(/\/+$/, "")];
  return version ? [`${MIRROR}/v${version}`, `https://github.com/${REPO}/releases/download/v${version}`] : [`${MIRROR}/latest`, `https://github.com/${REPO}/releases/latest/download`];
}

async function download(ctx: Ctx, url: string, ms: number): Promise<Response> {
  const r = await ctx.io.fetch(url, { redirect: "follow", signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`could not download ${url} (HTTP ${r.status})`);
  return r;
}

/**
 * The release to upgrade to: each source's `manifest.json`, the highest version among those that
 * answer (a mirror caught between two releases does not hold an upgrade back), with the bases that
 * hold that version's files.
 */
async function latestRelease(ctx: Ctx, version?: string): Promise<{ manifest: ReleaseManifest; bases: string[] }> {
  const tried = downloadBases(ctx.io.env, version);
  const found: { manifest: ReleaseManifest; base: string }[] = [];
  const why: string[] = [];
  for (const base of tried) {
    try {
      const m = (await (await download(ctx, `${base}/manifest.json`, 30_000)).json()) as ReleaseManifest;
      if (typeof m?.version === "string" && typeof m.commit === "string") found.push({ manifest: m, base });
      else why.push(`${base}/manifest.json is not a release manifest`);
    } catch (e) {
      why.push((e as Error).message);
    }
  }
  if (!found.length) throw new Error(why.join("; ") || "no source to download from");
  const best = found.reduce((a, b) => (newer(b.manifest.version, a.manifest.version) ? b : a));
  const own = ctx.io.env.AI_SPACE_DOWNLOAD?.trim();
  // The files of that version: where its manifest came from first, then the other sources' copies of that tag.
  const bases = [best.base, ...(own ? [] : downloadBases(ctx.io.env, best.manifest.version.replace(/^v/, "")).filter((b) => b !== best.base))];
  return { manifest: best.manifest, bases };
}

/**
 * Installs the Server archive at `archive` over this installation, same program directory, same
 * workspace, through the archive's own installer, which switches `current`, restarts the service,
 * waits for its health check and puts the previous release back when the new one does not answer
 * (release/install.sh, install.ps1). Refuses another product or system, and an older version
 * unless `force`; the same version and commit is "already installed" unless `force`.
 */
async function installArchive(ctx: Ctx, archive: string, at: { here: ReleaseInfo; prefix: string; workspace: string; platform: ServicePlatform }, force: boolean): Promise<number> {
  const { here, prefix, workspace } = at;
  const tmp = await mkdtemp(join(tmpdir(), "ai-space-upgrade-"));
  try {
    const tar = at.platform === "win32" ? join(ctx.io.env.SystemRoot?.trim() || ctx.io.env.windir?.trim() || "C:\\Windows", "System32", "tar.exe") : "tar";
    const unpack = Bun.spawn([tar, "-xzf", archive, "-C", tmp], { env: ctx.io.env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    const [unpacked, unpackErr] = await Promise.all([unpack.exited, new Response(unpack.stderr).text()]);
    if (unpacked !== 0) return refuse(ctx, `could not unpack ${archive}: ${unpackErr.trim() || `tar exited with ${unpacked}`}`);
    const dir = await unpackedRelease(tmp);
    const next = dir ? await readRelease(dir) : undefined;
    if (!dir || !next) return refuse(ctx, `${archive} is not a Server archive (no RELEASE.json)`);
    if (next.product !== "ai-space") return refuse(ctx, `${archive} is not an ai-space Server archive (product ${next.product})`);
    const os = archiveOs(at.platform);
    if (next.os !== os) return refuse(ctx, `${archive} is the Server for ${next.os ?? "an unnamed system"}, and this is ${os}`);
    if (!force && next.version === here.version && next.commit === here.commit) {
      if (ctx.flags.json) ctx.print.data({ ok: true, installed: here.version, upToDate: true });
      else ctx.print.line(`ai-space ${here.version} (${here.commit.slice(0, 12)}) is already installed`);
      return 0;
    }
    if (!force && newer(here.version, next.version)) return refuse(ctx, `${archive} holds ai-space ${next.version}, older than the installed ${here.version}; --force installs it anyway (docs/release.md#rollback)`);
    const installer = releaseInstaller(at.platform, ctx.io.env);
    const script = join(dir, installer.asset);
    if (!(await Bun.file(script).exists())) return refuse(ctx, `${archive} has no ${installer.asset}`);
    ctx.io.err(`[upgrade] ai-space ${here.version} → ${next.version}`);
    const env = { ...ctx.io.env, AI_SPACE_PREFIX: prefix, SPACE_HOME: workspace, AI_SPACE_NO_OPEN: "1" };
    // The installer keeps who installed the program directory; this upgrade claims nothing.
    delete (env as Record<string, string | undefined>).AI_SPACE_INSTALLED_BY;
    const proc = Bun.spawn(installer.argv(script), { env, stdin: "ignore", stdout: ctx.flags.json ? "ignore" : "inherit", stderr: "inherit" });
    const code = await proc.exited;
    if (ctx.flags.json) ctx.print.data({ ok: code === 0, from: here.version, to: next.version });
    return code === 0 ? 0 : 1;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * `space upgrade` of the code at `root` (`root` is a parameter so tests can name a release tree),
 * on a release installation only:
 *
 * - `--from <archive>` installs that Server archive (installArchive).
 * - Without it, on a Server the one-command install put here (or one with no `installed-by`), it
 *   reads the latest release's `manifest.json` from the R2 mirror and GitHub (or `--version`'s
 *   release), and when that is newer downloads this machine's Server archive, checks its SHA-256
 *   against the manifest and installs it. It never installs an older one, and the same version is
 *   "up to date" whatever its commit, so it and AI Space Desktop never take turns.
 * - On a Server AI Space Desktop installed (`installed-by` is `desktop`), the client upgrades it:
 *   without `--from` it says so and changes nothing.
 */
export const upgradeAt = (root: string) => async (ctx: Ctx, argv: string[]): Promise<number> => {
  const { flags, positional } = parseArgs(argv, { from: { kind: "value" }, version: { kind: "value" }, check: { kind: "bool" }, force: { kind: "bool" } });
  noMore(positional, 0);
  const d = deps(ctx);
  const here = await readRelease(await realpath(root).catch(() => root));
  const prefix = await releasePrefix(root);
  const workspace = await serviceWorkspace(d);
  if (await ownedByLocalApp(workspace)) throw new UsageError("this workspace belongs to the AI Space app (the retired Local edition), which may run its own background service on it; remove that service from the app first");
  if (!here || !prefix) throw new UsageError(`${root} is a checkout, not a release: update it with git pull, then ${d.platform === "win32" ? "space service install" : "bash deploy/install.sh"}`);
  const at = { here, prefix, workspace, platform: d.platform };
  if (typeof flags.from === "string") {
    const archive = resolve(ctx.io.cwd, flags.from);
    if (!(await Bun.file(archive).exists())) return refuse(ctx, `${archive} does not exist`);
    return installArchive(ctx, archive, at, Boolean(flags.force));
  }
  const by = await installedBy(prefix);
  if (by === "desktop") {
    if (!flags.check) throw new UsageError(DESKTOP_UPGRADES);
    if (ctx.flags.json) ctx.print.data({ ok: true, installed: here.version, commit: here.commit, prefix, installedBy: by });
    else ctx.print.lines([`ai-space ${here.version} (${here.commit.slice(0, 12)}) is installed in ${prefix}`, DESKTOP_UPGRADES]);
    return 0;
  }
  const want = typeof flags.version === "string" ? flags.version.replace(/^v/, "") : undefined;
  let latest: Awaited<ReturnType<typeof latestRelease>>;
  try {
    latest = await latestRelease(ctx, want);
  } catch (e) {
    return refuse(ctx, `could not read the ${want ? `release ${want}` : "latest release"}: ${(e as Error).message}`);
  }
  const target = latest.manifest.version;
  const isNewer = newer(target, here.version);
  const same = !isNewer && !newer(here.version, target);
  if (flags.check) {
    if (ctx.flags.json) ctx.print.data({ ok: true, installed: here.version, commit: here.commit, prefix, available: target, newer: isNewer });
    else ctx.print.line(isNewer ? `ai-space ${here.version} is installed; ${target} is available: space upgrade` : `ai-space ${here.version} is installed, and ${target} is the ${want ? "release asked for" : "latest release"}`);
    return 0;
  }
  // Never down, and the same version counts as current: a release and a dev build of one version never take turns.
  if (!isNewer && !(flags.force && (want || same))) {
    if (ctx.flags.json) ctx.print.data({ ok: true, installed: here.version, available: target, upToDate: true });
    else ctx.print.line(same ? `ai-space ${here.version} is the ${want ? "release asked for" : "latest release"}` : `ai-space ${here.version} is newer than the ${want ? "release asked for" : "latest release"} (${target}); nothing to do (--version ${target} --force installs it)`);
    return 0;
  }
  const name = serverArchiveName(target, d.platform, process.arch);
  const entry = latest.manifest.artifacts?.find((a) => a.name === name);
  if (!entry) return refuse(ctx, `the release ${target} has no ${name}`);
  const tmp = await mkdtemp(join(tmpdir(), "ai-space-download-"));
  try {
    const file = join(tmp, name);
    const why: string[] = [];
    let ok = false;
    for (const base of latest.bases) {
      try {
        ctx.io.err(`[upgrade] downloading ${name} from ${base.split("/releases")[0]}`);
        const bytes = new Uint8Array(await (await download(ctx, `${base}/${name}`, 900_000)).arrayBuffer());
        const got = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
        if (got !== entry.sha256) {
          why.push(`${base}/${name} does not match the release's manifest (expected ${entry.sha256}, got ${got})`);
          continue;
        }
        await Bun.write(file, bytes);
        ok = true;
        break;
      } catch (e) {
        why.push((e as Error).message);
      }
    }
    if (!ok) return refuse(ctx, `${why.join("; ")}; nothing was installed`);
    return await installArchive(ctx, file, at, Boolean(flags.force));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
};

export const upgradeNoun: Noun = {
  name: "upgrade",
  bare: true,
  summary: "install the newest release's Server over this release installation (the workspace is kept); one AI Space Desktop installed is upgraded by the client",
  defaultVerb: "run",
  verbs: {
    run: {
      usage: "[--version <x.y.z>] [--force] | --from <archive.tar.gz> [--force] | --check",
      summary: "download the latest (or --version's) Server archive for this machine from the R2 mirror or GitHub, check it against the release's manifest, install it when it is newer, restart the service, roll back if it does not answer; --from installs an archive at hand (not older, not the same build); --force installs an older or the same build; --check says what is installed and what is available",
      run: upgradeAt(SPACE_ROOT),
    },
  },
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
