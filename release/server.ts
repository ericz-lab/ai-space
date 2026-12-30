/**
 * `bun release/server.ts [--out dist] [--os linux|macos|windows] [--arch x64|arm64] [--if-stale]`: the Server,
 * packed as one archive for a system and CPU (this machine's unless named), which AI Space Desktop
 * carries inside it as its payload (docs/release.md#the-server-inside-the-client). Beside the
 * archive it writes `payload.json` (version, commit, the archive's name and SHA-256).
 *
 *   ai-space-<version>-<os>-<arch>.tar.gz
 *     ai-space-<version>-<os>-<arch>/
 *       install.sh          release/install.sh: install or upgrade from this directory
 *                           (the windows archive: install.ps1, release/install.ps1)
 *       RELEASE.json        product, version, commit, os, arch, bun
 *       runtime/bun         the Bun that built it, so the machine needs none (windows: bun.exe)
 *       node_modules/       production dependencies, installed from bun.lock
 *       src/ skills/ bin/ deploy/ docs/ ...   the committed tree, without tests
 *
 * Only committed files go in (`git ls-files`), so a dirty checkout cannot leak into a release.
 *
 * Another system's or CPU's archive differs from this one's in its Bun only: the production
 * dependencies are pure JavaScript (a native file among them stops the build), so the tree is the
 * same, and `fetchBun` downloads the pinned Bun for the target from Bun's own release, checked
 * against its published SHA256SUMS. A Windows arm64 archive carries the x64 `bun.exe`, which Windows
 * on Arm runs emulated (RELEASE.json `bunArch`): Bun 1.3.0 had no Windows arm64 build (1.4.5 has one,
 * not used here yet).
 */
import { chmod, cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { SPACE_ROOT } from "../src/space/paths.ts";
import { releaseOs, serverArchiveStem } from "../src/space/release-names.ts";
import { readVersion } from "../src/space/version.ts";

/** Top-level paths of the tree that go into the archive. */
export const INCLUDE = ["src/", "skills/", "bin/", "deploy/", "docs/", "package.json", "bun.lock", "tsconfig.json", ".env.example", "AGENTS.md", "CLAUDE.md", "README.md", "README.zh-CN.md", "LICENSE", "LICENSE-MIT", "NOTICE.md", "COMMERCIAL.md"];

/** Whether a committed path goes into the archive. */
export function included(path: string): boolean {
  if (/\.test\.tsx?$/.test(path)) return false;
  return INCLUDE.some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p));
}

export type ReleaseInfo = { product: "ai-space"; edition: "server"; version: string; commit: string; os: string; arch: string; bun: string; bunArch?: string };

export type TargetOs = "linux" | "macos" | "windows";
export type TargetArch = "x64" | "arm64";
export type Target = { os: TargetOs; arch: TargetArch };

/** This machine as a target. */
export function hostTarget(): Target {
  const os = releaseOs() as TargetOs;
  if (!["linux", "macos", "windows"].includes(os) || (process.arch !== "x64" && process.arch !== "arm64")) throw new Error(`no Server archive for ${process.platform}-${process.arch}`);
  return { os, arch: process.arch };
}

/** The Bun inside a release tree, relative to it; `platform` is Node's spelling or a target's os. */
export const runtimeBun = (platform: string = process.platform): string => join("runtime", platform === "win32" || platform === "windows" ? "bun.exe" : "bun");

/**
 * Bun's release file for a target: `bun-<os>-<cpu>.zip`, with the CPU Bun builds. Bun publishes no
 * Windows arm64 build at the pinned version, so that target takes the x64 one (emulated there).
 */
export function bunAsset(t: Target): { asset: string; arch: TargetArch } {
  const os = t.os === "macos" ? "darwin" : t.os;
  const arch: TargetArch = t.os === "windows" ? "x64" : t.arch;
  return { asset: `bun-${os}-${arch === "arm64" ? "aarch64" : "x64"}.zip`, arch };
}

/** `<sha256>  <name>` lines, as Bun's SHASUMS256.txt and our SHA256SUMS have them. */
export function sumOf(text: string, name: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (m && m[2] === name) return m[1]!.toLowerCase();
  }
  return undefined;
}

export const sha256 = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** Unpacks a zip into `into`: `unzip` where it is, Windows' own tar (bsdtar reads zip) there. */
async function unzip(zip: string, into: string): Promise<void> {
  const cmd = process.platform === "win32" ? [join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), "-xf", zip, "-C", into] : ["unzip", "-q", "-o", zip, "-d", into];
  await run(cmd, into);
}

export const BUN_RELEASES = "https://github.com/oven-sh/bun/releases/download";

/**
 * Downloads Bun `version` for a target from Bun's release (`base`, a stand-in in the tests), checks
 * the zip against that release's SHASUMS256.txt and returns the path of the unpacked binary in a
 * new temporary directory. Nothing unchecked is ever unpacked.
 */
export async function fetchBun(version: string, os: TargetOs, arch: TargetArch, opts: { base?: string; fetch?: typeof fetch } = {}): Promise<{ path: string; arch: TargetArch; dir: string }> {
  const get = opts.fetch ?? fetch;
  const base = `${(opts.base ?? BUN_RELEASES).replace(/\/+$/, "")}/bun-v${version.replace(/^v/, "")}`;
  const { asset, arch: bunArch } = bunAsset({ os, arch });
  const load = async (name: string) => {
    const r = await get(`${base}/${name}`, { redirect: "follow", signal: AbortSignal.timeout(300_000) });
    if (!r.ok) throw new Error(`could not download ${base}/${name} (HTTP ${r.status})`);
    return new Uint8Array(await r.arrayBuffer());
  };
  const want = sumOf(new TextDecoder().decode(await load("SHASUMS256.txt")), asset);
  if (!want) throw new Error(`${base}/SHASUMS256.txt names no ${asset}`);
  const zip = await load(asset);
  const got = sha256(zip);
  if (got !== want) throw new Error(`${asset}: SHA-256 ${got} is not the published ${want}`);
  const dir = await mkdtemp(join(tmpdir(), "ai-space-bun-"));
  await Bun.write(join(dir, asset), zip);
  await unzip(join(dir, asset), dir);
  const exe = os === "windows" ? "bun.exe" : "bun";
  const path = join(dir, asset.replace(/\.zip$/, ""), exe);
  if (!(await Bun.file(path).exists())) throw new Error(`${asset} holds no ${asset.replace(/\.zip$/, "")}/${exe}`);
  return { path, arch: bunArch, dir };
}

/** Native files a dependency could bring (a `.node` addon, a prebuilt binary): none may be in the tree. */
export async function nativeFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (/\.(node|dylib|so|dll)$/i.test(e.name) || /\.so\.\d/.test(e.name)) found.push(p);
    }
  };
  await walk(dir);
  return found;
}

export function archiveName(info: Pick<ReleaseInfo, "version" | "os" | "arch">): string {
  return serverArchiveStem(info.version, info.os, info.arch);
}

export async function run(cmd: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "inherit" });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} exited ${code}`);
  return out;
}

/**
 * Folders of native files a dependency does without: `space` in a terminal draws with pi-tui, which tries its
 * own for a clipboard picture and held modifier keys, and goes on when they are not there. Left out, the tree
 * stays the same for every system, and no installed release carries a binary nobody signed.
 */
export const OPTIONAL_NATIVES = ["@earendil-works/pi-tui/native"];

/**
 * The release tree the Server runs from, at `stage`: the committed files, production
 * dependencies, `runtime/bun` and `RELEASE.json`. `buildServer` puts the installer beside it and
 * packs it.
 */
export async function stageRelease(opts: { root?: string; stage: string; target?: Target; bunBase?: string }): Promise<ReleaseInfo> {
  const root = opts.root ?? SPACE_ROOT;
  const host = hostTarget();
  const target = opts.target ?? host;
  const native = target.os === host.os && bunAsset(target).arch === host.arch;
  const info: ReleaseInfo = {
    product: "ai-space",
    edition: "server",
    version: await readVersion(root),
    commit: (process.env.GITHUB_SHA || (await run(["git", "rev-parse", "HEAD"], root))).trim(),
    os: target.os,
    arch: target.arch,
    bun: Bun.version,
    ...(bunAsset(target).arch !== target.arch ? { bunArch: bunAsset(target).arch } : {}),
  };
  const stage = resolve(opts.stage);
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage, { recursive: true });

  const files = (await run(["git", "ls-files", "-z"], root)).split("\0").filter((f) => f && included(f));
  for (const f of files) {
    await mkdir(dirname(join(stage, f)), { recursive: true });
    await cp(join(root, f), join(stage, f), { preserveTimestamps: true });
  }
  console.error(`[release] ${files.length} files`);

  await run([process.execPath, "install", "--frozen-lockfile", "--production"], stage);
  for (const dir of OPTIONAL_NATIVES) await rm(join(stage, "node_modules", dir), { recursive: true, force: true });
  // One tree for every target: a native file would be this machine's alone.
  const natives = await nativeFiles(join(stage, "node_modules"));
  if (natives.length) throw new Error(`the production dependencies are not pure JavaScript, so this tree cannot serve another system: ${natives.join(", ")}`);
  await mkdir(join(stage, "runtime"), { recursive: true });
  const bun = join(stage, runtimeBun(target.os));
  if (native) await cp(process.execPath, bun);
  else {
    const got = await fetchBun(Bun.version, target.os, target.arch, opts.bunBase ? { base: opts.bunBase } : {});
    await cp(got.path, bun);
    await rm(got.dir, { recursive: true, force: true });
  }
  await chmod(bun, 0o755);
  await Bun.write(join(stage, "RELEASE.json"), `${JSON.stringify(info, null, 2)}\n`);
  return info;
}

/** What AI Space Desktop carries beside the archive (docs/release.md#the-server-inside-the-client). */
export type PayloadInfo = { product: "ai-space"; version: string; commit: string; os: TargetOs; arch: TargetArch; file: string; sha256: string; size: number; bun: string };

export const PAYLOAD_JSON = "payload.json";

export async function buildServer(opts: { root?: string; out: string; target?: Target; bunBase?: string }): Promise<string> {
  const root = opts.root ?? SPACE_ROOT;
  const out = resolve(opts.out);
  const target = opts.target ?? hostTarget();
  const name = archiveName({ version: await readVersion(root), os: target.os, arch: target.arch });
  const stage = join(out, name);
  const info = await stageRelease({ root, stage, target, ...(opts.bunBase ? { bunBase: opts.bunBase } : {}) });
  // Each system's archive carries the installer that system can run.
  const installer = target.os === "windows" ? "install.ps1" : "install.sh";
  await cp(join(root, "release", installer), join(stage, installer));
  await chmod(join(stage, installer), 0o755);

  const archive = join(out, `${name}.tar.gz`);
  await rm(archive, { force: true });
  // Windows' own tar: a `tar` found on the search path there may be Git's, which reads `C:` as a remote host.
  const tar = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  await run([tar, "-czf", archive, "-C", out, name], root);
  await rm(stage, { recursive: true, force: true });
  const bytes = await Bun.file(archive).bytes();
  const payload: PayloadInfo = { product: "ai-space", version: info.version, commit: info.commit, os: target.os, arch: target.arch, file: basename(archive), sha256: sha256(bytes), size: bytes.byteLength, bun: info.bun };
  await Bun.write(join(out, PAYLOAD_JSON), `${JSON.stringify(payload, null, 2)}\n`);
  return archive;
}

/**
 * The payload already in `out` when it is this tree's for `target`: same version and commit, no
 * change to a file that goes into it since, and the archive the SHA-256 says. `--if-stale` builds
 * only otherwise, so a release job builds, smoke-tests and then packages one archive.
 */
export async function payloadCurrent(out: string, target: Target, root: string = SPACE_ROOT): Promise<PayloadInfo | undefined> {
  const p = (await Bun.file(join(out, PAYLOAD_JSON)).json().catch(() => undefined)) as PayloadInfo | undefined;
  if (!p || p.os !== target.os || p.arch !== target.arch || p.version !== (await readVersion(root))) return undefined;
  if (p.commit !== (process.env.GITHUB_SHA || (await run(["git", "rev-parse", "HEAD"], root))).trim()) return undefined;
  const dirty = await run(["git", "status", "--porcelain", "--", ...INCLUDE, "release/install.sh", "release/install.ps1"], root);
  if (dirty.trim()) return undefined;
  const file = Bun.file(join(out, p.file));
  if (!(await file.exists()) || sha256(await file.bytes()) !== p.sha256) return undefined;
  return p;
}

export function parseTarget(argv: readonly string[]): Target {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const host = hostTarget();
  const os = value("--os") ?? host.os;
  const arch = value("--arch") ?? host.arch;
  if (os !== "linux" && os !== "macos" && os !== "windows") throw new Error("--os is linux, macos or windows");
  if (arch !== "x64" && arch !== "arm64") throw new Error("--arch is x64 or arm64");
  return { os, arch };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--out");
  const out = i >= 0 ? argv[i + 1]! : join(SPACE_ROOT, "dist");
  const target = parseTarget(argv);
  const ready = argv.includes("--if-stale") ? await payloadCurrent(resolve(out), target) : undefined;
  if (ready) console.error(`[release] ${ready.file} is current (${ready.commit.slice(0, 12)}), not built again`);
  console.log(ready ? join(resolve(out), ready.file) : await buildServer({ out, target }));
}
