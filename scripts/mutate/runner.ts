/**
 * Running tests against a mutant: scratch copies of the repository, one per worker, so the
 * checkout itself is never written to; one `bun test` per run under a temporary HOME, in its own
 * process group, killed as a group when it outlives its timeout; JUnit output read back.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { hermeticEnv } from "../test-env.ts";
import { join } from "node:path";

export interface CaseResult {
  /** `file:line name`, stable across runs while the test stays where it is. */
  id: string;
  file: string;
  status: "passed" | "failed" | "skipped";
  assertions: number;
}

const decode = (s: string) => s
  .replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");

/** The test cases of a Bun JUnit report. */
export function parseJunit(xml: string): CaseResult[] {
  const out: CaseResult[] = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1]!.matchAll(/(\w+)="([^"]*)"/g)) attrs[a[1]!] = decode(a[2]!);
    const body = m[3] ?? "";
    const status = /<(failure|error)\b/.test(body) ? "failed" : /<skipped\b/.test(body) ? "skipped" : "passed";
    const name = attrs.classname ? `${attrs.classname} > ${attrs.name}` : attrs.name ?? "";
    const file = attrs.file ?? "";
    out.push({ id: `${file}:${attrs.line ?? 0} ${name}`, file, status, assertions: Number(attrs.assertions ?? 0) });
  }
  return out;
}

export interface RunOutcome {
  cases: CaseResult[];
  exitCode: number | null;
  timedOut: boolean;
  ms: number;
}

/** A scratch copy of the repository's tracked and untracked-but-not-ignored files. */
export async function makeCopy(root: string, dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const list = join(dir, ".mutate-files");
  const ls = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard"], { cwd: root });
  if (ls.exitCode !== 0) throw new Error(`git ls-files failed in ${root}`);
  const files = ls.stdout.toString().split("\n").filter(f => f && existsSync(join(root, f)));
  writeFileSync(list, files.join("\n"));
  const rs = Bun.spawnSync(["rsync", "-a", `--files-from=${list}`, `${root}/`, `${dir}/`]);
  if (rs.exitCode !== 0) throw new Error(`rsync into ${dir} failed: ${rs.stderr.toString()}`);
  rmSync(list);
  const modules = join(root, "node_modules");
  if (existsSync(modules) && !existsSync(join(dir, "node_modules"))) symlinkSync(modules, join(dir, "node_modules"));
}

/** Children still running, so an interrupted run takes them down too. */
const live = new Set<number>();
const killGroup = (pid: number) => { try { process.kill(-pid, "SIGKILL"); } catch {} };
let guarded = false;
function guard() {
  if (guarded) return;
  guarded = true;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      for (const pid of live) killGroup(pid);
      process.exit(130);
    });
  }
  process.on("exit", () => { for (const pid of live) killGroup(pid); });
}

/**
 * `bun test <files>` in a copy under a fresh temporary HOME. The process gets its own group, so a
 * timeout or the end of the run kills whatever servers or helpers the tests left behind.
 */
export function runTests(copy: string, tests: string[], timeoutMs: number, extra: string[] = []): Promise<RunOutcome> {
  guard();
  // A temporary folder with the home in it, the environment the test preload (scripts/test-home.ts)
  // takes as hermetic, so it does not start the run a second time.
  const root = mkdtempSync(join(scratchBase(), "mutate-home-"));
  const home = join(root, "home");
  mkdirSync(home);
  const junit = join(root, "junit.xml");
  const started = performance.now();
  const env = hermeticEnv(process.env, home, process.platform, root);
  env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0";
  return new Promise(resolve => {
    const child = spawn("bun", ["test", "--reporter=junit", `--reporter-outfile=${junit}`, ...extra, ...tests.map(t => `./${t}`)], {
      cwd: copy, env, detached: true, stdio: "ignore",
    });
    const pid = child.pid!;
    live.add(pid);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killGroup(pid); }, timeoutMs);
    let done = false;
    const finish = (exitCode: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killGroup(pid);
      live.delete(pid);
      let cases: CaseResult[] = [];
      try { cases = parseJunit(readFileSync(junit, "utf8")); } catch {}
      rmSync(root, { recursive: true, force: true });
      resolve({ cases, exitCode, timedOut, ms: performance.now() - started });
    };
    child.on("exit", code => finish(code));
    child.on("error", () => finish(null));
  });
}

/**
 * Where scratch copies, homes and coverage go: `MUTATE_TMP`, else `/private/tmp` on macOS, where
 * the per-user temporary directory can hold so many entries that every Bun start below it is slow.
 */
export function scratchBase(): string {
  return process.env.MUTATE_TMP || (process.platform === "darwin" ? "/private/tmp" : tmpdir());
}

export function scratchRoot(): string {
  return mkdtempSync(join(scratchBase(), "ai-space-mutate-"));
}
