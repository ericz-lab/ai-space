/**
 * The second look at a test case that killed nothing in a run: is that because the sample missed
 * the code it calls, or because it checks nothing? The case runs alone with line coverage; mutants
 * are drawn only from lines it executed in the files its test file imports directly, and each runs
 * against that case alone. A case that executes the mutated line and still passes every time has
 * no assertion that depends on that code.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyMutant, findMutants, shuffled, type Mutant } from "./mutators.ts";
import { MutantChecker } from "./typecheck.ts";
import { runTests, scratchBase, type RunOutcome } from "./runner.ts";

export interface FocusCase {
  id: string;
  file: string;
  /** The test's own name, for `bun test -t`. */
  name: string;
}

export interface FocusResult {
  id: string;
  /** Mutation sites on lines the case executed (not merely loading its file ran), in the files its test imports directly. */
  coveredSites: number;
  ran: number;
  killed: number;
  timeout: number;
  /** Survivors, as `file:line kind: original -> replacement`. */
  survivors: string[];
  note?: string;
}

/** `DA` lines with hits, per file, from an lcov report. */
export function parseLcov(text: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let current: Set<number> | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("SF:")) out.set(line.slice(3), current = new Set());
    else if (line.startsWith("DA:") && current) {
      const [n, hits] = line.slice(3).split(",");
      if (Number(hits) > 0) current.add(Number(n));
    }
  }
  return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The name part of a case id `file:line describe > name`. */
export function caseName(id: string): string {
  const rest = id.slice(id.indexOf(" ") + 1);
  const i = rest.lastIndexOf(" > ");
  return i < 0 ? rest : rest.slice(i + 3);
}

function runCase(copy: string, c: FocusCase, timeoutMs: number, coverageDir?: string): Promise<RunOutcome> {
  const extra = ["-t", escape(c.name)];
  if (coverageDir) extra.push("--coverage", "--coverage-reporter=lcov", `--coverage-dir=${coverageDir}`);
  return runTests(copy, [c.file], timeoutMs, extra);
}

/** Lines run just by loading a test file (its imports' top level), with no test run. */
const loadLines = new Map<string, Promise<Map<string, Set<number>>>>();
function loadCoverage(copy: string, file: string): Promise<Map<string, Set<number>>> {
  let p = loadLines.get(file);
  if (!p) {
    p = (async () => {
      const cov = mkdtempSync(join(scratchBase(), "mutate-cov-"));
      try {
        await runTests(copy, [file], 120_000, ["-t", "^\\b\\B no test is named this$", "--coverage", "--coverage-reporter=lcov", `--coverage-dir=${cov}`]);
        try { return parseLcov(readFileSync(join(cov, "lcov.info"), "utf8")); } catch { return new Map(); }
      } finally {
        rmSync(cov, { recursive: true, force: true });
      }
    })();
    loadLines.set(file, p);
  }
  return p;
}

export async function focusCase(
  copy: string, c: FocusCase, direct: string[], checker: MutantChecker, root: string, sample: number, seed: number,
): Promise<FocusResult> {
  const cov = mkdtempSync(join(scratchBase(), "mutate-cov-"));
  try {
    // Lines the file's loading runs (constants, tables, dictionaries) say nothing about this case.
    const loaded = await loadCoverage(copy, c.file);
    const base = await runCase(copy, c, 120_000, cov);
    const mine = base.cases.find(x => x.id === c.id);
    if (!mine || mine.status !== "passed") return { id: c.id, coveredSites: 0, ran: 0, killed: 0, timeout: 0, survivors: [], note: "does not pass alone" };
    let covered: Map<string, Set<number>>;
    try { covered = parseLcov(readFileSync(join(cov, "lcov.info"), "utf8")); } catch { covered = new Map(); }
    const program = checker.program();
    const pool: { m: Mutant; text: string }[] = [];
    for (const file of direct) {
      const lines = covered.get(file);
      const sf = program.getSourceFile(join(root, file));
      if (!lines?.size || !sf) continue;
      const atLoad = loaded.get(file);
      for (const m of findMutants(sf, file, { checker: program.getTypeChecker() })) {
        if (lines.has(m.line) && !atLoad?.has(m.line)) pool.push({ m, text: sf.text });
      }
    }
    const timeoutMs = Math.max(20_000, base.ms * 3 + 10_000);
    const result: FocusResult = { id: c.id, coveredSites: pool.length, ran: 0, killed: 0, timeout: 0, survivors: [] };
    for (const { m, text } of shuffled(pool, seed, c.id)) {
      if (result.ran >= sample) break;
      const mutated = applyMutant(text, m);
      if (!checker.compiles(join(root, m.file), mutated)) continue;
      const path = join(copy, m.file);
      writeFileSync(path, mutated);
      let r: RunOutcome;
      try { r = await runCase(copy, c, timeoutMs); } finally { writeFileSync(path, text); }
      result.ran++;
      const after = r.cases.find(x => x.id === c.id);
      if (r.timedOut) result.timeout++;
      else if (!after || after.status === "failed") result.killed++;
      else result.survivors.push(`${m.file}:${m.line} ${m.kind}: ${m.original.replace(/\s+/g, " ").slice(0, 60)} -> ${m.replacement.slice(0, 60)}`);
    }
    return result;
  } finally {
    rmSync(cov, { recursive: true, force: true });
  }
}
