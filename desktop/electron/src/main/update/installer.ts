/**
 * How each system's client is replaced (docs/electron-desktop.md#updates): what is known of the copy
 * that runs, a downloaded file made ready beside it, and the hand-over when the client quits. The Mac's
 * is mac.ts, the AppImage's appimage.ts, Windows' windows.ts.
 */
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, readdir, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type Copy, isPlainVersion, type Pending } from "../../core/update.ts";
import { newerVersion } from "../../../../../src/space/version-compare.ts";
import { UpdateError } from "./errors.ts";
import type { Records } from "./record.ts";

/** The new version, unpacked and checked, where it waits. */
export type Staged = { version: string; path: string };
/** `restart`: start it again with `args`, `hidden` when its window is not on show; without it the client only quits. */
export type HandOver = { pid: number; args: string[]; restart: boolean; hidden: boolean };

export interface Installer {
  /** The folder of its own beside the client: downloads, the new version, the one before. */
  readonly stage: string;
  /** The room an update takes, in sizes of its download. */
  readonly room: number;
  copy(): Promise<Copy>;
  /** The running client is signed with a certificate, so not every release may follow it. */
  signed(): Promise<boolean>;
  /** Makes a downloaded file ready, or throws. */
  prepare(file: string, version: string): Promise<Staged>;
  /** One made ready before the client was last quit, when it still stands. */
  found(version: string): Promise<Staged | null>;
  /** What `record.json` says of a hand-over to `staged`. */
  pending(from: string, staged: Staged): Pending;
  /** Starts what replaces the client once it is gone. Runs while the client quits, so nothing in it waits. */
  handOver(staged: Staged, records: Records, o: HandOver): void;
  /** Puts the version before back and starts it: the running one was started twice and never came up. */
  undo?(p: Pending, records: Records, o: HandOver): void;
}

/** A program's output and exit code; it never throws, and nothing of it is shown. */
export function run(file: string, args: string[], o: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    execFile(file, args, { timeout: o.timeoutMs ?? 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, ...(o.env ? { env: o.env } : {}) }, (e, stdout, stderr) => {
      const code = e ? (typeof e.code === "number" ? e.code : 1) : 0;
      done({ code, out: `${stdout}\n${stderr}` });
    });
  });
}

/**
 * Removes a folder of the update's, with whatever is in it. Not with Node's `rm` where an app may be in
 * it: Electron's takes the app's archive (`app.asar`) for a folder, fails on it, and leaves the app there.
 */
export async function discard(path: string): Promise<void> {
  if (process.platform === "win32") await rm(path, { recursive: true, force: true }).catch(() => {});
  else await run("/bin/rm", ["-rf", path]);
}

/** A program that outlives this client. */
export function leave(file: string, args: string[], env: NodeJS.ProcessEnv = process.env): void {
  const child = spawn(file, args, { detached: true, stdio: "ignore", windowsHide: true, env });
  child.on("error", () => {});
  child.unref();
}

export const mayWrite = (path: string): Promise<boolean> => access(path, constants.W_OK).then(() => true, () => false);

/** The folder beside `path` that is the update's, hidden and named after it. */
export const stageOf = (path: string): string => join(dirname(path), `.${basename(path)}.update`);

/** Room for `bytes` on the volume of `folder`, or an error that says so. */
export async function needRoom(folder: string, bytes: number): Promise<void> {
  const s = await statfs(folder).catch(() => null);
  if (s && s.bavail * s.bsize < bytes) throw new UpdateError("room", `${Math.round((s.bavail * s.bsize) / 1e6)} MB free, ${Math.round(bytes / 1e6)} MB needed`);
}

/** The versions waiting in a stage, newest first. */
export async function waiting(stage: string): Promise<string[]> {
  const names = await readdir(stage).catch(() => [] as string[]);
  return names.filter(isPlainVersion).sort((a, b) => (newerVersion(a, b) ? -1 : 1));
}

/** The line a probe prints (src/main/update/probe.ts). */
export const PROBED = "[update] came up";

/**
 * The new version proves that it starts here, before anyone is offered it: run once on files of its
 * own, with no window and nothing of the person's.
 */
export async function probe(program: string, version: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "ai-space-probe-"));
  try {
    const r = await run(program, ["--update-probe", `--user-data=${dir}`], { timeoutMs: 90_000, env });
    if (r.code !== 0 || !r.out.includes(`${PROBED} ${version}`)) throw new UpdateError("start", `it ended with ${r.code}`);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** What swap.sh is started with (native/posix/swap.sh). */
export function swapArgs(o: { script: string; pid: number; installed: string; next: string; previous: string; records: Pick<Records, "up" | "said">; patience: number; launch: "none" | "open" | "background" | "exec"; args: string[] }): string[] {
  return [o.script, String(o.pid), o.installed, o.next, o.previous, o.records.up, o.records.said, String(o.patience), o.launch, ...o.args];
}
/** Seconds a new version has to come up. */
export const PATIENCE = 120;
