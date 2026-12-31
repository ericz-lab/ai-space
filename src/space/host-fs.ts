import { chmodSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod, chown, mkdir, open, rename, rm, rmdir, stat, symlink } from "node:fs/promises";
import { basename, dirname, join, win32 } from "node:path";

/**
 * File operations whose guarantees differ by host, links in the workspace among them. Callers
 * state what they need; this file knows how each system gives it.
 */

const WINDOWS = process.platform === "win32";

/**
 * Moves the directory `from` to `to`, which must not exist, and never replaces a tree that
 * appears there meanwhile. POSIX `rename` replaces an empty directory atomically and refuses a
 * populated one, so an empty `to` is made first as the reservation: `mkdir` fails when something
 * is already there. Windows refuses to rename onto any existing directory, so the rename alone is
 * the guarantee and a reservation would only make it fail.
 */
export async function renameToAbsent(from: string, to: string, mode = 0o700): Promise<void> {
  if (WINDOWS) return rename(from, to);
  await mkdir(to, { mode });
  try {
    await rename(from, to);
  } catch (e) {
    await rmdir(to).catch(() => {}); // only ever the empty reservation
    throw e;
  }
}

/** How long a rename waits on Windows for another handle on what it moves or replaces to close. */
const REPLACE_WAIT_MS = 2000;

/** Whether Windows refused because something else has the file, or a file in the directory, open. */
function inUse(e: unknown): boolean {
  return ["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "");
}

/**
 * Renames the file `from` over the file `to`, replacing it. POSIX does this whatever else has the
 * files open. Windows refuses (EPERM, EACCES or EBUSY) while another handle is open on either one
 * without delete sharing: a reader of `to`, or a scanner looking at the just-written `from`. Such
 * a handle closes within milliseconds, so there the rename is tried again for a short time.
 */
export function replaceFileSync(
  from: string,
  to: string,
  o: { waitMs?: number; platform?: string; rename?: (from: string, to: string) => void } = {},
): void {
  const rename = o.rename ?? renameSync;
  if ((o.platform ?? process.platform) !== "win32") return rename(from, to);
  const until = Date.now() + (o.waitMs ?? REPLACE_WAIT_MS);
  for (let pause = 5; ; pause = Math.min(pause * 2, 100)) {
    try {
      return rename(from, to);
    } catch (e) {
      if (!inUse(e) || Date.now() >= until) throw e;
      Bun.sleepSync(pause);
    }
  }
}

/**
 * Moves a directory whose files may still be open for a moment. Windows refuses to rename a
 * directory while anything inside it is open: a program that has just been stopped, or a scanner
 * looking at files just written. There the rename is tried again as `replaceFileSync` does.
 */
export async function renameDirectory(
  from: string,
  to: string,
  o: { waitMs?: number; platform?: string; rename?: (from: string, to: string) => Promise<void> } = {},
): Promise<void> {
  const move = o.rename ?? rename;
  if ((o.platform ?? process.platform) !== "win32") return move(from, to);
  const until = Date.now() + (o.waitMs ?? REPLACE_WAIT_MS);
  for (let pause = 5; ; pause = Math.min(pause * 2, 100)) {
    try {
      return await move(from, to);
    } catch (e) {
      if (!inUse(e) || Date.now() >= until) throw e;
      await Bun.sleep(pause);
    }
  }
}

/**
 * Makes the entries of a directory durable after a rename in it. POSIX wants an `fsync` of the
 * directory itself. Windows cannot open a directory that way and has no such call; NTFS journals
 * the rename, which is the durability there is.
 */
export async function syncDirectory(path: string): Promise<void> {
  if (WINDOWS) return;
  const f = await open(path, "r");
  try {
    await f.sync();
  } finally {
    await f.close();
  }
}

/**
 * Whether a file's mode agrees with the executable flag recorded for it. Windows keeps no such
 * bit (what runs is decided by the file's name), so there every mode agrees and the file's size
 * and digest are what an installed tree is checked by.
 */
export function executableAgrees(mode: number, executable: boolean): boolean {
  return WINDOWS || !!(mode & 0o111) === executable;
}

/**
 * Makes the working directory the real one when the process was started in a link to it. A
 * release on Windows runs from `<prefix>\current`, a junction to `releases\<version>`: Bun's HTML
 * bundle resolves the page's own files to the real directory but addresses them relative to the
 * working directory, and with the two apart every script and stylesheet of the panel gets an
 * address that answers 404. POSIX keeps the directory it was given, as before.
 */
export function settleWorkingDirectory(platform: string = process.platform, cwd: { get(): string; set(dir: string): void } = { get: () => process.cwd(), set: (dir) => process.chdir(dir) }, real: (path: string) => string = realpathSync): void {
  if (platform !== "win32") return;
  try {
    const here = cwd.get();
    const there = real(here);
    if (there !== here) cwd.set(there);
  } catch {
    /* a directory that cannot be resolved is left as it is */
  }
}

/**
 * A path with a leading `~` made the home directory: `~` alone, `~/…`, and `~\…` as a Windows user
 * types it (on every system, so a path typed on one machine reads the same on another). `~name` is
 * not this user's home and stays as written, as does every path when `home` is empty.
 */
export function expandHome(path: string, home: string): string {
  if (!home || !path.startsWith("~")) return path;
  if (path === "~") return home;
  return path[1] === "/" || path[1] === "\\" ? home + path.slice(1) : path;
}

let atomicSeq = 0;
/** The temporary file a write goes through: hidden, beside the target so the rename stays on one filesystem, unique per write. */
const atomicTemp = (path: string) => join(dirname(path), `.${basename(path)}.${process.pid}.${++atomicSeq}.tmp`);

/**
 * Writes a file whole, so a reader sees the old content or the new and never half of it: the data
 * goes to a temporary file beside it, which `replaceFileSync` renames over the target (retried on
 * Windows while another handle is open). `mode` is the file's permission bits, exactly (0o600
 * for a file holding secrets); without it the file is made as any new file is, whatever mode the
 * one it replaces had. `gid` is its group; one the user is not in is an error, and the target stays.
 * No fsync: a crash may lose the write, never half-write the file.
 */
export async function writeFileAtomic(path: string, data: string | Uint8Array, o: { mode?: number; gid?: number } = {}): Promise<void> {
  const tmp = atomicTemp(path);
  try {
    await Bun.write(tmp, data, o.mode === undefined ? {} : { mode: o.mode });
    if (o.gid !== undefined) {
      const made = await stat(tmp);
      if (made.gid !== o.gid) await chown(tmp, made.uid, o.gid); // before chmod: it may take bits away
    }
    if (o.mode !== undefined) await chmod(tmp, o.mode); // the umask may have taken bits away
    replaceFileSync(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** `writeFileAtomic` for synchronous callers. */
export function writeFileAtomicSync(path: string, data: string | Uint8Array, o: { mode?: number } = {}): void {
  const tmp = atomicTemp(path);
  try {
    writeFileSync(tmp, data, o.mode === undefined ? {} : { mode: o.mode });
    if (o.mode !== undefined) chmodSync(tmp, o.mode);
    replaceFileSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

// ---------------------------------------------------------------- private directories

type HostRun = (argv: string[]) => Promise<{ code: number; out: string }>;
const runHost: HostRun = async (argv) => {
  const p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: `${out}${err}`.trim() };
};

/**
 * Makes the directory `path`, or closes one that is there, so that this user alone opens what is in it. POSIX does it
 * with the mode. Windows keeps no such bits: a file's access list decides, and a new file takes its directory's. In the
 * user's profile that list already names only the user, SYSTEM and the administrators; a workspace elsewhere (`D:\space`)
 * takes the drive's, which lets every account of the machine in. So the directory gets those three itself and inherits
 * nothing. They are named by SID, since the names are translated. A disk without access lists (FAT, exFAT) is refused.
 */
export async function privateDirectory(path: string, o: { platform?: string; run?: HostRun; system32?: string } = {}): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if ((o.platform ?? process.platform) !== "win32") return chmod(path, 0o700);
  const run = o.run ?? runHost, system32 = o.system32 ?? win32.join(process.env.SystemRoot?.trim() || "C:\\Windows", "System32");
  const who = await run([win32.join(system32, "whoami.exe"), "/user", "/fo", "csv", "/nh"]);
  const sid = /"(S-1-[\d-]+)"$/.exec(who.out)?.[1];
  if (who.code !== 0 || !sid) throw new Error(`${path} could not be closed to other users: whoami does not say who this is (${who.code}): ${who.out}`);
  const all = [...new Set([sid, "S-1-5-18", "S-1-5-32-544"])].flatMap((s) => ["/grant:r", `*${s}:(OI)(CI)F`]);
  const set = await run([win32.join(system32, "icacls.exe"), path, "/inheritance:r", ...all, "/q"]);
  if (set.code !== 0) throw new Error(`${path} could not be closed to other users: icacls answered ${set.code}: ${set.out}`);
}

// ---------------------------------------------------------------- links

/**
 * Links in the workspace, on a host that may not allow them. Linux and macOS make symbolic links
 * for anyone. Windows makes one only for an administrator or in Developer Mode, and answers EPERM
 * otherwise; it does let any user make a junction, which links a directory by its absolute path and
 * which `lstat`, `readlink` and `unlink` treat as a symbolic link. So a directory link is a
 * junction there, and a file link that is refused is left to the caller, who keeps a copy instead.
 * This is the one place that knows the difference.
 */

export type Linking = {
  /** Links `path` to the file `target`. False when the host refuses and the caller is to keep a copy. */
  file(target: string, path: string): Promise<boolean>;
  /** Whether file links may be copies on this host, so a copy made earlier is still kept current. */
  copies: boolean;
};

export const hostLinking: Linking = {
  async file(target, path) {
    try {
      await symlink(target, path);
      return true;
    } catch (e) {
      if (WINDOWS && (e as NodeJS.ErrnoException).code === "EPERM") return false;
      throw e;
    }
  },
  copies: WINDOWS,
};

/** Links `path` to the directory `target`, an absolute path. */
export async function linkDirectory(target: string, path: string): Promise<void> {
  await symlink(target, path, WINDOWS ? "junction" : undefined);
}
