/**
 * The whole test suite across worker processes (`bun run test`, and `bun run check`).
 *
 * `bun test` runs its files one after another in one process, and most of their time is waiting
 * (servers, children, timers). This finds the files the root `bun test` finds and runs each in its
 * own `bun test <file>` process, as many at a time as the machine has cores (at most 16; `--jobs N`
 * or AI_SPACE_TEST_JOBS overrides), the slowest of the last run first. Every process gets its own
 * temporary HOME and TMPDIR (TEMP and TMP on Windows), removed when it ends: no two files share a
 * home, a workspace or a scratch path, and none reaches this user's own (scripts/test-home.ts).
 * The files on SERIAL then run one at a time with nothing else running.
 *
 *   bun scripts/test.ts [path filters...] [bun test flags...] [--jobs N] [--file-timeout seconds] [--shard I/N]
 *
 * A path filter keeps the files whose path contains it, as `bun test <filter>` does. Flags go to
 * every `bun test` (`--timeout 20000`, `-t <pattern>`, ...). The output of a failing file is
 * printed whole; at the end comes a summary with the slowest files. Exit code 1 on any failure.
 * `--shard I/N` runs one of N parts of the files, for N machines that together run them all.
 * For one file while iterating, plain `bun test <file>` is still the quicker way.
 */
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hermeticEnv, MARK, runTmpBase } from "./test-env.ts";
import SLOW_FILES from "./test-times.json";

const ROOT = resolve(import.meta.dir, "..");
const SYSTEM_TMP = process.env.AI_SPACE_TEST_SHARED_TMP || tmpdir();

/**
 * Files that must not run beside others, each with the reason and, when only one system needs it,
 * that system. They run after the parallel part, one at a time.
 */
export const SERIAL: Record<string, { reason: string; only?: NodeJS.Platform }> = {};

/** Whether `file` runs alone here. */
function serialHere(file: string): boolean {
  const s = SERIAL[file];
  return !!s && (!s.only || s.only === process.platform);
}

/** `bun test` flags that take a value as the next argument. */
const VALUE_FLAGS = new Set(["--timeout", "-t", "--test-name-pattern", "--preload", "--rerun-each", "--reporter", "--reporter-outfile", "--coverage-reporter", "--coverage-dir", "--seed", "--max-concurrency"]);

/** The names `bun test` takes for a test file. */
const TEST_FILE = /(\.|_)(test|spec)\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

/** The test files `bun test` finds under `root`: every match outside node_modules and dot-folders. */
export async function discover(root = ROOT): Promise<string[]> {
  const out: string[] = [];
  for await (const f of new Bun.Glob("**/*").scan({ cwd: root, onlyFiles: true, dot: false })) {
    if (!TEST_FILE.test(f)) continue;
    const parts = f.split(/[\\/]/);
    if (parts.some((p) => p === "node_modules" || p.startsWith("."))) continue;
    out.push(parts.join("/"));
  }
  return out.sort();
}

export type Shard = { index: number; of: number };
export type Args = { filters: string[]; flags: string[]; jobs: number; fileTimeoutMs: number; shard: Shard | null };

function parseShard(value: string | undefined): Shard {
  const m = /^(\d+)\/(\d+)$/.exec(value ?? "");
  const [index, of] = [Number(m?.[1]), Number(m?.[2])];
  if (!m || of < 1 || index < 1 || index > of) throw new Error("--shard takes I/N, with I from 1 to N");
  return { index, of };
}

export function parseArgs(argv: string[], env: Record<string, string | undefined> = process.env, cores = availableParallelism()): Args {
  const filters: string[] = [];
  const flags: string[] = [];
  let jobs = Number(env.AI_SPACE_TEST_JOBS) || Math.max(1, Math.min(cores, 16));
  // A file still running after this is stopped and failed, so a hung one cannot hold the run (CI) forever.
  let fileTimeoutMs = Number(env.AI_SPACE_TEST_FILE_TIMEOUT_MS) || 120_000;
  let shard: Shard | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--jobs" || a === "-j") jobs = Number(argv[++i]);
    else if (a.startsWith("--jobs=")) jobs = Number(a.slice(7));
    else if (a === "--shard") shard = parseShard(argv[++i]);
    else if (a.startsWith("--shard=")) shard = parseShard(a.slice(8));
    else if (a === "--file-timeout") fileTimeoutMs = Number(argv[++i]) * 1000;
    else if (a.startsWith("-")) {
      flags.push(a);
      if (VALUE_FLAGS.has(a) && i + 1 < argv.length) flags.push(argv[++i]!);
    } else filters.push(a.replace(/^\.\//, "").replace(/\\/g, "/"));
  }
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error("--jobs takes a whole number of at least 1");
  return { filters, flags, jobs, fileTimeoutMs, shard };
}

/** Counts from the end of a `bun test` run's output. */
export function counts(output: string): { pass: number; fail: number; skip: number; todo: number } {
  const n = (word: string) => Number(output.match(new RegExp(`^\\s*(\\d+) ${word}$`, "m"))?.[1] ?? 0);
  return { pass: n("pass"), fail: n("fail"), skip: n("skip"), todo: n("todo") };
}

type Result = { file: string; code: number; ms: number; output: string; pass: number; fail: number; skip: number; todo: number };

const TIMES = join(ROOT, "node_modules", ".cache", "ai-space-test", "times.json");

function readTimes(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(TIMES, "utf8")) as Record<string, number>;
  } catch {
    return SLOW_FILES;
  }
}

/** What a file without a recorded time counts as, in ms. */
const UNKNOWN_MS = 400;

/**
 * The files of one shard: the slowest first, each to the shard with the least time so far. Every
 * shard works this out by itself, so it depends on nothing but `files` and `times`, and `times` must
 * be the same on each machine: the checked-in list, never one machine's last run, or a file could
 * fall between two shards and run on neither.
 */
export function shardOf(files: string[], times: Record<string, number>, shard: Shard): string[] {
  const ms = (f: string) => times[f] ?? UNKNOWN_MS;
  const parts = Array.from({ length: shard.of }, () => ({ total: 0, files: [] as string[] }));
  for (const f of [...files].sort((a, b) => ms(b) - ms(a) || (a < b ? -1 : 1))) {
    const least = parts.reduce((x, y) => (y.total < x.total ? y : x));
    least.total += ms(f);
    least.files.push(f);
  }
  return parts[shard.index - 1]!.files;
}

/** The `bun test` processes running now, ended with the runner. */
const running = new Set<Bun.Subprocess>();

/** Removes a scratch directory; one Windows still holds open is left in the temporary folder. */
function removeDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* left behind */
  }
}

/** One file in a `bun test` process of its own, with a home and (except on Windows) a temporary folder of its own. */
async function runFile(file: string, flags: string[], base: string, timeoutMs: number): Promise<Result> {
  const dir = mkdtempSync(join(base, "w-"));
  // No name here starts with a letter of a backslash escape (\a, \t, \n, ...): on Windows a shell or
  // tool in the code under test has read "Temp\ai-space…\tmp" as a bell and a tab.
  const tmp = join(dir, "scratch");
  // HOME inside the process's temporary folder: the preload takes it as already hermetic.
  const home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  // AI_SPACE_TEST_SHARED_TMP: the system's temporary folder, for a cache meant to outlive the run (macos.test.ts).
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, [MARK]: home, AI_SPACE_TEST_SHARED_TMP: SYSTEM_TMP };
  // Windows keeps the system's TEMP and TMP: Git Bash (MSYS) maps /tmp to the TEMP of the first MSYS
  // process of the session and keeps that mapping while any MSYS process lives. A per-file TEMP, removed
  // when the file ended, left every later bash (other files', even the runner's own git) with
  // "could not find /tmp", and a remote command's `mkdir /tmp/...` failed.
  if (process.platform === "win32") Object.assign(env, { USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local") });
  else env.TMPDIR = tmp;
  // Output into a file, not a pipe: a process the test left behind can hold a pipe open after
  // `bun test` exits (seen on Windows), and reading it would then never end.
  const log = join(dir, "output.txt");
  const fd = openSync(log, "w");
  const started = performance.now();
  const p = Bun.spawn([process.execPath, "test", ...flags, `./${file}`], { cwd: ROOT, env, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  running.add(p);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    p.kill("SIGKILL");
  }, timeoutMs);
  await p.exited;
  clearTimeout(timer);
  running.delete(p);
  const ms = performance.now() - started;
  let output = readFileSync(log, "utf8").trimEnd();
  removeDir(dir);
  if (timedOut) output += `\n\nstopped by scripts/test.ts after ${timeoutMs / 1000} s (--file-timeout)`;
  const c = counts(output);
  // With -t, a file none of whose tests match is not a failure of that file (the run as a whole is, below).
  const unmatched = p.exitCode === 1 && c.pass + c.fail === 0 && /matched 0 tests/.test(output);
  return { file, code: unmatched ? 0 : timedOut ? 1 : (p.exitCode ?? 1), ms, output, ...c };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const all = await discover();
  const matched = args.filters.length ? all.filter((f) => args.filters.some((x) => f.includes(x))) : all;
  const files = args.shard ? shardOf(matched, SLOW_FILES, args.shard) : matched;
  if (!files.length) {
    console.error(`no test files match ${args.filters.join(" ")}`);
    return 1;
  }
  // Every worker starts from the scrubbed environment (no SPACE_*, XDG_*_HOME, ...).
  const scrubbed = hermeticEnv(process.env, process.env.HOME ?? "");
  for (const k of Object.keys(process.env)) if (!(k in scrubbed)) delete process.env[k];

  const times = readTimes();
  const serial = files.filter(serialHere);
  const parallel = files.filter((f) => !serialHere(f)).sort((a, b) => (times[b] ?? 0) - (times[a] ?? 0) || a.localeCompare(b));
  const base = mkdtempSync(join(runTmpBase(), "space-test-run-"));
  const tty = process.stderr.isTTY;
  const results: Result[] = [];
  const started = performance.now();
  let done = 0;
  const report = (r: Result) => {
    done++;
    results.push(r);
    if (tty) process.stderr.write(`\r\x1b[K${done}/${files.length} ${r.file}`);
    if (r.code !== 0) {
      if (tty) process.stderr.write("\r\x1b[K");
      process.stderr.write(`\n──── FAIL ${r.file} (${(r.ms / 1000).toFixed(1)} s)\n${r.output}\n────\n`);
    }
  };

  const stop = () => {
    for (const p of running) p.kill();
    removeDir(base);
    process.exit(130);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const queue = [...parallel];
  const worker = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) report(await runFile(f, args.flags, base, args.fileTimeoutMs));
  };
  await Promise.all(Array.from({ length: Math.min(args.jobs, queue.length) }, worker));
  for (const f of serial) report(await runFile(f, args.flags, base, args.fileTimeoutMs));
  removeDir(base);
  if (tty) process.stderr.write("\r\x1b[K");

  const wall = (performance.now() - started) / 1000;
  const sum = (k: "pass" | "fail" | "skip" | "todo") => results.reduce((n, r) => n + r[k], 0);
  const failed = results.filter((r) => r.code !== 0);
  const none = sum("pass") + sum("fail") + sum("skip") + sum("todo") === 0;
  const slowest = [...results].sort((a, b) => b.ms - a.ms).slice(0, args.shard ? 40 : 8);
  const lines = [
    "",
    `slowest files: ${slowest.map((r) => `${r.file} ${(r.ms / 1000).toFixed(1)} s`).join(", ")}`,
    `${sum("pass")} pass, ${sum("fail")} fail, ${sum("skip")} skip${sum("todo") ? `, ${sum("todo")} todo` : ""} in ${results.length} files${args.shard ? ` (shard ${args.shard.index} of ${args.shard.of}, ${matched.length} files in all)` : ""} (${Math.min(args.jobs, files.length)} at a time) [${wall.toFixed(1)} s]`,
  ];
  if (failed.length) lines.push(`failed: ${failed.map((r) => r.file).join(" ")}`);
  if (none) lines.push("no test ran");
  console.error(lines.join("\n"));

  if (!args.filters.length && !args.shard && !args.flags.some((f) => f === "-t" || f.startsWith("--test-name-pattern"))) {
    const next: Record<string, number> = {};
    for (const r of results) next[r.file] = Math.round(r.ms);
    mkdirSync(join(TIMES, ".."), { recursive: true });
    writeFileSync(TIMES, JSON.stringify(next, null, 1));
  }
  return failed.length || none ? 1 : 0;
}

if (import.meta.main) process.exit(await main());
