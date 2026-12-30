import { dlopen, FFIType } from "bun:ffi";
import { copyFileSync, fstatSync, statSync, truncateSync } from "node:fs";

/**
 * The Server's own log where no journal keeps it (macOS and Windows): `<workspace>/logs/space.log`,
 * which launchd or the Windows launcher opens and hands the Server as its stdout and stderr
 * (docs/release.md#the-background-service). Over 10 MiB it is copied to `space.log.1` and started
 * over in place, as the apps' logs are.
 */

const MAX_BYTES = 10 * 1024 ** 2;

/**
 * launchd's file is open for appending, so once cut the next line starts it. cmd.exe's `>>` only
 * goes to the end when it opens the file, and lets nobody else open it for writing: there it is cut
 * through the Server's own stdout, whose place in the file (stderr's too, one handle) goes back first.
 */
function startOver(file: string): void {
  if (process.platform !== "win32") return truncateSync(file, 0);
  const STD_OUTPUT_HANDLE = 0xfffffff5; // -11
  const { symbols, close } = dlopen("kernel32.dll", {
    GetStdHandle: { args: [FFIType.u32], returns: FFIType.i64 },
    SetFilePointerEx: { args: [FFIType.i64, FFIType.i64, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    SetEndOfFile: { args: [FFIType.i64], returns: FFIType.i32 },
  });
  try {
    const out = symbols.GetStdHandle(STD_OUTPUT_HANDLE);
    if (!symbols.SetFilePointerEx(out, 0n, null, 0) || !symbols.SetEndOfFile(out)) throw new Error(`${file} could not be started over`);
  } finally {
    close();
  }
}

/** Whether what this process prints goes to `file`: a Server started by hand leaves the service's log alone. */
function printsTo(file: string): boolean {
  try {
    const [out, log] = [fstatSync(1, { bigint: true }), statSync(file, { bigint: true })];
    return out.ino === log.ino && out.dev === log.dev;
  } catch {
    return false;
  }
}

/** Keeps the Server's own log under `maxBytes`; true when it was started over. In one go, so no line of the Server's falls between the copy and the cut. */
export function rotateOwnLog(file: string, maxBytes = MAX_BYTES): boolean {
  if (!printsTo(file) || statSync(file).size <= maxBytes) return false;
  copyFileSync(file, `${file}.1`);
  startOver(file);
  return true;
}

/** `SPACE_SERVICE_LOGS`'s shape for such a file: its last lines, with the generation before when it has too few of its own. */
export function ownLogTemplate(file: string): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const [now, before] = [q(file), q(`${file}.1`)];
  // `exec`, so a reader that leaves ends the `tail` itself.
  return `{ if [ -f ${before} ]; then n=$(wc -l < ${now}); [ "$n" -lt {lines} ] && tail -n $(({lines} - n)) ${before}; fi; exec tail -n {lines} {follow} ${now}; }`;
}
