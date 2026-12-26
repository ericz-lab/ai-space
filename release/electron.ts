/**
 * `bun release/electron.ts [--out dist] [--arch x64|arm64] [--dir] [--check-payload <release dir>]`: AI Space Desktop, the Electron
 * client (desktop/electron, docs/electron-desktop.md), packaged for the system this runs on, with the
 * repository's version, named for the release (docs/release.md#ai-space-desktop):
 *
 *   ai-space-desktop-<version>-macos-<arch>[-unsigned].dmg   the app in a disk image (arm64, x64)
 *   ai-space-desktop-<version>-macos-<arch>[-unsigned].zip   the same app, which an installed client
 *                                                            updates itself from
 *   …macos-<arch>[-unsigned].zip.blockmap                    the .zip's blocks, so that client fetches
 *                                                            only what is new since its last one
 *   ai-space-desktop-<version>-windows-x64[-unsigned].exe    the installer (NSIS, per user); x64 only,
 *                                                            Windows on Arm runs it emulated
 *   ai-space-desktop-<version>-linux-<arch>.AppImage         one file to run (x64, arm64)
 *   ai-space-desktop-<version>-linux-<arch>.tar.gz           the unpacked app
 *
 * The names without the version exist on the R2 mirror's latest/ only (release/mirror.ts). `--dir` packages
 * the unpacked app only, without the release's certificates and unnamed (desktop/electron/release/<system>…): the check
 * that it builds. It builds with desktop/electron's own build.ts and package.ts, in a process
 * of their own: they need that folder's node_modules (installed here when missing).
 *
 * Every system's package carries the Server for its CPU (desktop/electron/package.ts builds it with
 * release/server.ts into resources/space/, docs/release.md#the-server-inside-the-client). After
 * packaging, `checkPackagedPayload` reads it back from each unpacked app: payload.json, the archive's
 * SHA-256, and the same version as the client (`--check-payload <dir>` runs only that check). `--signer
 * <requirement>` stands in for RELEASE_SIGNERS, to try the signing with a certificate of one's own.
 *
 * Signing comes from the environment and is optional:
 *   macOS    SIGN_IDENTITY, the "Developer ID Application: …" identity that
 *            .github/actions/macos-signing put in $RUNNER_TEMP/release.keychain-db, with APPLE_ID,
 *            APPLE_TEAM_ID and APPLE_APP_PASSWORD for notarytool. A signed build without them fails
 *            rather than ship un-notarized. Passed to electron-builder as CSC_NAME, CSC_KEYCHAIN and
 *            APPLE_APP_SPECIFIC_PASSWORD; the app is notarized and stapled, then checked. Without
 *            an identity the app is signed ad hoc (package.ts) and the file still named `-unsigned`.
 *            Either way, `codesign --verify` must pass before anything is written to --out.
 *            SELF_SIGN_SHA1, when there is no Developer ID: the SHA-1 of a self-signed certificate in the
 *            same keychain (package.ts, scripts/sign-mac.cjs). Not notarized, so macOS still asks at the
 *            first launch of a download, but every version is the same app to it. A signed app must meet
 *            one of RELEASE_SIGNERS (src/space/release-names.ts), or nothing is written.
 *   Windows  WIN_CSC_LINK (a .pfx, base64 or a path) and WIN_CSC_KEY_PASSWORD, electron-builder's own.
 *   Linux    nothing: SHA256SUMS is what a download is checked against.
 */
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PAYLOAD_JSON, type PayloadInfo, sha256 } from "./server.ts";
import { SPACE_ROOT } from "../src/space/paths.ts";
import { signedByOne } from "../src/space/release-names.ts";
import { readVersion } from "../src/space/version.ts";
import { DESKTOP_PREFIX } from "./manifest.ts";

export type ElectronOs = "macos" | "windows" | "linux";
export type ElectronArch = "x64" | "arm64";

export function electronOs(platform: string = process.platform): ElectronOs {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  throw new Error(`no Electron client for ${platform}`);
}

export function electronArch(arch: string = process.arch): ElectronArch {
  if (arch === "x64" || arch === "arm64") return arch;
  throw new Error(`no Electron client for ${arch}`);
}

/** The files one system's build publishes, by their extension. */
export const ELECTRON_KINDS: Record<ElectronOs, string[]> = { macos: [".dmg", ".zip", ".zip.blockmap"], windows: [".exe"], linux: [".AppImage", ".tar.gz"] };

/** The CPUs each system's client is published for: no Windows arm64 (the x64 installer runs there emulated). */
export const ELECTRON_ARCHS: Record<ElectronOs, ElectronArch[]> = { macos: ["arm64", "x64"], windows: ["x64"], linux: ["x64", "arm64"] };

/** A published file's name; `-unsigned` marks a Mac or Windows build without a certificate (a Mac's is signed ad hoc; Linux has no signing). */
export function electronFileName(o: { version: string; os: ElectronOs; arch: ElectronArch; ext: string; signed: boolean }): string {
  const unsigned = o.os !== "linux" && !o.signed ? "-unsigned" : "";
  return `${DESKTOP_PREFIX}-${o.version}-${o.os}-${o.arch}${unsigned}${o.ext}`;
}

/**
 * Whether this build is signed, and the variables electron-builder reads for it, from the release's
 * own (see the file's comment). A Developer ID goes before a self-signed certificate. Throws for a
 * Developer ID without notarization credentials.
 */
export function signing(os: ElectronOs, env: Record<string, string | undefined>): { signed: boolean; notarized?: boolean; env: Record<string, string> } {
  if (os === "macos") {
    const identity = env.SIGN_IDENTITY?.trim();
    const keychain = env.RUNNER_TEMP ? join(env.RUNNER_TEMP, "release.keychain-db") : undefined;
    if (!identity || identity === "-") {
      const sha1 = env.SELF_SIGN_SHA1?.trim();
      if (!sha1) return { signed: false, env: {} };
      if (!/^[0-9a-f]{40}$/i.test(sha1)) throw new Error("SELF_SIGN_SHA1 is not a certificate's SHA-1");
      return { signed: true, env: { SELF_SIGN_SHA1: sha1, ...(keychain ? { SELF_SIGN_KEYCHAIN: keychain } : {}) } };
    }
    if (!env.APPLE_ID || !env.APPLE_TEAM_ID || !env.APPLE_APP_PASSWORD) throw new Error("SIGN_IDENTITY is set but APPLE_ID, APPLE_TEAM_ID or APPLE_APP_PASSWORD is not: a signed build must be notarized");
    const out: Record<string, string> = {
      // electron-builder wants the name without the certificate type and picks the type itself.
      CSC_NAME: identity.replace(/^Developer ID Application:\s*/, ""),
      APPLE_ID: env.APPLE_ID,
      APPLE_TEAM_ID: env.APPLE_TEAM_ID,
      APPLE_APP_SPECIFIC_PASSWORD: env.APPLE_APP_PASSWORD,
    };
    if (keychain) out.CSC_KEYCHAIN = keychain;
    return { signed: true, notarized: true, env: out };
  }
  if (os === "windows") return { signed: Boolean(env.WIN_CSC_LINK || env.CSC_LINK), env: {} };
  return { signed: false, env: {} };
}

/** Runs `cmd` in `cwd`; its output is shown and also returned. */
async function step(cmd: string[], cwd: string, env: Record<string, string> = {}): Promise<string> {
  const proc = Bun.spawn(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "inherit" });
  let text = "";
  const decoder = new TextDecoder();
  const reader = proc.stdout.getReader();
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    const s = decoder.decode(r.value, { stream: true });
    text += s;
    process.stderr.write(s);
  }
  const code = await proc.exited;
  if (code !== 0) throw new Error(`${cmd.join(" ")} exited ${code}`);
  return text;
}

/**
 * A file inside an asar archive (electron's format: a pickled JSON header, then the files), or
 * undefined. Enough to read the packaged client's own package.json without Electron.
 */
export async function readAsarFile(asar: string, path: string): Promise<Uint8Array | undefined> {
  const bytes = await Bun.file(asar).bytes();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = view.getUint32(4, true);
  const jsonSize = view.getUint32(12, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(16, 16 + jsonSize))) as AsarDir;
  let node: AsarNode | undefined = header;
  for (const part of path.split("/")) node = node && "files" in node ? node.files[part] : undefined;
  if (!node || !("offset" in node)) return undefined;
  const start = 8 + headerSize + Number(node.offset);
  return bytes.subarray(start, start + node.size);
}
type AsarDir = { files: Record<string, AsarNode> };
type AsarNode = AsarDir | { offset: string; size: number };

/** The `resources` folders of the unpacked apps electron-builder left in `release/`. */
export async function packagedResources(releaseDir: string): Promise<string[]> {
  const out: string[] = [];
  for (const d of (await readdir(releaseDir).catch(() => [] as string[])).filter((n) => /^(mac|win|linux)/.test(n))) {
    const dir = join(releaseDir, d);
    if (!(await stat(dir)).isDirectory()) continue;
    const apps = (await readdir(dir)).filter((n) => n.endsWith(".app"));
    if (apps.length) out.push(...apps.map((a) => join(dir, a, "Contents", "Resources")));
    else if (existsSync(join(dir, "resources"))) out.push(join(dir, "resources"));
  }
  return out;
}

/**
 * The Server inside one packaged app: `space/payload.json` names an archive that is there with that
 * SHA-256, of the client's own version (its app.asar package.json), for `os`. Returns what it found.
 */
export async function checkPackagedPayload(resources: string, expect: { version?: string; os?: ElectronOs } = {}): Promise<PayloadInfo & { clientVersion: string }> {
  const dir = join(resources, "space");
  const p = (await Bun.file(join(dir, PAYLOAD_JSON)).json().catch(() => undefined)) as PayloadInfo | undefined;
  if (!p) throw new Error(`${dir}: no ${PAYLOAD_JSON}`);
  const names = (await readdir(dir)).filter((n) => n !== PAYLOAD_JSON);
  if (names.length !== 1 || names[0] !== p.file) throw new Error(`${dir}: expected only ${p.file} beside ${PAYLOAD_JSON}, found ${names.join(", ") || "nothing"}`);
  const got = sha256(await Bun.file(join(dir, p.file)).bytes());
  if (got !== p.sha256) throw new Error(`${join(dir, p.file)}: SHA-256 ${got}, payload.json says ${p.sha256}`);
  const pkg = await readAsarFile(join(resources, "app.asar"), "package.json");
  if (!pkg) throw new Error(`${resources}/app.asar: no package.json`);
  const clientVersion = (JSON.parse(new TextDecoder().decode(pkg)) as { version: string }).version;
  if (clientVersion !== p.version) throw new Error(`the client is ${clientVersion} and the Server inside it ${p.version}`);
  if (expect.version && p.version !== expect.version) throw new Error(`the Server inside is ${p.version}, this release is ${expect.version}`);
  if (expect.os && p.os !== expect.os) throw new Error(`the Server inside is for ${p.os}, this package for ${expect.os}`);
  return { ...p, clientVersion };
}

/** `signers`: who may have signed it; another list only to try this with a certificate of one's own. */
export async function releaseElectron(opts: { out: string; arch?: ElectronArch; dir?: boolean; root?: string; signers?: string[] }): Promise<string[]> {
  const root = opts.root ?? SPACE_ROOT;
  const app = join(root, "desktop", "electron");
  const os = electronOs();
  const arch = opts.arch ?? electronArch();
  if (!opts.dir && !ELECTRON_ARCHS[os].includes(arch)) throw new Error(`AI Space Desktop is not published for ${os}-${arch} (${ELECTRON_ARCHS[os].join(", ")} only)`);
  const version = await readVersion(root);
  const sign = opts.dir ? { signed: false, env: {} } : signing(os, process.env);
  const bun = process.execPath;

  if (!existsSync(join(app, "node_modules"))) await step([bun, "install", "--frozen-lockfile"], app);
  await step([bun, "build.ts"], app);
  await rm(join(app, "release"), { recursive: true, force: true });
  const printed = await step([bun, "package.ts", "--arch", arch, ...(opts.dir ? ["--dir"] : [])], app, sign.env);

  const resources = await packagedResources(join(app, "release"));
  if (!resources.length) throw new Error(`${app}/release: no unpacked app to check the Server inside`);
  for (const r of resources) {
    const p = await checkPackagedPayload(r, { version, os });
    console.error(`[electron] ${r}: the Server ${p.version} (${p.commit.slice(0, 12)}, ${p.os}-${p.arch}, ${(p.size / 1e6).toFixed(1)} MB) matches payload.json and the client ${p.clientVersion}`);
  }

  // Every Mac app, the ad-hoc signed ones too: macOS calls a downloaded app with an invalid signature damaged.
  const bundles = os === "macos" ? resources.map((r) => resolve(r, "..", "..")) : [];
  for (const path of bundles) await step(["codesign", "--verify", "--deep", "--strict", "--verbose=2", path], root);

  // Before anything is written: a release by another certificate would leave every installed client behind.
  if (sign.signed) {
    for (const path of bundles) {
      const id = (await step(["plutil", "-extract", "CFBundleIdentifier", "raw", "-o", "-", join(path, "Contents", "Info.plist")], root)).trim();
      await step(["codesign", "--verify", `-R=${signedByOne(id, opts.signers)}`, path], root).catch(() => {
        throw new Error(`${path} is signed by none of RELEASE_SIGNERS (src/space/release-names.ts, docs/release.md#signing-secrets)`);
      });
    }
  }

  if (opts.dir) {
    const dirs = (await readdir(join(app, "release"))).filter((n) => /^(mac|win|linux)/.test(n));
    if (!dirs.length) throw new Error(`${app}/release: no unpacked app`);
    return dirs.map((n) => join(app, "release", n));
  }

  // package.ts prints what electron-builder made, one path a line.
  const made = printed.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/") || /^[A-Za-z]:[\\/]/.test(l));
  const out = resolve(opts.out);
  await mkdir(out, { recursive: true });
  const written: string[] = [];
  for (const ext of ELECTRON_KINDS[os]) {
    const found = made.filter((p) => p.endsWith(ext));
    if (found.length !== 1) throw new Error(`electron-builder made ${found.length} ${ext} files for ${os}-${arch}, expected one: ${made.join(", ") || "(none)"}`);
    const name = join(out, electronFileName({ version, os, arch, ext, signed: sign.signed }));
    await copyFile(found[0]!, name);
    written.push(name);
  }
  if (sign.notarized) {
    // A stapled ticket, Gatekeeper's yes (`bundles` is empty but on a Mac).
    for (const path of bundles) {
      await step(["xcrun", "stapler", "validate", path], root);
      await step(["spctl", "--assess", "--type", "execute", "--verbose", path], root);
    }
  }
  return written;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const only = value("--check-payload");
  if (only) {
    const found = await packagedResources(only);
    if (!found.length) throw new Error(`${only}: no unpacked app`);
    for (const r of found) console.log(JSON.stringify(await checkPackagedPayload(r, { version: await readVersion(SPACE_ROOT) })));
    process.exit(0);
  }
  const arch = value("--arch");
  if (arch !== undefined && arch !== "x64" && arch !== "arm64") throw new Error("--arch is x64 or arm64");
  const signer = value("--signer");
  const files = await releaseElectron({ ...(signer ? { signers: [signer] } : {}), out: value("--out") ?? join(SPACE_ROOT, "dist"), dir: argv.includes("--dir"), ...(arch ? { arch } : {}) });
  console.log(files.join("\n"));
}
