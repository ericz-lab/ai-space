/**
 * `bun run mutate`: mutation testing of the repository's TypeScript (docs/dev/mutation-testing.md).
 *
 *   bun run mutate [paths...] [--seed 1] [--sample 30] [--jobs 4] [--max-tests 8] [--slow 3]
 *                  [--slow-sample 12] [--out result.json] [--resume] [--kinds a,b] [--list]
 *                  [--tests a.test.ts,b.test.ts]
 *   bun run mutate --report result.json [--survivors 5] [--min-run 20]
 *   bun run mutate --focus result.json [--min-run 20] [--focus-sample 20] [--jobs 4]
 *
 * Paths are source files or directories (default `src`). For each source file a seeded sample of
 * mutants that still compile is run against the test files that import it, nearest first, in
 * scratch copies of the repository; the working tree is never written.
 */
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { applyMutant, MUTATOR_KINDS, type Mutant, type MutatorKind } from "./mutate/mutators.ts";
import { buildGraph, directOf, isSourceFile, sameDirectory, testsBySource } from "./mutate/graph.ts";
import { makeCopy, runTests, scratchRoot, type RunOutcome } from "./mutate/runner.ts";
import { classify, fold, render, type FileRecord, type MutantRecord, type Result } from "./mutate/report.ts";
import type { FilePlan, PlanRequest } from "./mutate/planner.ts";
import { caseName, focusCase, type FocusResult } from "./mutate/focus.ts";
import { MutantChecker } from "./mutate/typecheck.ts";

interface Options {
  paths: string[];
  seed: number;
  sample: number;
  jobs: number;
  maxTests: number;
  slow: number;
  slowSample: number;
  out: string;
  resume: boolean;
  kinds?: MutatorKind[];
  list: boolean;
  report?: string;
  survivors: number;
  minRun: number;
  typecheck: boolean;
  /** Only these test files run; with no paths, their direct imports are mutated. */
  tests?: string[];
  /** A result whose zero-kill cases get the second look (focus.ts). */
  focus?: string;
  focusSample: number;
}

const USAGE = `usage: bun run mutate [paths...] [--seed N] [--sample N] [--jobs N] [--max-tests N] [--slow SECONDS]
                       [--slow-sample N] [--out FILE.json] [--resume] [--kinds ${MUTATOR_KINDS.join(",")}]
                       [--no-typecheck] [--list] [--tests a.test.ts,b.test.ts]
       bun run mutate --report FILE.json [--survivors N] [--min-run N]
       bun run mutate --focus FILE.json [--min-run N] [--focus-sample N] [--jobs N]`;

export function parseArgs(argv: string[]): Options {
  const o: Options = {
    paths: [], seed: 1, sample: 30, jobs: 4, maxTests: 8, slow: 3, slowSample: 12,
    out: join(tmpdir(), `mutate-${new Date().toISOString().slice(0, 10)}.json`),
    resume: false, list: false, survivors: 5, minRun: 20, typecheck: true, focusSample: 20,
  };
  const num = (v: string | undefined, flag: string) => {
    const n = Number(v);
    if (v === undefined || !Number.isFinite(n) || n < 0) throw new Error(`${flag} needs a number`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const v = () => argv[++i];
    switch (a) {
      case "--seed": o.seed = num(v(), a); break;
      case "--sample": o.sample = num(v(), a); break;
      case "--jobs": o.jobs = Math.max(1, Math.min(6, num(v(), a))); break;
      case "--max-tests": o.maxTests = num(v(), a); break;
      case "--slow": o.slow = num(v(), a); break;
      case "--slow-sample": o.slowSample = num(v(), a); break;
      case "--out": o.out = resolve(v() ?? ""); break;
      case "--resume": o.resume = true; break;
      case "--list": o.list = true; break;
      case "--no-typecheck": o.typecheck = false; break;
      case "--tests": o.tests = (v() ?? "").split(",").filter(Boolean).map(t => resolve(t)); break;
      case "--report": o.report = resolve(v() ?? ""); break;
      case "--focus": o.focus = resolve(v() ?? ""); break;
      case "--focus-sample": o.focusSample = num(v(), a); break;
      case "--survivors": o.survivors = num(v(), a); break;
      case "--min-run": o.minRun = num(v(), a); break;
      case "--kinds": {
        const kinds = (v() ?? "").split(",").filter(Boolean) as MutatorKind[];
        for (const k of kinds) if (!MUTATOR_KINDS.includes(k)) throw new Error(`unknown mutator ${k}`);
        o.kinds = kinds;
        break;
      }
      case "-h": case "--help": console.log(USAGE); return process.exit(0);
      default:
        if (a.startsWith("-")) throw new Error(`unknown option ${a}\n${USAGE}`);
        o.paths.push(a);
    }
  }
  if (!o.paths.length && !o.tests) o.paths.push("src");
  return o;
}

/** Test-support files: mutating them says nothing about the product. */
const isSupport = (file: string) => /(^|\/)(testing[\w-]*|fake[\w-]*|[\w-]*fixtures?)\.tsx?$/.test(file);

interface Timing { ms: number; ok: boolean; passed: string[]; noAssertions: string[] }

function log(message: string) {
  process.stderr.write(`[mutate ${new Date().toISOString().slice(11, 19)}] ${message}\n`);
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const root = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"]).stdout.toString().trim();
  if (!root) throw new Error("run inside the repository");
  const ls = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard"], { cwd: root }).stdout.toString().split("\n")
    .filter(f => /\.(ts|tsx|js)$/.test(f) && !f.includes("node_modules/") && existsSync(join(root, f)));
  const sources = new Map(ls.map(f => [f, readFileSync(join(root, f), "utf8")]));
  const graph = buildGraph(sources);
  const directs = new Map<string, Set<string>>();
  const direct = (test: string, source: string) => {
    if (!directs.has(test)) directs.set(test, directOf(graph, test));
    return directs.get(test)!.has(source);
  };
  if (o.report || o.focus) {
    const path = (o.report ?? o.focus)!;
    const result = refold(path, direct);
    if (o.report) console.log(render(result, { survivors: o.survivors, minRun: o.minRun }));
    else await focus(o, root, result, graph);
    return;
  }
  const reach = testsBySource(graph);
  const only = o.tests?.map(t => relative(root, t).replaceAll("\\", "/"));
  for (const t of only ?? []) if (!graph.edges.has(t)) throw new Error(`${t} is not a test file of this repository`);
  // With --tests and no paths: the files those tests import directly.
  const wanted = o.paths.length ? o.paths.map(p => relative(root, resolve(p)).replaceAll("\\", "/")) : [...new Set(only!.flatMap(t => [...directOf(graph, t)]))];
  const targets = ls.filter(f => isSourceFile(f) && !isSupport(f) && !f.startsWith("scripts/mutate")
    && wanted.some(w => f === w || f.startsWith(`${w}/`) || w === ""))
    .sort();
  if (!targets.length) throw new Error(`no source files under ${wanted.join(", ")}`);
  log(`${targets.length} source files, ${graph.tests.length} test files in the graph`);

  const jsonl = `${o.out}.jsonl`;
  const timingPath = `${o.out}.timing.json`;
  if (!o.resume) for (const p of [jsonl, timingPath]) rmSync(p, { force: true });
  const done = new Set<string>();
  const doneFiles = new Set<string>();
  const records: (MutantRecord | FileRecord)[] = [];
  if (o.resume && existsSync(jsonl)) {
    for (const line of readFileSync(jsonl, "utf8").split("\n")) {
      if (!line) continue;
      const r = JSON.parse(line) as MutantRecord | FileRecord;
      records.push(r);
      if (r.type === "mutant") done.add(r.id); else doneFiles.add(r.file);
    }
    log(`resuming: ${done.size} mutants already run`);
  }
  const record = (r: MutantRecord | FileRecord) => { records.push(r); appendFileSync(jsonl, `${JSON.stringify(r)}\n`); };

  // Scratch copies, one per worker.
  const scratch = scratchRoot();
  const copies = Array.from({ length: o.jobs }, (_, i) => join(scratch, `copy-${i}`));
  if (!o.list) {
    log(`making ${copies.length} scratch copies under ${scratch}`);
    await Promise.all(copies.map(c => makeCopy(root, c)));
  }
  const cleanup = () => { try { rmSync(scratch, { recursive: true, force: true }); } catch {} };
  process.on("exit", cleanup);

  // A pool of workers, each with its own copy.
  type Job = (copy: string) => Promise<void>;
  const queue: Job[] = [];
  let waiting: (() => void)[] = [];
  let closed = false;
  const push = (job: Job, front = false) => {
    if (front) queue.unshift(job); else queue.push(job);
    const w = waiting; waiting = []; w.forEach(f => f());
  };
  const close = () => { closed = true; const w = waiting; waiting = []; w.forEach(f => f()); };
  let failure: unknown;
  let inFlight = 0;
  const wake = () => { const w = waiting; waiting = []; w.forEach(f => f()); };
  const worker = async (copy: string) => {
    for (;;) {
      const job = queue.shift();
      if (job) {
        inFlight++;
        try { await job(copy); } catch (error) { failure ??= error; log(`job failed: ${String(error)}`); }
        inFlight--;
        wake();
        continue;
      }
      // A running job may still queue more (a baseline queues its mutants).
      if (closed && inFlight === 0) { wake(); return; }
      await new Promise<void>(r => waiting.push(r));
    }
  };

  // How long each candidate test file takes alone, and which of its cases pass.
  const candidates = new Set<string>();
  for (const f of targets) for (const t of reach.get(f) ?? []) if (!only || only.includes(t.test)) candidates.add(t.test);
  let timing: Record<string, Timing> = o.resume && existsSync(timingPath) ? JSON.parse(readFileSync(timingPath, "utf8")) : {};
  const started = performance.now();
  if (!o.list) {
    const missing = [...candidates].filter(t => !timing[t]).sort();
    if (missing.length) {
      log(`timing ${missing.length} test files alone`);
      const pool = copies.map(c => worker(c));
      for (const t of missing) {
        push(async copy => {
          const r = await runTests(copy, [t], 180_000);
          const passed = r.cases.filter(c => c.status === "passed");
          timing[t] = {
            ms: Math.round(r.ms), ok: !r.timedOut && r.exitCode === 0, passed: passed.map(c => c.id),
            noAssertions: passed.filter(c => c.assertions === 0).map(c => c.id),
          };
        });
      }
      close();
      await Promise.all(pool);
      closed = false;
      writeFileSync(timingPath, JSON.stringify(timing, null, 1));
    }
    const broken = Object.entries(timing).filter(([, v]) => !v.ok).map(([k]) => k);
    if (broken.length) log(`test files that fail alone and are left out: ${broken.join(", ")}`);
  }

  // Which tests a source file's mutants run against.
  // Slow test files are left out unless they import the file directly or sit beside it; a file
  // run against one gets the smaller sample.
  const groupFor = (file: string): { tests: string[]; slow: boolean } => {
    const all = (reach.get(file) ?? []).filter(t => (o.list || timing[t.test]?.ok) && (!only || only.includes(t.test)));
    const isSlow = (t: string) => !o.list && timing[t]!.ms > o.slow * 1000;
    const kept = all.filter(t => !isSlow(t.test) || t.distance === 1 || sameDirectory(file, t.test)).map(t => t.test).slice(0, o.maxTests || undefined);
    return { tests: kept, slow: kept.some(isSlow) };
  };

  const planFiles: PlanRequest["files"] = [];
  for (const file of targets) {
    const g = groupFor(file);
    if (!g.tests.length) {
      if (!doneFiles.has(file)) record({ type: "file", file, sites: 0, sampled: 0, uncompilable: 0, tests: [], baseline: [], baselineMs: 0, baselineExit: null, note: "no test reaches this file" });
      continue;
    }
    planFiles.push({ file, sample: g.slow ? Math.min(o.slowSample, o.sample) : o.sample });
  }

  const planner = new Worker(new URL("./mutate/planner.ts", import.meta.url).href);
  let planned = 0, mutantsQueued = 0, mutantsRun = 0;
  const pool = o.list ? [] : copies.map(c => worker(c));
  const plansDone = new Promise<void>((resolveDone, reject) => {
    planner.onerror = e => reject(e);
    planner.onmessage = (event: MessageEvent<{ type: string; plan?: FilePlan; file?: string; error?: string }>) => {
      const msg = event.data;
      if (msg.type === "done") { resolveDone(); return; }
      if (msg.type === "error") { log(`cannot plan ${msg.file}: ${msg.error}`); return; }
      const plan = msg.plan!;
      planned++;
      if (o.list) {
        console.log(`${plan.file}: ${plan.sites} sites, ${plan.mutants.length} sampled, ${plan.uncompilable} did not compile`);
        for (const m of plan.mutants) console.log(`  ${m.file}:${m.line}:${m.col} ${m.kind}: ${m.original.replace(/\s+/g, " ").slice(0, 60)} -> ${m.replacement.slice(0, 60)}`);
        return;
      }
      schedule(plan);
    };
  });

  const schedule = (plan: FilePlan) => {
    const { tests } = groupFor(plan.file);
    const sumMs = tests.reduce((n, t) => n + (timing[t]?.ms ?? 1000), 0);
    const pending = plan.mutants.filter(m => !done.has(m.id));
    const existing = records.find((r): r is FileRecord => r.type === "file" && r.file === plan.file);
    const runMutants = (base: FileRecord) => {
      const passing = new Set(base.baseline);
      const timeout = Math.max(20_000, base.baselineMs * 3 + 10_000);
      for (const m of pending) {
        mutantsQueued++;
        push(async copy => {
          const r = await runMutant(copy, plan, m, tests, timeout);
          record(classify(m, r, passing, base, tests));
          mutantsRun++;
          if (mutantsRun % 25 === 0) log(`${mutantsRun}/${mutantsQueued} mutants run, ${planned}/${planFiles.length} files planned, ${Math.round((performance.now() - started) / 60000)} min`);
        });
      }
    };
    if (existing) { if (existing.baseline.length) runMutants(existing); return; }
    // The group's own baseline first: which cases pass when these files run together.
    push(async copy => {
      const r = await runTests(copy, tests, Math.max(60_000, sumMs * 4));
      const base: FileRecord = {
        type: "file", file: plan.file, sites: plan.sites, sampled: plan.mutants.length, uncompilable: plan.uncompilable,
        tests, baseline: r.cases.filter(c => c.status === "passed").map(c => c.id), baselineMs: Math.round(r.ms),
        baselineExit: r.timedOut ? null : r.exitCode,
        note: r.timedOut ? "the unmutated tests timed out" : undefined,
      };
      record(base);
      if (base.baseline.length && !r.timedOut) runMutants(base);
    }, true);
  };

  planner.postMessage({ root, files: planFiles, seed: o.seed, kinds: o.kinds, typecheck: o.typecheck } satisfies PlanRequest);
  await plansDone;
  planner.terminate();
  if (o.list) return;
  close();
  await Promise.all(pool);
  if (failure) log(`some jobs failed; the result covers the rest`);

  const noAssertions = Object.values(timing).flatMap(t => t.noAssertions).sort();
  const result = fold(records, {
    root, seed: o.seed, sample: o.sample, maxTests: o.maxTests, slow: o.slow, slowSample: o.slowSample,
    paths: wanted, kinds: o.kinds ?? MUTATOR_KINDS, minutes: Math.round((performance.now() - started) / 6000) / 10,
    commit: Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root }).stdout.toString().trim(),
  }, noAssertions, direct);
  writeFileSync(o.out, JSON.stringify(result, null, 1));
  console.log(render(result, { survivors: o.survivors, minRun: o.minRun }));
  log(`result in ${o.out}`);
  cleanup();
}

async function runMutant(copy: string, plan: FilePlan, m: Mutant, tests: string[], timeoutMs: number): Promise<RunOutcome> {
  const path = join(copy, plan.file);
  writeFileSync(path, applyMutant(plan.text, m));
  try {
    return await runTests(copy, tests, timeoutMs);
  } finally {
    writeFileSync(path, plan.text);
  }
}

/**
 * A result folded again from its JSON lines (with this checkout's import graph for the direct
 * counts), written back beside them; a result with no lines beside it is read as it is.
 */
function refold(path: string, direct: (test: string, source: string) => boolean): Result {
  const old = JSON.parse(readFileSync(path, "utf8")) as Result;
  if (!existsSync(`${path}.jsonl`)) return old;
  const records = readFileSync(`${path}.jsonl`, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as MutantRecord | FileRecord);
  const result = fold(records, old.meta, old.noAssertions, direct);
  writeFileSync(path, JSON.stringify(result, null, 1));
  return result;
}

/** The second look at every case that killed nothing: see focus.ts. */
async function focus(o: Options, root: string, result: Result, graph: ReturnType<typeof buildGraph>) {
  const path = o.focus!.replace(/\.json$/, "") + ".focus.json";
  // Cases a previous second look already took (with --resume) are kept, not run again.
  const out: FocusResult[] = o.resume && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
  const seen = new Set(out.map(r => r.id));
  const all = result.cases.filter(c => c.killed === 0 && c.ranDirect >= o.minRun);
  const cases = all.filter(c => !seen.has(c.id));
  log(`${all.length} cases killed no mutant of at least ${o.minRun} from files their test imports directly; ${cases.length} to look at`);
  const scratch = scratchRoot();
  process.on("exit", () => { try { rmSync(scratch, { recursive: true, force: true }); } catch {} });
  const copies = Array.from({ length: o.jobs }, (_, i) => join(scratch, `copy-${i}`));
  await Promise.all(copies.map(c => makeCopy(root, c)));
  const checker = new MutantChecker(root);
  const queue = [...cases];
  let count = 0;
  await Promise.all(copies.map(async copy => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      const directs = [...directOf(graph, c.file)].filter(f => isSourceFile(f) && !isSupport(f));
      const r = await focusCase(copy, { id: c.id, file: c.file, name: caseName(c.id) }, directs, checker, root, o.focusSample, o.seed);
      out.push(r);
      log(`${++count}/${cases.length} ${r.killed + r.timeout}/${r.ran} of ${r.coveredSites} covered sites  ${c.id}${r.note ? ` (${r.note})` : ""}`);
    }
  }));
  out.sort((a, b) => a.killed + a.timeout - (b.killed + b.timeout) || b.ran - a.ran || a.id.localeCompare(b.id));
  writeFileSync(path, JSON.stringify(out, null, 1));
  console.log("killed/ran  covered sites  case");
  for (const r of out) console.log(`${String(r.killed + r.timeout).padStart(3)}/${String(r.ran).padEnd(3)} ${String(r.coveredSites).padStart(5)}  ${r.id}${r.note ? `  (${r.note})` : ""}`);
  log(`result in ${path}`);
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
