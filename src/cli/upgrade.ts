import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SPACE_ROOT } from "../space/paths.ts";
import { RELEASE_MIRROR, RELEASE_REPO, releaseOs, serverArchiveStem } from "../space/release-names.ts";
import { newerVersion as newer } from "../space/version-compare.ts";
import { type ReleaseInfo, type ServicePlatform, installedBy, ownedByLocalApp, readRelease, releasePrefix, releaseInstaller, serviceWorkspace } from "../space/services/server.ts";
import { noMore, parseArgs } from "./args.ts";
import { deps } from "./service.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * `space upgrade` (docs/release.md#upgrading): installs a newer release's Server archive (or one at
 * hand with `--from`) over this release installation. It touches the disk and the service manager
 * directly, so it works with ai-space down.
 */

/** What `space upgrade` says on a Server AI Space Desktop installed: the client upgrades it. */
export const DESKTOP_UPGRADES = [
  "AI Space Desktop installed this Server and upgrades it with the Server it carries, when the client starts and the Space is idle (Settings, This Computer's Space, Update Now).",
  "To install an archive here anyway: space upgrade --from ai-space-<version>-<os>-<arch>.tar.gz; the one-command install (curl -fsSL https://ai-space.me/install.sh | bash) hands this Server to space upgrade.",
].join(" ");

/** The Server archive a release carries for this machine: Windows on Arm runs the x64 one, as release/get.ps1 takes it. */
export function serverArchiveName(version: string, platform: string, arch: string): string {
  const os = releaseOs(platform);
  return `${serverArchiveStem(version, os, os === "windows" ? "x64" : arch === "arm64" ? "arm64" : "x64")}.tar.gz`;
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
  return version ? [`${RELEASE_MIRROR}/v${version}`, `https://github.com/${RELEASE_REPO}/releases/download/v${version}`] : [`${RELEASE_MIRROR}/latest`, `https://github.com/${RELEASE_REPO}/releases/latest/download`];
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
    const os = releaseOs(at.platform);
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
