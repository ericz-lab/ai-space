/**
 * The test preload (bunfig.toml `[test] preload`): every `bun test` runs with a home of its own.
 *
 * Tests start services, write units and sweep them. With this user's real home they have removed a
 * machine's own `space.<app>` LaunchAgents before. So before any test module loads, this makes sure
 * HOME (USERPROFILE, APPDATA and LOCALAPPDATA on Windows) is a fresh directory under the system's
 * temporary folder, and that nothing else the code reads to find a home, a workspace or a unit
 * directory (XDG_*_HOME, SPACE_HOME, SPACE_SERVICE_UNITS, CODEX_HOME, ...) leads out of it.
 *
 * Changing `process.env` here is not enough under Bun 1.3: `os.homedir()` keeps the home the process
 * started with, and `Bun.spawn` and `node:child_process` give children the environment the process
 * started with. So when the environment is not already hermetic, the preload runs the same
 * `bun test` command again as a child with a hermetic one (and a temporary folder of its own, TMPDIR,
 * that holds the home), waits for it, removes that folder and exits with the child's code; this process never loads a test. The child (and the parallel
 * runner's workers, `scripts/test.ts`) arrive with `AI_SPACE_TEST_HOME` naming their HOME and pass
 * straight through. Windows has no way here to read the command line back, so there the variables
 * are changed in this process only (best effort; the runner gives every worker a hermetic start).
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hermeticEnv, isHermetic, runTmpBase } from "./test-env.ts";

/** This process's own command line, exactly as it was started; undefined where it cannot be read. */
function ownArgv(): string[] | undefined {
  if (process.platform === "linux") {
    try {
      const raw = require("node:fs").readFileSync("/proc/self/cmdline", "utf8") as string;
      const parts = raw.split("\0");
      if (parts.at(-1) === "") parts.pop();
      return parts.length ? parts : undefined;
    } catch {
      return undefined;
    }
  }
  if (process.platform === "darwin") return darwinArgv(process.pid);
  return undefined;
}

/** sysctl KERN_PROCARGS2: argc, the executable path, padding, then argc NUL-terminated arguments. */
function darwinArgv(pid: number): string[] | undefined {
  try {
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    });
    try {
      const mib = new Int32Array([1 /* CTL_KERN */, 49 /* KERN_PROCARGS2 */, pid]);
      const size = new BigUint64Array([0n]);
      if (lib.symbols.sysctl(ptr(mib), 3, null, ptr(size), null, 0) !== 0) return undefined;
      const buf = new Uint8Array(Number(size[0]));
      if (lib.symbols.sysctl(ptr(mib), 3, ptr(buf), ptr(size), null, 0) !== 0) return undefined;
      const data = buf.subarray(0, Number(size[0]));
      const argc = new DataView(data.buffer, data.byteOffset).getInt32(0, true);
      let i = 4;
      while (i < data.length && data[i] !== 0) i++; // the executable path
      while (i < data.length && data[i] === 0) i++; // its padding
      const out: string[] = [];
      const dec = new TextDecoder();
      while (out.length < argc && i < data.length) {
        let end = i;
        while (end < data.length && data[end] !== 0) end++;
        out.push(dec.decode(data.subarray(i, end)));
        i = end + 1;
      }
      return out.length === argc ? out : undefined;
    } finally {
      lib.close();
    }
  } catch {
    return undefined;
  }
}

async function guard(): Promise<void> {
  if (isHermetic(process.env)) return;
  const argv = ownArgv();
  if (argv?.length) {
    // A temporary folder of its own (runTmpBase: not under macOS's crowded $TMPDIR) with the home in it.
    const root = mkdtempSync(join(runTmpBase(), "space-test-"));
    const home = join(root, "home");
    mkdirSync(home);
    const env = hermeticEnv(process.env, home, process.platform, root);
    // The same command, the executable this process runs on: the child passes through above.
    const child = Bun.spawn([process.execPath, ...argv.slice(1)], { env, stdio: ["inherit", "inherit", "inherit"] });
    // A signal for this process is the child's: it ends, then the folder goes.
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
    const code = await child.exited;
    rmSync(root, { recursive: true, force: true });
    process.exit(child.signalCode ? 1 : code);
  }
  const home = mkdtempSync(join(tmpdir(), "space-test-home-"));
  const env = hermeticEnv(process.env, home);
  // No command line to run again (Windows): this process only.
  for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
  Object.assign(process.env, env);
  process.on("exit", () => rmSync(home, { recursive: true, force: true }));
}

/**
 * Two changes to `bun:sqlite` in test processes only; production keeps Bun's behaviour.
 *
 * Every database a test opens commits without waiting for the disk (`PRAGMA synchronous = OFF`). The
 * stores open in WAL mode with the default FULL, so each commit is a flush: 4.5 ms on a Windows runner
 * against 0.6 ms on Linux, which made SQLite-heavy files several times slower there (the whole suite went
 * from 113 s to 79 s on Windows CI). A test's data is thrown away with its folder, so durability buys
 * nothing. The pragma is per connection and `Database` has no hook for opening, so the first statement
 * each instance runs goes through it first.
 *
 * `close()` also finalizes every statement the instance prepared. Bun 1.3's `close()` finalizes only the
 * `query()` cache; the statements `transaction()` prepares (BEGIN, COMMIT, ...; kept per database) and
 * any `prepare()`d one still alive keep the connection, and so its files, open until the Database object
 * is collected. POSIX removes an open file; Windows refuses, so a test's `removeTemp` right after a
 * store's `close()` retried for about 0.6 s and then left the folder behind (docs/testing.md#closing-before-removing).
 */
function testSqlite(): void {
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
  type Db = InstanceType<typeof Database>;
  type Method = (this: Db, ...args: unknown[]) => unknown;
  const proto = Database.prototype as unknown as Record<string, Method>;
  const exec = proto.exec!;
  const close = proto.close!;
  const prepare = proto.prepare!;
  const synced = new WeakSet<Db>();
  const prepared = new WeakMap<Db, Set<WeakRef<{ finalize(): void }>>>();
  const first = (db: Db) => {
    if (synced.has(db)) return;
    synced.add(db);
    try {
      exec.call(db, "PRAGMA synchronous = OFF");
    } catch {
      // A closed or read-only handle: the statement itself reports what is wrong.
    }
  };
  // `exec` is `run` under Bun 1.3; both names are patched in case that changes.
  for (const name of ["exec", "run", "query", "transaction"]) {
    const original = proto[name];
    if (!original) continue;
    proto[name] = function (this: Db, ...args: unknown[]) {
      first(this);
      return original.apply(this, args);
    };
  }
  proto.prepare = function (this: Db, ...args: unknown[]) {
    first(this);
    const statement = prepare.apply(this, args) as { finalize(): void };
    let refs = prepared.get(this);
    if (!refs) prepared.set(this, (refs = new Set()));
    refs.add(new WeakRef(statement));
    return statement;
  };
  proto.close = function (this: Db, ...args: unknown[]) {
    for (const ref of prepared.get(this) ?? []) {
      try {
        ref.deref()?.finalize();
      } catch {
        // Already finalized.
      }
    }
    prepared.delete(this);
    return close.apply(this, args);
  };
}

await guard();
testSqlite();
