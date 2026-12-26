/**
 * `bun release/manifest.ts <dir> --version V --commit SHA [--run URL] [--notarized]`: what the release job
 * publishes next to the artifacts in <dir> (docs/release.md). A release carries AI Space Desktop
 * for each system and CPU, with the Server inside it; the Server archives on their own
 * (`ai-space-<version>-<os>-<arch>.tar.gz`, the same bytes as the client's payload of that target);
 * and the one-command installers `install.sh` and `install.ps1` (release/get.sh, get.ps1).
 *
 *   SHA256SUMS      one `<sha256>  <file>` line per artifact, for `sha256sum -c`
 *   manifest.json   version, commit, the run that built it, every artifact with size and sha256,
 *                   and for a Desktop file or Server archive its `stable` name
 *   NOTES.md        the draft release's text: what each file is, whether the Mac build is signed
 *
 * Every file is published once, under its versioned name. The names without the version
 * (`ai-space-desktop-macos-arm64.dmg`, `ai-space-server-linux-x64.tar.gz`, ...: stableName) exist
 * only on the R2 mirror's `releases/latest/`, made there by release/mirror.ts; on GitHub a consumer
 * finds the real name in `releases/latest/download/manifest.json` or `SHA256SUMS`.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { SERVER_ARCHIVE } from "../src/space/release-names.ts";

/** What AI Space Desktop's files start with (release/electron.ts names them). */
export const DESKTOP_PREFIX = "ai-space-desktop";

export type Artifact = { name: string; size: number; sha256: string; stable?: string };
export type Manifest = { product: "ai-space"; version: string; commit: string; run?: string; created: string; artifacts: Artifact[] };

const OWN = new Set(["SHA256SUMS", "manifest.json", "NOTES.md"]);

export async function artifacts(dir: string): Promise<Artifact[]> {
  const names = (await readdir(dir)).filter((n) => !OWN.has(n) && !n.startsWith(".")).sort();
  const out: Artifact[] = [];
  for (const name of names) {
    const bytes = await Bun.file(join(dir, name)).bytes();
    const stable = stableName(name);
    out.push({ name, size: bytes.byteLength, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), ...(stable ? { stable } : {}) });
  }
  return out;
}

/**
 * An AI Space Desktop file a release publishes (release/electron.ts ELECTRON_KINDS, ELECTRON_ARCHS):
 * the Mac .dmg and .zip (arm64, x64), the Windows .exe (x64 only), the Linux .AppImage and .tar.gz (x64, arm64).
 * The .zip is what an installed Mac client updates itself from, by its .blockmap only what is new
 * (docs/electron-desktop.md#updates).
 * The group is what the name is after the version.
 */
const DESKTOP = /^ai-space-desktop-\d.*?-(macos-(?:x64|arm64)(?:-unsigned)?\.(?:dmg|zip(?:\.blockmap)?)|windows-x64(?:-unsigned)?\.exe|linux-(?:x64|arm64)\.(?:AppImage|tar\.gz))$/;
/**
 * The name an AI Space Desktop file or a Server archive has on the mirror's `releases/latest/`, the
 * same in every release (without the version and `-unsigned`); undefined for any other file.
 */
export function stableName(name: string): string | undefined {
  const m = DESKTOP.exec(name);
  if (m) return `ai-space-desktop-${m[1]!.replace("-unsigned", "")}`;
  const s = SERVER_ARCHIVE.exec(name);
  return s ? `ai-space-server-${s[2]}-${s[3]}.tar.gz` : undefined;
}

export function sums(list: Artifact[]): string {
  return list.map((a) => `${a.sha256}  ${a.name}\n`).join("");
}

/** What an AI Space Desktop file is, by its system and kind; undefined for any other file. */
function desktopWhat(name: string, notarized = false): string | undefined {
  if (!DESKTOP.test(name)) return undefined;
  const app = "AI Space Desktop";
  const unsigned = /-unsigned\./.test(name);
  if (/-macos-[a-z0-9]+(-unsigned)?\.dmg$/.test(name)) return notarized && !unsigned ? `${app} for Mac: signed and notarized; open it and drag the app to Applications` : `${app} for Mac, **not signed** with a Developer ID: macOS blocks its first launch (System Settings › Privacy & Security › Open Anyway)`;
  if (/-macos-[a-z0-9]+(-unsigned)?\.zip$/.test(name)) return `${app} for Mac as an archive, which an installed app updates itself from; to install it, take the .dmg`;
  if (/-macos-[a-z0-9]+(-unsigned)?\.zip\.blockmap$/.test(name)) return `The blocks of that archive, by which an installed app fetches only what is new; of no use by itself`;
  if (/-windows-.*\.exe$/.test(name)) return `${app} for Windows 10 and 11: the installer, for the user without administrator rights${unsigned ? ", **not signed** (SmartScreen asks once)" : ", signed"}`;
  if (/-linux-.*\.AppImage$/.test(name)) return `${app} for Linux: one file; make it executable and run it`;
  if (/-linux-.*\.tar\.gz$/.test(name)) return `${app} for Linux, unpacked: unpack, then run \`ai-space\` in it`;
  return undefined;
}

/** What a Server archive is, by its system; undefined for any other file. */
function serverWhat(name: string): string | undefined {
  const m = SERVER_ARCHIVE.exec(name);
  if (!m) return undefined;
  const one = "the one-command installer fetches it; `space upgrade` installs a newer one";
  if (m[2] === "windows") return `AI Space Server for Windows 10 and 11 (x64, also on Arm), for a computer without the desktop app: ${one}. By hand: unpack with Windows' tar.exe, then \`powershell -ExecutionPolicy Bypass -File <dir>\\install.ps1\` (a Task Scheduler task)`;
  if (m[2] === "macos") return `AI Space Server for a Mac (${m[3] === "arm64" ? "Apple silicon" : "Intel"}), for a Mac without the desktop app: ${one}. By hand: unpack, then \`bash <dir>/install.sh\` (a LaunchAgent). The same archive is inside AI Space Desktop for this Mac`;
  return `AI Space Server for Linux (${m[3]}), for a server or a headless machine: ${one}. By hand: unpack, then \`bash <dir>/install.sh\` (a systemd user unit). The same archive is inside AI Space Desktop for Linux`;
}

/** The one-command installers a release publishes (release/get.sh as install.sh, release/get.ps1 as install.ps1). */
export const INSTALLERS = ["install.sh", "install.ps1"];

/**
 * The files in a release that are neither AI Space Desktop's, nor a Server archive, nor the two
 * installers: anything else (a Windows arm64 client, a copy under a stable name) is a
 * mistake of the release job.
 */
export function unexpected(list: Artifact[]): string[] {
  return list.map((a) => a.name).filter((n) => !INSTALLERS.includes(n) && !desktopWhat(n) && !(SERVER_ARCHIVE.test(n) && !n.endsWith("-windows-arm64.tar.gz")));
}

/**
 * What every release carries, by stable name (plus the installers): 11 AI Space Desktop files, 5
 * Server archives, install.sh and install.ps1. There is no Windows arm64 client or Server archive.
 */
export const RELEASE_FILES = [
  ...["macos-arm64.dmg", "macos-arm64.zip", "macos-arm64.zip.blockmap", "macos-x64.dmg", "macos-x64.zip", "macos-x64.zip.blockmap", "windows-x64.exe", "linux-x64.AppImage", "linux-x64.tar.gz", "linux-arm64.AppImage", "linux-arm64.tar.gz"].map((t) => `ai-space-desktop-${t}`),
  ...["linux-x64", "linux-arm64", "macos-arm64", "macos-x64", "windows-x64"].map((t) => `ai-space-server-${t}.tar.gz`),
  ...INSTALLERS,
];

/** The RELEASE_FILES a list lacks (by stable name, or by name for the installers). */
export function missing(list: Artifact[]): string[] {
  const have = new Set(list.map((a) => stableName(a.name) ?? a.name));
  return RELEASE_FILES.filter((n) => !have.has(n));
}

/** `notarized`: the Mac files are, with a Developer ID; their names do not tell that from a self-signed certificate. */
export function notes(m: Manifest, notarized = false): string {
  const lines = [`AI Space ${m.version}, built from ${m.commit.slice(0, 12)}${m.run ? ` ([run](${m.run}))` : ""}.`, "", "| File | What it is |", "| --- | --- |"];
  for (const a of m.artifacts) {
    let what = "";
    const desktop = desktopWhat(a.name, notarized);
    const server = serverWhat(a.name);
    if (desktop) what = desktop;
    else if (server) what = server;
    else if (a.name === "install.sh") what = "The one-command Server install for Linux and macOS: `curl -fsSL https://ai-space.me/install.sh \\| bash` sends curl here; it installs this release's Server archive for the machine it runs on, as a per-user service (docs/release.md#one-command-install)";
    else if (a.name === "install.ps1") what = "The one-command Server install for Windows: `irm https://ai-space.me/install.ps1 \\| iex` fetches this; it installs this release's Windows Server archive, without WSL (docs/release.md#one-command-install)";
    // A `|` in a cell, even in code, ends it in GitHub's tables unless escaped: the installers' texts escape theirs.
    lines.push(`| \`${a.name}\` | ${what} |`);
  }
  lines.push("", "The ai-space.me download links are the mirror's names without the version, `https://bucket.ai-space.me/releases/latest/<name>` (`ai-space-desktop-<os>-<arch>.<ext>`, `ai-space-server-<os>-<arch>.tar.gz`: `stable` in manifest.json); here each file has its versioned name only.");
  lines.push("", "Verify a download with `sha256sum -c SHA256SUMS --ignore-missing` (on a Mac: `shasum -a 256 -c`).");
  return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
  const [dir] = process.argv.slice(2);
  const flag = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const version = flag("version");
  const commit = flag("commit");
  if (!dir || !version || !commit) {
    console.error("usage: bun release/manifest.ts <dir> --version V --commit SHA [--run URL] [--notarized]");
    process.exit(2);
  }
  const list = await artifacts(dir);
  if (!list.length) throw new Error(`${dir}: no artifacts`);
  const stray = unexpected(list);
  if (stray.length) throw new Error(`${dir}: a release publishes AI Space Desktop (Mac .dmg and .zip with its .blockmap, Windows x64 .exe, Linux .AppImage and .tar.gz), the Server archives and the two installers only, each once under its versioned name, not ${stray.join(", ")}`);
  const stables = list.flatMap((a) => (a.stable ? [a.stable] : []));
  const twice = stables.filter((n, i) => stables.indexOf(n) !== i);
  if (twice.length) throw new Error(`${dir}: two files would be ${twice.join(", ")} on the mirror`);
  const absent = missing(list);
  if (absent.length) throw new Error(`${dir}: the release lacks ${absent.join(", ")}`);
  const run = flag("run");
  const m: Manifest = { product: "ai-space", version, commit, ...(run ? { run } : {}), created: new Date().toISOString(), artifacts: list };
  await Bun.write(join(dir, "SHA256SUMS"), sums(list));
  await Bun.write(join(dir, "manifest.json"), `${JSON.stringify(m, null, 2)}\n`);
  await Bun.write(join(dir, "NOTES.md"), notes(m, process.argv.includes("--notarized")));
  console.log(`${list.length} artifacts, SHA256SUMS, manifest.json and NOTES.md in ${dir}`);
}
