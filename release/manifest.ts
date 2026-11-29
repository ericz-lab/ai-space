/**
 * `bun release/manifest.ts <dir> --version V --commit SHA [--run URL]`: what the release job
 * publishes next to the artifacts in <dir> (docs/release.md). A release carries AI Space Desktop
 * for each system and CPU, with the Server inside it, and no Server archive of its own; beside it
 * only the two compatibility stubs `install.sh` and `install.ps1` (release/stub-install.sh, .ps1),
 * where older clients and `curl … | bash` still look, which point to AI Space Desktop.
 *
 *   SHA256SUMS      one `<sha256>  <file>` line per artifact, for `sha256sum -c`
 *   manifest.json   version, commit, the run that built it, every artifact with size and sha256
 *   NOTES.md        the draft release's text: what each file is, whether the Mac build is signed
 *
 * Before hashing it copies every AI Space Desktop file to a name without the version
 * (`ai-space-desktop-macos-arm64.dmg`, ...: stableName), so
 * `releases/latest/download/<name>` and the ai-space.me download links keep working across releases.
 */
import { copyFile, readdir } from "node:fs/promises";
import { join } from "node:path";

/** What AI Space Desktop's files start with (release/electron.ts names them). */
export const DESKTOP_PREFIX = "ai-space-desktop";

export type Artifact = { name: string; size: number; sha256: string };
export type Manifest = { product: "ai-space"; version: string; commit: string; run?: string; created: string; artifacts: Artifact[] };

const OWN = new Set(["SHA256SUMS", "manifest.json", "NOTES.md"]);

export async function artifacts(dir: string): Promise<Artifact[]> {
  const names = (await readdir(dir)).filter((n) => !OWN.has(n) && !n.startsWith(".")).sort();
  const out: Artifact[] = [];
  for (const name of names) {
    const bytes = await Bun.file(join(dir, name)).bytes();
    out.push({ name, size: bytes.byteLength, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") });
  }
  return out;
}

const DESKTOP = /^ai-space-desktop-\d.*?-(macos|windows|linux)-(x64|arm64)(?:-unsigned)?(\.dmg|\.zip|\.exe|\.tar\.gz|\.AppImage)$/;
/** The name an AI Space Desktop file also gets, the same in every release; undefined for any other file. */
export function stableName(name: string): string | undefined {
  const m = DESKTOP.exec(name);
  return m ? `ai-space-desktop-${m[1]}-${m[2]}${m[3]}` : undefined;
}

/** Copies each AI Space Desktop file in <dir> to its stableName; returns the names written. */
export async function addStableNames(dir: string): Promise<string[]> {
  const written: string[] = [];
  for (const name of (await readdir(dir)).sort()) {
    const stable = stableName(name);
    if (!stable || stable === name) continue;
    if (written.includes(stable)) throw new Error(`${dir}: two files would be ${stable}`);
    await copyFile(join(dir, name), join(dir, stable));
    written.push(stable);
  }
  return written;
}

export function sums(list: Artifact[]): string {
  return list.map((a) => `${a.sha256}  ${a.name}\n`).join("");
}

/** What an AI Space Desktop file is, by its system and kind; undefined for any other file. */
function desktopWhat(name: string): string | undefined {
  if (!name.startsWith(`${DESKTOP_PREFIX}-`) || !/^\d/.test(name.slice(DESKTOP_PREFIX.length + 1))) return undefined;
  const app = "AI Space Desktop";
  const unsigned = /-unsigned\./.test(name);
  if (/-macos-[a-z0-9]+(-unsigned)?\.dmg$/.test(name)) return unsigned ? `${app} for Mac, **not signed**: for testing only, macOS blocks it for everyone else` : `${app} for Mac: signed and notarized; open it and drag the app to Applications`;
  if (/-macos-[a-z0-9]+(-unsigned)?\.zip$/.test(name)) return `The same Mac app zipped${unsigned ? ", **not signed**" : ", signed and notarized"} (for updates and for unpacking by hand)`;
  if (/-windows-.*\.exe$/.test(name)) return `${app} for Windows 10 and 11: the installer, for the user without administrator rights${unsigned ? ", **not signed** (SmartScreen asks once)" : ", signed"}`;
  if (/-linux-.*\.AppImage$/.test(name)) return `${app} for Linux: one file; make it executable and run it`;
  if (/-linux-.*\.tar\.gz$/.test(name)) return `${app} for Linux, unpacked: unpack, then run \`ai-space\` in it`;
  return undefined;
}

/** The compatibility stubs a release publishes beside the client (release/stub-install.sh, .ps1). */
export const STUBS = ["install.sh", "install.ps1"];

/**
 * The files in a release that are neither AI Space Desktop's (or their stable copies) nor the two
 * stubs: a Server archive of its own above all, which a release no longer publishes.
 */
export function unexpected(list: Artifact[]): string[] {
  return list.map((a) => a.name).filter((n) => !STUBS.includes(n) && !desktopWhat(n) && !list.some((b) => b.name !== n && stableName(b.name) === n));
}

export function notes(m: Manifest): string {
  const lines = [`AI Space ${m.version}, built from ${m.commit.slice(0, 12)}${m.run ? ` ([run](${m.run}))` : ""}.`, "", "| File | What it is |", "| --- | --- |"];
  for (const a of m.artifacts) {
    let what = "";
    const same = m.artifacts.find((b) => b.name !== a.name && stableName(b.name) === a.name);
    const desktop = desktopWhat(a.name);
    if (same) what = `The same file as \`${same.name}\`, under a name that stays the same in every release (\`releases/latest/download/${a.name}\`, the ai-space.me download page)`;
    else if (desktop) what = desktop;
    else if (a.name === "install.sh") what = "A compatibility stub where `curl -fsSL https://ai-space.me/install.sh \\| bash`, older AI Space Desktop clients and `space upgrade` of older Servers still look: it installs nothing and points to AI Space Desktop, which carries the Server (docs/release.md)";
    else if (a.name === "install.ps1") what = "The same compatibility stub for Windows (`irm https://ai-space.me/install.ps1 \\| iex`): it installs nothing and points to AI Space Desktop";
    // A `|` in a cell, even in code, ends it in GitHub's tables unless escaped: the stubs' texts escape theirs.
    lines.push(`| \`${a.name}\` | ${what} |`);
  }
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
    console.error("usage: bun release/manifest.ts <dir> --version V --commit SHA [--run URL]");
    process.exit(2);
  }
  await addStableNames(dir);
  const list = await artifacts(dir);
  if (!list.length) throw new Error(`${dir}: no artifacts`);
  const stray = unexpected(list);
  if (stray.length) throw new Error(`${dir}: a release publishes AI Space Desktop and the install stubs only, not ${stray.join(", ")}`);
  const run = flag("run");
  const m: Manifest = { product: "ai-space", version, commit, ...(run ? { run } : {}), created: new Date().toISOString(), artifacts: list };
  await Bun.write(join(dir, "SHA256SUMS"), sums(list));
  await Bun.write(join(dir, "manifest.json"), `${JSON.stringify(m, null, 2)}\n`);
  await Bun.write(join(dir, "NOTES.md"), notes(m));
  console.log(`${list.length} artifacts, SHA256SUMS, manifest.json and NOTES.md in ${dir}`);
}
