/**
 * `bun release/electron.ts [--out dist] [--arch x64|arm64] [--dir]`: the Electron desktop client
 * (desktop/electron, docs/electron-desktop.md) packaged for the system this runs on, with the
 * repository's version, named for the release (docs/release.md#the-electron-app):
 *
 *   <prefix>-<version>-macos-<arch>[-unsigned].dmg   the app in a disk image
 *   <prefix>-<version>-macos-<arch>[-unsigned].zip   the same app zipped
 *   <prefix>-<version>-windows-<arch>[-unsigned].exe the installer (NSIS, per user)
 *   <prefix>-<version>-linux-<arch>.AppImage         one file to run
 *   <prefix>-<version>-linux-<arch>.tar.gz           the unpacked app
 *
 * <prefix> is `ai-space-desktop-electron` while the native clients are AI Space Desktop, and
 * `ai-space-desktop` once DESKTOP_CLIENT (release/manifest.ts) is "electron". `--dir` packages
 * the unpacked app only, unsigned and unnamed (desktop/electron/release/<system>…): the check
 * that it builds. It builds with desktop/electron's own build.ts and package.ts, in a process
 * of their own: they need that folder's node_modules (installed here when missing).
 *
 * Signing comes from the environment and is optional, as for the native clients:
 *   macOS    SIGN_IDENTITY, the "Developer ID Application: …" identity that
 *            .github/actions/macos-signing put in $RUNNER_TEMP/release.keychain-db, with APPLE_ID,
 *            APPLE_TEAM_ID and APPLE_APP_PASSWORD for notarytool. As in
 *            desktop/macos/scripts/package.sh, a signed build without them fails rather than ship
 *            un-notarized. Passed to electron-builder as CSC_NAME, CSC_KEYCHAIN and
 *            APPLE_APP_SPECIFIC_PASSWORD; the app is notarized and stapled, then checked.
 *   Windows  WIN_CSC_LINK (a .pfx, base64 or a path) and WIN_CSC_KEY_PASSWORD, electron-builder's own.
 *   Linux    nothing: SHA256SUMS is what a download is checked against.
 */
import { copyFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SPACE_ROOT } from "../src/space/config.ts";
import { readVersion } from "../src/space/version.ts";
import { type DesktopClient, DESKTOP_CLIENT, electronPrefix } from "./manifest.ts";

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
export const ELECTRON_KINDS: Record<ElectronOs, string[]> = { macos: [".dmg", ".zip"], windows: [".exe"], linux: [".AppImage", ".tar.gz"] };

/** A published file's name; `-unsigned` marks a Mac or Windows build nobody signed (Linux has no signing). */
export function electronFileName(o: { version: string; os: ElectronOs; arch: ElectronArch; ext: string; signed: boolean; client?: DesktopClient }): string {
  const unsigned = o.os !== "linux" && !o.signed ? "-unsigned" : "";
  return `${electronPrefix(o.client ?? DESKTOP_CLIENT)}-${o.version}-${o.os}-${o.arch}${unsigned}${o.ext}`;
}

/**
 * Whether this build is signed, and the variables electron-builder reads for it, from the release's
 * own (see the file's comment). Throws for a Mac identity without notarization credentials.
 */
export function signing(os: ElectronOs, env: Record<string, string | undefined>): { signed: boolean; env: Record<string, string> } {
  if (os === "macos") {
    const identity = env.SIGN_IDENTITY?.trim();
    if (!identity || identity === "-") return { signed: false, env: {} };
    if (!env.APPLE_ID || !env.APPLE_TEAM_ID || !env.APPLE_APP_PASSWORD) throw new Error("SIGN_IDENTITY is set but APPLE_ID, APPLE_TEAM_ID or APPLE_APP_PASSWORD is not: a signed build must be notarized");
    const out: Record<string, string> = {
      // electron-builder wants the name without the certificate type and picks the type itself.
      CSC_NAME: identity.replace(/^Developer ID Application:\s*/, ""),
      APPLE_ID: env.APPLE_ID,
      APPLE_TEAM_ID: env.APPLE_TEAM_ID,
      APPLE_APP_SPECIFIC_PASSWORD: env.APPLE_APP_PASSWORD,
    };
    if (env.RUNNER_TEMP) out.CSC_KEYCHAIN = join(env.RUNNER_TEMP, "release.keychain-db");
    return { signed: true, env: out };
  }
  if (os === "windows") return { signed: Boolean(env.WIN_CSC_LINK || env.CSC_LINK), env: {} };
  return { signed: false, env: {} };
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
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

export async function releaseElectron(opts: { out: string; arch?: ElectronArch; dir?: boolean; root?: string }): Promise<string[]> {
  const root = opts.root ?? SPACE_ROOT;
  const app = join(root, "desktop", "electron");
  const os = electronOs();
  const arch = opts.arch ?? electronArch();
  const version = await readVersion(root);
  const sign = opts.dir ? { signed: false, env: {} } : signing(os, process.env);
  const bun = process.execPath;

  if (!(await exists(join(app, "node_modules")))) await step([bun, "install", "--frozen-lockfile"], app);
  await step([bun, "build.ts"], app);
  await rm(join(app, "release"), { recursive: true, force: true });
  const printed = await step([bun, "package.ts", "--arch", arch, ...(opts.dir ? ["--dir"] : [])], app, sign.env);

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
  if (os === "macos" && sign.signed) {
    // The same checks as the native DMG's: a valid signature, a stapled ticket, Gatekeeper's yes.
    for (const d of (await readdir(join(app, "release"))).filter((n) => n.startsWith("mac"))) {
      for (const bundle of (await readdir(join(app, "release", d))).filter((n) => n.endsWith(".app"))) {
        const path = join(app, "release", d, bundle);
        await step(["codesign", "--verify", "--deep", "--strict", "--verbose=2", path], root);
        await step(["xcrun", "stapler", "validate", path], root);
        await step(["spctl", "--assess", "--type", "execute", "--verbose", path], root);
      }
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
  const arch = value("--arch");
  if (arch !== undefined && arch !== "x64" && arch !== "arm64") throw new Error("--arch is x64 or arm64");
  const files = await releaseElectron({ out: value("--out") ?? join(SPACE_ROOT, "dist"), dir: argv.includes("--dir"), ...(arch ? { arch } : {}) });
  console.log(files.join("\n"));
}
