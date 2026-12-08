import { expect, test } from "bun:test";
import { parseJunit, type RunOutcome } from "./runner.ts";
import { classify, fold, type FileRecord } from "./report.ts";
import { caseName, parseLcov } from "./focus.ts";
import type { Mutant } from "./mutators.ts";

const xml = `<testsuites><testsuite name="a.test.ts" file="a.test.ts">
  <testcase name="adds &quot;one&quot;" classname="math" file="a.test.ts" line="3" assertions="2" />
  <testcase name="fails" classname="" file="a.test.ts" line="9" assertions="1"><failure message="x" /></testcase>
  <testcase name="later" classname="" file="a.test.ts" line="12" assertions="0"><skipped /></testcase>
</testsuite></testsuites>`;

test("JUnit cases: id from file, line, describe and name; status; assertions", () => {
  expect(parseJunit(xml)).toEqual([
    { id: `a.test.ts:3 math > adds "one"`, file: "a.test.ts", status: "passed", assertions: 2 },
    { id: "a.test.ts:9 fails", file: "a.test.ts", status: "failed", assertions: 1 },
    { id: "a.test.ts:12 later", file: "a.test.ts", status: "skipped", assertions: 0 },
  ]);
});

const m = (n: number): Mutant => ({ id: `s.ts:${n}`, file: "s.ts", kind: "number", line: n, col: 1, start: n, end: n + 1, original: "1", replacement: "0" });
const run = (cases: [string, "passed" | "failed"][], extra: Partial<RunOutcome> = {}): RunOutcome =>
  ({ cases: cases.map(([id, status]) => ({ id, file: "a.test.ts", status, assertions: 1 })), exitCode: 0, timedOut: false, ms: 1, ...extra });

test("classify: a failing case kills, a missing case or a new failure exit is a crash, a hang is a timeout", () => {
  const passing = new Set(["t1", "t2"]);
  const base = { baselineExit: 0 };
  expect(classify(m(1), run([["t1", "failed"], ["t2", "passed"]], { exitCode: 1 }), passing, base, []).killers).toEqual(["t1"]);
  expect(classify(m(1), run([["t1", "passed"]], { exitCode: 1 }), passing, base, [])).toMatchObject({ status: "killed", crash: true });
  expect(classify(m(1), run([], { timedOut: true }), passing, base, []).status).toBe("timeout");
  expect(classify(m(1), run([["t1", "passed"], ["t2", "passed"], ["t3", "failed"]], { exitCode: 1 }), passing, { baselineExit: 1 }, []).status).toBe("survived");
});

test("fold: file scores, survivors, and per-case kills over the mutants each case ran against", () => {
  const file: FileRecord = { type: "file", file: "s.ts", sites: 9, sampled: 3, uncompilable: 1, tests: ["a.test.ts"], baseline: ["a.test.ts:1 t1", "a.test.ts:2 t2"], baselineMs: 5, baselineExit: 0 };
  const passing = new Set(file.baseline);
  const records = [
    file,
    classify(m(1), run([["a.test.ts:1 t1", "failed"], ["a.test.ts:2 t2", "passed"]]), passing, file, file.tests),
    classify(m(2), run([["a.test.ts:1 t1", "passed"], ["a.test.ts:2 t2", "passed"]]), passing, file, file.tests),
    classify(m(3), run([], { timedOut: true }), passing, file, file.tests),
  ];
  const result = fold(records, {}, [], (test, source) => test === "a.test.ts" && source === "s.ts");
  expect(result.totals).toMatchObject({ killed: 1, timeout: 1, survived: 1, uncompilable: 1 });
  expect(result.files[0]).toMatchObject({ file: "s.ts", score: 2 / 3, survivors: [{ at: "s.ts:2:1" }] });
  expect(result.cases.map(c => [c.id, c.killed, c.ran, c.killedDirect, c.ranDirect])).toEqual([["a.test.ts:2 t2", 0, 2, 0, 2], ["a.test.ts:1 t1", 1, 2, 1, 2]]);
});

test("focus: lcov lines with hits per file, and a case's own name out of its id", () => {
  const lcov = "SF:src/a.ts\nDA:1,3\nDA:2,0\nDA:4,1\nend_of_record\nSF:src/b.ts\nDA:7,0\nend_of_record\n";
  expect(parseLcov(lcov)).toEqual(new Map([["src/a.ts", new Set([1, 4])], ["src/b.ts", new Set()]]));
  expect(caseName("a.test.ts:3 outer > adds > one")).toBe("one");
  expect(caseName("a.test.ts:9 plain name")).toBe("plain name");
});
