/**
 * `bun desktop/electron/package.ts [--dir] [--mac|--win|--linux] [--arch x64|arm64]`: package the built client
 * (dist/, from build.ts) with electron-builder into desktop/electron/release/.
 *
 *   macOS    dmg and zip, arm64 and x64 (an installed app updates itself from the zip, docs/electron-desktop.md#updates)
 *   Windows  NSIS installer, x64 (Windows on Arm runs it emulated)
 *   Linux    AppImage + tar.gz (with install.sh and the icon beside the executable), x64 and arm64
 *
 * `--dir` makes only the unpacked app for this machine (no installer), which is what can be
 * checked on one Mac. Without a platform flag it packages for the system it runs on. `--arch`
 * keeps one CPU's packages only (release/electron.ts builds each CPU on its own runner). The name,
 * id and executable come from src/brand.ts; the version is the repository's (root package.json).
 * Signing: electron-builder's own variables name an identity (CSC_NAME / CSC_LINK on macOS, CSC_LINK
 * on Windows), and the Mac app is then notarized when APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD and
 * APPLE_TEAM_ID are set; release/electron.ts sets them from the release's secrets. SELF_SIGN_SHA1 (with
 * SELF_SIGN_KEYCHAIN) names a self-signed certificate for the Mac app instead. Without either,
 * Windows is unsigned and the Mac app is signed ad hoc (`macSigning`).
 *
 * The `aispace://` scheme is registered with the system by the package (macOS Info.plist, the NSIS
 * installer, the Linux .desktop file). macOS gets the microphone's usage text (a Space's voice
 * input, and holding a key to talk in any app) and the entitlement a signed, hardened build needs
 * to open it. The native key hook of voice (uiohook-napi, src/main/voice-keys.ts) ships its
 * prebuilt .node files; they are unpacked from the asar (a native module cannot load from inside it),
 * as is dist/native/ (Windows' foreground watch, a PowerShell script PowerShell must read from disk).
 *
 * The Server goes inside, as one file (docs/electron-desktop.md#this-computers-space): for each
 * system and CPU packaged, release/server.ts builds its archive into build/space/<os>-<arch>/ (or
 * keeps the one there when it is this tree's, `--if-stale`), and the package carries it with its
 * payload.json in `resources/space/`. It is never unpacked into the app, so the app's signature
 * covers it as one opaque file; the client installs from it (src/main/local-space.ts).
 */
import { readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build, Platform, type Configuration } from "electron-builder";
import { BRAND } from "./src/brand.ts";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "..", "..");
const argv = process.argv.slice(2);
const dirOnly = argv.includes("--dir");
const onlyArch = argv.includes("--arch") ? argv[argv.indexOf("--arch") + 1] : undefined;
if (onlyArch !== undefined && onlyArch !== "x64" && onlyArch !== "arm64") throw new Error("--arch is x64 or arm64");

async function icons(): Promise<string> {
  const out = join(HERE, "build", "icons");
  const electron = String(require(join(HERE, "node_modules", "electron", "index.js")));
  const p = Bun.spawn([electron, join(HERE, "scripts", "render-icon.cjs"), join(ROOT, "docs", "logo.svg"), out], { stdout: "inherit", stderr: "inherit" });
  if ((await p.exited) !== 0) throw new Error("icon rendering failed");
  return out;
}

/** electron-builder's name of a system (its `${os}`), and the Server archive's. */
const SYSTEMS = { mac: "macos", win: "windows", linux: "linux" } as const;
type BuilderOs = keyof typeof SYSTEMS;

/** The folder a system and CPU's Server payload is kept in before it is packaged. */
export const payloadDir = (os: BuilderOs, arch: "x64" | "arm64") => join(HERE, "build", "space", `${os}-${arch}`);

/** The CPUs a run packages for a system: what its targets build (see `config`), or the one `--arch` names. Windows is x64 only. */
export function packagedArchs(os: BuilderOs, o: { dirOnly: boolean; onlyArch?: "x64" | "arm64"; hostArch?: string }): ("x64" | "arm64")[] {
  if (os === "win" && o.onlyArch === "arm64") throw new Error("there is no Windows arm64 client: Windows on Arm runs the x64 one");
  if (o.onlyArch) return [o.onlyArch];
  if (o.dirOnly) return [os === "mac" && o.hostArch === "arm64" ? "arm64" : "x64"];
  return os === "win" ? ["x64"] : ["arm64", "x64"];
}

/** Builds (or keeps, when current) the Server payload of each CPU, leaving only its archive and payload.json in its folder. */
async function payloads(os: BuilderOs, archs: ("x64" | "arm64")[]): Promise<void> {
  for (const arch of archs) {
    const dir = payloadDir(os, arch);
    const p = Bun.spawn([process.execPath, join(ROOT, "release", "server.ts"), "--out", dir, "--os", SYSTEMS[os], "--arch", arch, "--if-stale"], { cwd: ROOT, stdout: "pipe", stderr: "inherit" });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    if (code !== 0) throw new Error(`the Server payload for ${os}-${arch} was not built`);
    const keep = new Set(["payload.json", out.trim().split(/[\\/]/).pop()!]);
    for (const n of await readdir(dir)) if (!keep.has(n)) await rm(join(dir, n), { recursive: true, force: true });
    console.error(`[package] the Server inside ${os}-${arch}: ${out.trim()}`);
  }
}

/** Whether electron-builder's variables name a Mac signing identity. */
const hasMacIdentity = (env: Record<string, string | undefined>) => Boolean(env.CSC_NAME || env.CSC_LINK);

/**
 * How the Mac app is signed. Without an identity, ad hoc ("-") rather than not at all: Electron's
 * executable comes with a linker signature that does not cover the packaged bundle, so a skipped
 * signing leaves an invalid one, and macOS calls the downloaded app damaged. An ad-hoc signature has
 * no team, so the hardened runtime's library validation would refuse Electron's own framework: it is
 * off there, and there is nothing to notarize. Gatekeeper still does not trust such a build.
 *
 * A self-signed certificate has no team either, and electron-builder finds only identities the system
 * trusts: it goes the ad-hoc way up to the signing itself, which scripts/sign-mac.cjs does.
 */
export function macSigning(env: Record<string, string | undefined>): Pick<NonNullable<Configuration["mac"]>, "identity" | "hardenedRuntime" | "notarize" | "sign"> {
  if (hasMacIdentity(env)) return { hardenedRuntime: true };
  return { identity: "-", hardenedRuntime: false, notarize: false, ...(env.SELF_SIGN_SHA1 ? { sign: join(HERE, "scripts", "sign-mac.cjs") } : {}) };
}

export function config(version: string, iconDir: string): Configuration {
  const both = (target: string, archs: string[]) => ({ target, arch: archs as ("x64" | "arm64")[] });
  return {
    appId: BRAND.appId,
    productName: BRAND.name,
    copyright: `© ${new Date().getFullYear()} ai-space`,
    directories: { output: "release", buildResources: "build" },
    // uiohook-napi's own build folder left out: a local node-gyp build of this machine's CPU would be
    // loaded before the prebuild of the CPU being packaged (node-gyp-build looks there first).
    files: ["dist/**/*", "assets/**/*", "package.json", "!**/node_modules/uiohook-napi/build/**"],
    // The one native module (uiohook-napi) is N-API and ships a prebuild per system and CPU, which
    // any Electron loads: nothing is rebuilt (a rebuild would need each system's headers, X11's on Linux).
    npmRebuild: false,
    protocols: [{ name: BRAND.name, schemes: ["aispace"] }],
    extraMetadata: { name: BRAND.executable, productName: BRAND.name, version, main: "dist/main.cjs" },
    asar: true,
    // Electron keeps cookies as plain text unless told otherwise; the browser holds real sign-ins
    // (docs/browser.md#in-the-client). One way: a client without this cannot read what one with it wrote.
    electronFuses: { enableCookieEncryption: true },
    asarUnpack: ["**/node_modules/uiohook-napi/**", "dist/native/**"],
    // The Server payload of the system and CPU being packaged (electron-builder fills in ${os} and ${arch}).
    extraResources: [{ from: "build/space/${os}-${arch}", to: "space", filter: ["payload.json", "*.tar.gz"] }],
    artifactName: `${BRAND.executable}-desktop-\${version}-\${os}-\${arch}.\${ext}`,
    mac: {
      target: dirOnly ? [both("dir", [process.arch === "arm64" ? "arm64" : "x64"])] : [both("dmg", ["arm64", "x64"]), both("zip", ["arm64", "x64"])],
      icon: join(iconDir, "icon-mac.png"),
      category: "public.app-category.productivity",
      ...macSigning(process.env),
      entitlements: join(HERE, "entitlements.mac.plist"),
      entitlementsInherit: join(HERE, "entitlements.mac.plist"),
      extendInfo: {
        NSMicrophoneUsageDescription: `Your AI Space's pages, and holding a key to talk in any app, use the microphone while you speak. / 你对 AI Space 的页面说话、或按住按键说话时使用麦克风。`,
      },
    },
    win: {
      target: dirOnly ? [both("dir", ["x64"])] : [both("nsis", ["x64"])],
      icon: join(iconDir, "icon.ico"),
    },
    nsis: { oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true, shortcutName: BRAND.name },
    linux: {
      target: dirOnly ? [both("dir", ["x64"])] : [both("AppImage", ["x64", "arm64"]), both("tar.gz", ["x64", "arm64"])],
      icon: join(iconDir, "icon.png"),
      category: "Utility",
      executableName: BRAND.executable,
      synopsis: "The AI Space desktop client",
      mimeTypes: ["x-scheme-handler/aispace"],
      // Beside the executable: the window's icon (src/main/window.ts), and for the tarball, which
      // unlike the AppImage carries no menu entry, the script that installs one with that icon.
      extraFiles: [
        { from: join(iconDir, "icon.png"), to: `${BRAND.executable}.png` },
        { from: join(HERE, "scripts", "linux-install.sh"), to: "install.sh" },
      ],
    },
  };
}

/**
 * What runs electron-builder: Electron's own Node (scripts/builder.cjs) on every system, not Bun, whose
 * node:zlib and node:stream stall under it. Bun 1.3.0 did on Linux now and then (an inflate stream that
 * does not end): the v0.4.0 release's Linux arm64 package hung after the node_modules traversal for 29
 * minutes, and a release run of 2026-11-30 hung the Linux x64 one after the AppImage tools' download.
 * Bun 1.4.5 does on macOS every time, at the node_modules traversal (the check of 2026-12-15, and the same
 * on a Mac; Electron's Node takes 15 seconds there). Windows showed no stall and goes the same way, so one
 * path is tested. `AI_SPACE_BUILDER=bun|electron` chooses either.
 */
export function builderRuntime(env: Record<string, string | undefined> = {}): "bun" | "electron" {
  const asked = env.AI_SPACE_BUILDER?.trim();
  return asked === "bun" || asked === "electron" ? asked : "electron";
}

/** electron-builder under Electron as Node, with `c` written to a file it reads; returns what it made, one path a line. */
async function buildWithElectron(c: Configuration, os: BuilderOs): Promise<string> {
  const file = join(HERE, "build", "builder-config.json");
  await Bun.write(file, JSON.stringify(c));
  const electron = String(require(join(HERE, "node_modules", "electron", "index.js")));
  console.error(`[package] electron-builder runs on Electron's Node (${process.env.AI_SPACE_BUILDER?.trim() ? "AI_SPACE_BUILDER" : "Bun's streams stall under it"})`);
  // ELECTRON_NO_ASAR: Electron's Node reads an .asar as a folder; electron-builder writes them as files.
  const p = Bun.spawn([electron, join(HERE, "scripts", "builder.cjs"), file, os], { cwd: HERE, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ASAR: "1" }, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  let text = "";
  const decoder = new TextDecoder();
  const reader = p.stdout.getReader();
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    const s = decoder.decode(r.value, { stream: true });
    text += s;
    process.stderr.write(s);
  }
  if ((await p.exited) !== 0) throw new Error("electron-builder failed");
  // Only the paths: electron-builder's own log lines went to stderr above as well.
  return text.split("\n").filter((l) => l.startsWith("/") || /^[A-Za-z]:[\\/]/.test(l)).join("\n");
}

/** The same configuration with every target of every system built for `arch` only. */
export function forArch(c: Configuration, arch: "x64" | "arm64"): Configuration {
  const pin = <T>(t: T): T => (Array.isArray(t) ? (t.map((x: unknown) => (typeof x === "string" ? { target: x, arch: [arch] } : { ...(x as object), arch: [arch] })) as T) : t);
  return { ...c, mac: { ...c.mac, target: pin(c.mac?.target) }, win: { ...c.win, target: pin(c.win?.target) }, linux: { ...c.linux, target: pin(c.linux?.target) } };
}

if (import.meta.main) {
  const version = ((await Bun.file(join(ROOT, "package.json")).json()) as { version: string }).version;
  const iconDir = await icons();
  const platform = argv.includes("--mac") ? Platform.MAC : argv.includes("--win") ? Platform.WINDOWS : argv.includes("--linux") ? Platform.LINUX : Platform.current();
  const os = (platform === Platform.MAC ? "mac" : platform === Platform.WINDOWS ? "win" : "linux") as BuilderOs;
  await payloads(os, packagedArchs(os, { dirOnly, hostArch: process.arch, ...(onlyArch ? { onlyArch } : {}) }));
  // electron-builder signs nothing in a pull request's build, to protect certificates; ad hoc uses none.
  if (os === "mac" && !hasMacIdentity(process.env)) process.env.CSC_FOR_PULL_REQUEST = "true";
  const c = onlyArch ? forArch(config(version, iconDir), onlyArch) : config(version, iconDir);
  if (builderRuntime(process.env) === "electron") console.log((await buildWithElectron(c, os)) || join(HERE, "release"));
  else console.log((await build({ projectDir: HERE, targets: platform.createTarget(), config: c, publish: "never" })).join("\n") || join(HERE, "release"));
}
