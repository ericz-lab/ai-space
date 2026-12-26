/**
 * The rules of the client's own update (docs/electron-desktop.md#updates), without Electron: what a
 * release's manifest says, which of its files this client takes, whether this copy of the client may
 * replace itself, and what to do about a release. The work is done by src/main/update/.
 */
import { isFields } from "../../../../src/space/decode.ts";
import { RELEASE_MIRROR, RELEASE_REPO, releaseOs } from "../../../../src/space/release-names.ts";
import { newerVersion } from "../../../../src/space/version-compare.ts";

export type UpdateFile = { name: string; size: number; sha256: string; stable: string };
export type UpdateRelease = { version: string; files: UpdateFile[] };

const PLAIN = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
/** A release's version: x.y.z alone. A `-dev.<sha>` build has another and is never offered, nor offers. */
export const isPlainVersion = (v: unknown): v is string => typeof v === "string" && PLAIN.test(v);
/** The most a client's file may weigh: a manifest that says more is not believed. */
const MAX_BYTES = 2 ** 31;

/** `manifest.json` of a release (release/manifest.ts), reading only what an update needs; null for anything else. */
export function readRelease(body: unknown): UpdateRelease | null {
  const m = body as { product?: unknown; version?: unknown; artifacts?: unknown } | null;
  if (!m || typeof m !== "object" || m.product !== "ai-space" || !isPlainVersion(m.version) || !Array.isArray(m.artifacts)) return null;
  const files: UpdateFile[] = [];
  for (const raw of m.artifacts) {
    const a = raw as Partial<Record<keyof UpdateFile, unknown>> | null;
    if (!a || typeof a !== "object") continue;
    const { name, size, sha256, stable } = a;
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(name) || typeof stable !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(stable)) continue;
    if (typeof size !== "number" || !Number.isInteger(size) || size <= 0 || size > MAX_BYTES) continue;
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) continue;
    files.push({ name, size, sha256: sha256.toLowerCase(), stable });
  }
  return { version: m.version, files };
}

/** The two places a release is read from, the mirror first. `latest` holds the manifest, `files` a version's files. */
export type Source = { latest: string; files: (version: string) => string };
export const SOURCES: Source[] = [
  { latest: `${RELEASE_MIRROR}/latest/manifest.json`, files: (v) => `${RELEASE_MIRROR}/v${v}` },
  { latest: `https://github.com/${RELEASE_REPO}/releases/latest/download/manifest.json`, files: (v) => `https://github.com/${RELEASE_REPO}/releases/download/v${v}` },
];

/**
 * `--update-from=<url>`: another place laid out as the mirror is, for a test. Plain http only from
 * this computer.
 */
export function sourceAt(base: string): Source | null {
  if (!mayFetch(base)) return null;
  const at = base.replace(/\/+$/, "");
  return { latest: `${at}/latest/manifest.json`, files: (v) => `${at}/v${v}` };
}

/** https, or http from this computer itself. Asked of every address, the ones a redirect leads to included. */
export function mayFetch(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname));
  } catch {
    return false;
  }
}

/** What the client replaces itself with, and what a person downloads, by their `stable` names. */
export function filesFor(platform: string, arch: string, appImage: boolean): { own: string | null; download: string } {
  const at = `ai-space-desktop-${releaseOs(platform)}-${platform === "win32" ? "x64" : arch}`;
  if (platform === "darwin") return { own: `${at}.zip`, download: `${at}.dmg` };
  if (platform === "win32") return { own: `${at}.exe`, download: `${at}.exe` };
  return appImage ? { own: `${at}.AppImage`, download: `${at}.AppImage` } : { own: null, download: `${at}.tar.gz` };
}

/** Why this client never looks for an update by itself. */
export type OffReason = "source" | "build";
/** Why a newer release is only pointed at: the person installs it. */
export type ManualReason = "image" | "moved" | "tarball" | "copy" | "folder" | "unsigned" | "team";

/** What is known of the copy that runs. */
export type Copy = {
  packaged: boolean;
  version: string;
  platform: string;
  /** What would be replaced: the `.app`, the AppImage, the folder of the installed program. */
  path: string;
  /** Linux: it runs from an AppImage. */
  appImage: boolean;
  /** Windows: the installer put it there (its uninstaller is beside it). */
  installed: boolean;
  /** The folder it stands in can be written to, and so can it. */
  writable: boolean;
};

/** Whether a copy may replace itself. Null: yes. */
export function placeOf(c: Copy): { off: OffReason } | { manual: ManualReason } | null {
  if (!c.packaged) return { off: "source" };
  if (!isPlainVersion(c.version)) return { off: "build" };
  if (c.platform === "darwin") {
    // Opened where it was downloaded, macOS runs it from a random read-only folder of its own.
    if (/\/AppTranslocation\//.test(c.path)) return { manual: "moved" };
    if (c.path.startsWith("/Volumes/") && !c.writable) return { manual: "image" };
  }
  if (c.platform === "linux" && !c.appImage) return { manual: "tarball" };
  if (c.platform === "win32" && !c.installed) return { manual: "copy" };
  return c.writable ? null : { manual: "folder" };
}

export type Verdict = { kind: "current" } | { kind: "take"; file: UpdateFile } | { kind: "manual"; why: ManualReason };

/**
 * What to do about a release. `team`: the running client is signed by one, so an unsigned release
 * can never be of the same team and is not even downloaded; the bundle itself is checked after a
 * download all the same.
 */
export function verdict(r: UpdateRelease, c: { version: string; place: ReturnType<typeof placeOf>; own: string | null; team: boolean }): Verdict {
  if (!newerVersion(r.version, c.version)) return { kind: "current" };
  if (c.place && "manual" in c.place) return { kind: "manual", why: c.place.manual };
  const file = r.files.find((f) => f.stable === c.own);
  if (!file) return { kind: "current" }; // a release without this system's file has nothing for it
  if (c.team && /-unsigned\./.test(file.name)) return { kind: "manual", why: "unsigned" };
  return { kind: "take", file };
}

/** What `codesign -dv` prints of a bundle: its team, or null when it is signed ad hoc or not at all. */
export function readTeam(out: string): string | null {
  const team = /^TeamIdentifier=(.*)$/m.exec(out)?.[1]?.trim() ?? "";
  return /^[A-Z0-9]{10}$/.test(team) ? team : null;
}

/**
 * What `codesign -d -r-` prints: the bundle's own requirement, by which macOS knows the next version
 * for the same app and keeps the person's privacy grants. A successor has to meet it.
 */
export const readRequirement = (out: string): string | null => /^(?:# )?designated => (.+)$/m.exec(out)?.[1]?.trim() ?? null;

/** What `Get-AuthenticodeSignature` says of the running program and of an installer, each as `Status|Subject`: a signed client takes only its own publisher's. */
export function samePublisher(out: string): boolean {
  const [own, next] = out.trim().split(/\r?\n/).map((l) => l.split("|"));
  if (own?.[0] !== "Valid") return true;
  return next?.[0] === "Valid" && !!own[1] && next[1] === own[1];
}

/** The page a restart comes back to: the Space, and its shell's place or the address of the tab in front. */
export type Back = { space: string; hash?: string; url?: string };

/**
 * What is kept on disk between the client that hands over and the one that comes up
 * (src/main/update/record.ts). `starts`: how often the new one was started without coming up.
 */
export type Pending = { from: string; to: string; installed: string; previous: string; starts: number; back?: Back };
/** A version that was tried and did not work out: not tried again by itself. */
export type Failed = { version: string; why: FailReason };
export type FailReason = "start" | "swap" | "installer";
export type UpdateRecord = { pending?: Pending; failed?: Failed };

const text = (v: unknown, max = 4096): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

export function readRecord(raw: string | undefined): UpdateRecord {
  let o: unknown;
  try {
    o = JSON.parse(raw ?? "{}");
  } catch {
    return {};
  }
  if (!isFields(o)) return {};
  const p = isFields(o.pending) ? o.pending : null;
  const f = isFields(o.failed) ? o.failed : null;
  const b = p && isFields(p.back) ? p.back : null;
  const back = b && text(b.space) ? { space: b.space, ...(text(b.hash) ? { hash: b.hash } : {}), ...(text(b.url) ? { url: b.url } : {}) } : undefined;
  return {
    ...(p && isPlainVersion(p.from) && isPlainVersion(p.to) && text(p.installed) && typeof p.previous === "string" ? { pending: { from: p.from, to: p.to, installed: p.installed, previous: p.previous, starts: typeof p.starts === "number" ? p.starts : 0, ...(back ? { back } : {}) } } : {}),
    ...(f && isPlainVersion(f.version) && (f.why === "start" || f.why === "swap" || f.why === "installer") ? { failed: { version: f.version, why: f.why } } : {}),
  };
}

/** How many starts of a new version that never came up are waited for before the one before is put back. */
export const STARTS = 2;

/**
 * A client starts and finds a hand-over: it is the new one (`up` once it came up, or `undo` when it
 * was started `STARTS` times and never did), or still the old one, so the new one failed. `said` is
 * what native/posix/swap.sh left.
 */
export function onStart(r: UpdateRecord, running: string, said: string): { next: UpdateRecord; undo?: Pending; back?: Back } {
  const p = r.pending;
  if (!p) return { next: r };
  if (p.to !== running) {
    const back = p.back ? { back: p.back } : {};
    // The hand-over never ran (the computer went down first): nothing was tried, so nothing failed.
    if (p.previous && !said) return { next: {}, ...back };
    const why: FailReason = said === "rolled-back" ? "start" : p.previous ? "swap" : "installer";
    return { next: { failed: { version: p.to, why } }, ...back };
  }
  if (p.previous && p.starts >= STARTS) return { next: { failed: { version: p.to, why: "start" } }, undo: p };
  return { next: { pending: { ...p, starts: p.starts + 1 } }, ...(p.back ? { back: p.back } : {}) };
}
