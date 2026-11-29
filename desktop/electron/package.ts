/**
 * `bun desktop/electron/package.ts [--dir] [--mac|--win|--linux]`: package the built client
 * (dist/, from build.ts) with electron-builder into desktop/electron/release/.
 *
 *   macOS    dmg + zip, arm64 and x64
 *   Windows  NSIS installer, x64 and arm64
 *   Linux    AppImage + tar.gz, x64 and arm64
 *
 * `--dir` makes only the unpacked app for this machine (no installer), which is what can be
 * checked on one Mac. Without a platform flag it packages for the system it runs on. The name,
 * id and executable come from src/brand.ts; the version is the repository's (root package.json).
 * Signing: unsigned unless electron-builder's own variables name an identity (CSC_NAME /
 * CSC_LINK on macOS, CSC_LINK on Windows); notarization is not set up. Release CI is a later step.
 *
 * The `aispace://` scheme is registered with the system by the package (macOS Info.plist, the NSIS
 * installer, the Linux .desktop file). macOS gets the microphone's usage text (a Space's voice
 * input, and holding a key to talk in any app) and the entitlement a signed, hardened build needs
 * to open it. The native key hook of voice (uiohook-napi, src/main/voice-keys.ts) ships its
 * prebuilt .node files; they are unpacked from the asar (a native module cannot load from inside it).
 */
import { join, resolve } from "node:path";
import { build, Platform, type Configuration } from "electron-builder";
import { BRAND } from "./src/brand.ts";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "..", "..");
const argv = process.argv.slice(2);
const dirOnly = argv.includes("--dir");

async function icons(): Promise<string> {
  const out = join(HERE, "build", "icons");
  const electron = join(HERE, "node_modules", ".bin", process.platform === "win32" ? "electron.cmd" : "electron");
  const p = Bun.spawn([electron, join(HERE, "scripts", "render-icon.cjs"), join(ROOT, "docs", "logo.svg"), out], { stdout: "inherit", stderr: "inherit" });
  if ((await p.exited) !== 0) throw new Error("icon rendering failed");
  return out;
}

export function config(version: string, iconDir: string): Configuration {
  const both = (target: string, archs: string[]) => ({ target, arch: archs as ("x64" | "arm64")[] });
  return {
    appId: BRAND.appId,
    productName: BRAND.name,
    copyright: `© ${new Date().getFullYear()} ai-space`,
    directories: { output: "release", buildResources: "build" },
    files: ["dist/**/*", "assets/**/*", "package.json"],
    protocols: [{ name: BRAND.name, schemes: ["aispace"] }],
    extraMetadata: { name: BRAND.executable, productName: BRAND.name, version, main: "dist/main.cjs" },
    asar: true,
    asarUnpack: ["**/node_modules/uiohook-napi/**"],
    artifactName: `${BRAND.executable}-desktop-\${version}-\${os}-\${arch}.\${ext}`,
    mac: {
      target: dirOnly ? [both("dir", [process.arch === "arm64" ? "arm64" : "x64"])] : [both("dmg", ["arm64", "x64"]), both("zip", ["arm64", "x64"])],
      icon: join(iconDir, "icon-mac.png"),
      category: "public.app-category.productivity",
      // Unsigned unless an identity is configured (see the file's comment).
      identity: process.env.CSC_NAME || process.env.CSC_LINK ? undefined : null,
      hardenedRuntime: true,
      entitlements: join(HERE, "entitlements.mac.plist"),
      entitlementsInherit: join(HERE, "entitlements.mac.plist"),
      extendInfo: {
        NSMicrophoneUsageDescription: `Your AI Space's pages, and holding a key to talk in any app, use the microphone while you speak. / 你对 AI Space 的页面说话、或按住按键说话时使用麦克风。`,
      },
    },
    win: {
      target: dirOnly ? [both("dir", ["x64"])] : [both("nsis", ["x64", "arm64"])],
      icon: join(iconDir, "icon.png"),
    },
    nsis: { oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true, shortcutName: BRAND.name },
    linux: {
      target: dirOnly ? [both("dir", ["x64"])] : [both("AppImage", ["x64", "arm64"]), both("tar.gz", ["x64", "arm64"])],
      icon: join(iconDir, "icon.png"),
      category: "Utility",
      executableName: BRAND.executable,
      synopsis: "The AI Space desktop client",
      mimeTypes: ["x-scheme-handler/aispace"],
    },
  };
}

if (import.meta.main) {
  const version = ((await Bun.file(join(ROOT, "package.json")).json()) as { version: string }).version;
  const iconDir = await icons();
  const platform = argv.includes("--mac") ? Platform.MAC : argv.includes("--win") ? Platform.WINDOWS : argv.includes("--linux") ? Platform.LINUX : Platform.current();
  const out = await build({ projectDir: HERE, targets: platform.createTarget(), config: config(version, iconDir), publish: "never" });
  console.log(out.join("\n") || join(HERE, "release"));
}
