import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

/**
 * What tests need from the host and Windows gives differently. Tests only: nothing a running
 * Space imports.
 */

export const WINDOWS = process.platform === "win32";

const BUSY = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"]);

/** A directory still in use after the retries: left behind, or under AI_SPACE_TEST_STRICT_TEMP an error. */
function stillInUse(path: string, e: unknown): void {
  if (process.env.AI_SPACE_TEST_STRICT_TEMP !== "1") return;
  throw new Error(`removeTemp: ${path} is still in use (${(e as NodeJS.ErrnoException).code}): close what the test opened there (a database, a server, a child process) before removing it; docs/testing.md#closing-before-removing`);
}

/**
 * Removes a test's scratch directory. POSIX unlinks a file that is still open; Windows refuses
 * (`EBUSY`) until the last handle is gone: a database, a server's file or a child process working
 * there that the test did not close first (docs/testing.md#closing-before-removing). So on Windows
 * this collects, retries for a moment, and then leaves the directory in the system's temporary
 * folder rather than fail a test whose subject passed; with `AI_SPACE_TEST_STRICT_TEMP=1` (the
 * Windows CI job) it fails instead, so a teardown that stops closing is found where it shows.
 * Elsewhere it is `rm -rf`, and every error is the caller's.
 */
export async function removeTemp(path: string): Promise<void> {
  if (!WINDOWS) return rm(path, { recursive: true, force: true });
  for (let attempt = 0; ; attempt++) {
    try {
      return await rm(path, { recursive: true, force: true });
    } catch (e) {
      if (!BUSY.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
      if (attempt >= 20) return stillInUse(path, e);
      Bun.gc(true);
      await Bun.sleep(25);
    }
  }
}

/**
 * Waits until `ok` holds, looking every few milliseconds; false when it still does not after `ms`. The
 * limit is time, not a number of looks, and long: a CI runner now and then stalls for seconds, and a
 * wait that is met costs nothing more for it (docs/testing.md#the-runner).
 */
export async function eventually(ok: () => boolean | Promise<boolean>, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() >= end) return false;
    await Bun.sleep(2);
  }
  return true;
}

/**
 * `Bun.spawnSync` for test helpers that shell out (git). On Windows, Bun 1.3's spawnSync now and then
 * throws `ENOTCONN: socket is not connected, open` before the program starts: it could not open its
 * own pipes. That says nothing about the program or the code under test, so the call is tried again a
 * few times; a program that ran and exited non-zero is returned as it is, on every system. Its output is piped.
 */
export function spawnSyncSteady(cmd: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return Bun.spawnSync(cmd, { ...opts, stdout: "pipe", stderr: "pipe" });
    } catch (e) {
      if (!WINDOWS || (e as NodeJS.ErrnoException).code !== "ENOTCONN" || attempt >= 4) throw e;
      Bun.sleepSync(20 * (attempt + 1));
    }
  }
}

/** `removeTemp` for a synchronous teardown: one collection, one retry, then the same leniency on Windows. */
export function removeTempSync(path: string): void {
  if (!WINDOWS) return rmSync(path, { recursive: true, force: true });
  for (let attempt = 0; ; attempt++) {
    try {
      return rmSync(path, { recursive: true, force: true });
    } catch (e) {
      if (!BUSY.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
      if (attempt >= 1) return stillInUse(path, e);
      Bun.gc(true);
    }
  }
}

/**
 * Whether this process may create symbolic links. Always on POSIX; on Windows only with
 * Developer Mode or an elevated process, so a test about links is skipped where the system
 * refuses to make one (`test.skipIf(!CAN_SYMLINK)`).
 */
export const CAN_SYMLINK: boolean = (() => {
  if (!WINDOWS) return true;
  const dir = mkdtempSync(join(tmpdir(), "space-symlink-probe-"));
  try {
    symlinkSync(join(dir, "target"), join(dir, "link"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

/**
 * The error `promise` rejects with (undefined when it resolves), awaited the plain way. Use it instead of
 * `expect(promise).rejects` (or `.resolves`) when the promise settles only on more socket traffic and the test
 * may be running inside a socket's callback (its code resumed by a frame that arrived): `rejects` waits by
 * running the event loop nested in the current call, and a nested loop does not deliver the next message of
 * the socket whose callback is still on the stack, so the test hangs until it times out. Seen with Bun 1.3.0
 * on Windows: the frame sent before the wait reaches the other end and its answer comes back, but the client's
 * `onmessage` is not run for it until the outer callback returns, which it never does. A plain `await` (or a
 * `Bun.sleep` first, which leaves the callback) gets the answer at once. Nothing outside a test nests the event
 * loop, so the channel itself is not affected; both ends of a connection in one process make every test a
 * socket callback after its first awaited frame.
 */
export async function rejection(promise: Promise<unknown>): Promise<Error | undefined> {
  try {
    await promise;
    return undefined;
  } catch (e) {
    return e as Error;
  }
}

/**
 * On Windows, who the access list of `path` lets in besides SYSTEM and the administrators, as the SIDs (or their two
 * letters) in its SDDL, and that text for a failing test's message. `/L`: of a socket file itself, which cannot be opened.
 */
export async function whoMayOpen(path: string): Promise<{ others: string[]; listed: string }> {
  const dir = mkdtempSync(join(tmpdir(), "space-acl-")), saved = join(dir, "acl");
  try {
    const r = spawnSyncSteady([win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe"), path, "/save", saved, "/L"]);
    if (r.exitCode !== 0) throw new Error(`icacls ${path} answered ${r.exitCode}: ${r.stdout}${r.stderr}`);
    const listed = await Bun.file(saved).arrayBuffer().then((b) => Buffer.from(b).toString("utf16le"));
    const allowed = [...listed.matchAll(/\(A;[^;)]*;[^;)]*;[^;)]*;[^;)]*;([^;)]+)\)/g)].map((m) => m[1]!);
    return { others: [...new Set(allowed)].filter((sid) => sid !== "SY" && sid !== "BA"), listed: `${path}: ${listed}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
