/**
 * The result of a run: one record per mutant and per test group baseline, appended as JSON lines
 * while the run goes, folded here into per-file scores and per-test-case kill counts.
 */
import type { Mutant } from "./mutators.ts";
import type { RunOutcome } from "./runner.ts";

export type MutantStatus = "killed" | "timeout" | "survived" | "no-tests";

export interface MutantRecord extends Mutant {
  type: "mutant";
  status: MutantStatus;
  /** Test cases that passed on the unmutated code and failed on this mutant. */
  killers: string[];
  /** Killed with no failing case: the test process failed to load or crashed. */
  crash?: boolean;
  tests: string[];
  ms: number;
}

export interface FileRecord {
  type: "file";
  file: string;
  sites: number;
  sampled: number;
  uncompilable: number;
  tests: string[];
  /** Test cases that pass on the unmutated code when these tests run together. */
  baseline: string[];
  baselineMs: number;
  baselineExit: number | null;
  note?: string;
}

export interface FileScore {
  file: string;
  sites: number;
  sampled: number;
  uncompilable: number;
  killed: number;
  timeout: number;
  survived: number;
  noTests: number;
  /** (killed + timeout) / (killed + timeout + survived), or null with nothing run. */
  score: number | null;
  tests: string[];
  survivors: { at: string; kind: string; original: string; replacement: string }[];
  note?: string;
}

export interface CaseScore {
  id: string;
  file: string;
  killed: number;
  ran: number;
  /** The same, counting only mutants of files the case's test file imports directly. */
  killedDirect: number;
  ranDirect: number;
  /** Source files whose mutants this case ran against. */
  sources: string[];
}

export interface Result {
  meta: Record<string, unknown>;
  totals: { files: number; mutants: number; killed: number; timeout: number; survived: number; noTests: number; uncompilable: number; score: number | null };
  files: FileScore[];
  cases: CaseScore[];
  /** Test cases that passed with no assertion counted (from the per-file timing runs). */
  noAssertions: string[];
}

/** What one run of the tests says about a mutant. */
export function classify(m: Mutant, r: RunOutcome, passing: Set<string>, base: Pick<FileRecord, "baselineExit">, tests: string[]): MutantRecord {
  const common = { ...m, type: "mutant" as const, tests, ms: Math.round(r.ms) };
  if (r.timedOut) return { ...common, status: "timeout", killers: [] };
  const seen = new Set(r.cases.map(c => c.id));
  const killers = r.cases.filter(c => c.status === "failed" && passing.has(c.id)).map(c => c.id);
  if (killers.length) return { ...common, status: "killed", killers };
  const missing = [...passing].some(id => !seen.has(id));
  if (missing || (r.exitCode !== 0 && base.baselineExit === 0)) return { ...common, status: "killed", killers: [], crash: true };
  return { ...common, status: "survived", killers: [] };
}

const short = (s: string, n = 70) => {
  const one = s.replace(/\s+/g, " ");
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

export function fold(
  records: (MutantRecord | FileRecord)[], meta: Record<string, unknown>, noAssertions: string[] = [],
  direct: (test: string, source: string) => boolean = () => false,
): Result {
  const files = new Map<string, FileScore>();
  const baselines = new Map<string, FileRecord>();
  const cases = new Map<string, { killed: Set<string>; ran: Set<string>; killedDirect: Set<string>; ranDirect: Set<string>; sources: Set<string>; file: string }>();
  const fileOf = (r: { file: string }) => {
    let f = files.get(r.file);
    if (!f) files.set(r.file, f = { file: r.file, sites: 0, sampled: 0, uncompilable: 0, killed: 0, timeout: 0, survived: 0, noTests: 0, score: null, tests: [], survivors: [] });
    return f;
  };
  for (const r of records) {
    if (r.type !== "file") continue;
    baselines.set(r.file, r);
    const f = fileOf(r);
    Object.assign(f, { sites: r.sites, sampled: r.sampled, uncompilable: r.uncompilable, tests: r.tests, note: r.note });
  }
  for (const r of records) {
    if (r.type !== "mutant") continue;
    const f = fileOf(r);
    if (r.status === "killed") f.killed++;
    else if (r.status === "timeout") f.timeout++;
    else if (r.status === "survived") f.survived++;
    else f.noTests++;
    if (r.status === "survived") f.survivors.push({ at: `${r.file}:${r.line}:${r.col}`, kind: r.kind, original: short(r.original), replacement: short(r.replacement) });
    // Per-case credit only where the cases ran to the end: not on a timeout or a crash.
    if ((r.status === "killed" && !r.crash) || r.status === "survived") {
      const killers = new Set(r.killers);
      for (const id of baselines.get(r.file)?.baseline ?? []) {
        let c = cases.get(id);
        if (!c) cases.set(id, c = { killed: new Set(), ran: new Set(), killedDirect: new Set(), ranDirect: new Set(), sources: new Set(), file: id.slice(0, id.indexOf(":")) });
        const near = direct(c.file, r.file);
        c.ran.add(r.id);
        if (near) c.ranDirect.add(r.id);
        c.sources.add(r.file);
        if (killers.has(id)) { c.killed.add(r.id); if (near) c.killedDirect.add(r.id); }
      }
    }
  }
  for (const f of files.values()) {
    const run = f.killed + f.timeout + f.survived;
    f.score = run ? (f.killed + f.timeout) / run : null;
    f.survivors.sort((a, b) => a.at.localeCompare(b.at, undefined, { numeric: true }));
  }
  const all = [...files.values()];
  const sum = (k: "killed" | "timeout" | "survived" | "noTests" | "uncompilable") => all.reduce((n, f) => n + f[k], 0);
  const killed = sum("killed"), timeout = sum("timeout"), survived = sum("survived");
  return {
    meta,
    totals: {
      files: all.length, mutants: killed + timeout + survived + sum("noTests"), killed, timeout, survived,
      noTests: sum("noTests"), uncompilable: sum("uncompilable"),
      score: killed + timeout + survived ? (killed + timeout) / (killed + timeout + survived) : null,
    },
    files: all.sort((a, b) => (a.score ?? 2) - (b.score ?? 2) || a.file.localeCompare(b.file)),
    cases: [...cases].map(([id, c]) => ({
      id, file: c.file, killed: c.killed.size, ran: c.ran.size, killedDirect: c.killedDirect.size, ranDirect: c.ranDirect.size, sources: [...c.sources].sort(),
    }))
      .sort((a, b) => a.killed - b.killed || b.ran - a.ran || a.id.localeCompare(b.id)),
    noAssertions,
  };
}

const pct = (x: number | null) => (x === null ? "  -  " : `${(x * 100).toFixed(0).padStart(3)}%`);

/** The report printed at the end of a run (and by `--report`). */
export function render(result: Result, options: { survivors?: number; minRun?: number; files?: number } = {}): string {
  const show = options.survivors ?? 5;
  const minRun = options.minRun ?? 20;
  const t = result.totals;
  const lines: string[] = [];
  lines.push(`Mutation score ${pct(t.score).trim()}: ${t.killed} killed, ${t.timeout} timed out, ${t.survived} survived, ${t.noTests} with no test, ${t.uncompilable} uncompilable skipped, over ${t.files} files.`);
  lines.push("");
  lines.push("Per source file (lowest score first): score  killed+timeout/run  file");
  const ranked = result.files.filter(f => f.score !== null);
  for (const f of ranked.slice(0, options.files ?? ranked.length)) {
    lines.push(`${pct(f.score)}  ${String(f.killed + f.timeout).padStart(3)}/${String(f.killed + f.timeout + f.survived).padEnd(3)}  ${f.file}${f.timeout ? ` (${f.timeout} by timeout)` : ""}`);
    for (const s of f.survivors.slice(0, show)) lines.push(`        ${s.at}  ${s.kind}: ${s.original}  ->  ${s.replacement}`);
    if (f.survivors.length > show) lines.push(`        ... ${f.survivors.length - show} more survivors`);
  }
  const untested = result.files.filter(f => f.score === null);
  if (untested.length) {
    lines.push("");
    lines.push(`No test reaches ${untested.length} files: ${untested.map(f => f.file).join(", ")}`);
  }
  // A case runs against the mutants of everything its file imports, most of it code the case never
  // calls; the mutants of the files its test file imports directly are the fairer count.
  const zero = result.cases.filter(c => c.killed === 0 && c.ranDirect >= minRun);
  lines.push("");
  lines.push(`Test cases that killed no mutant, with at least ${minRun} mutants of files their test imports directly run against them: ${zero.length} of ${result.cases.length}`);
  lines.push(`(${result.cases.filter(c => c.killed === 0 && c.ran >= minRun).length} killed none of at least ${minRun} counting files imported indirectly)`);
  for (const c of zero) lines.push(`  0/${c.ranDirect} direct, 0/${c.ran} in all  ${c.id}`);
  if (result.noAssertions.length) {
    lines.push("");
    lines.push(`Test cases that passed with no assertion counted: ${result.noAssertions.length}`);
    for (const id of result.noAssertions) lines.push(`  ${id}`);
  }
  return lines.join("\n");
}
