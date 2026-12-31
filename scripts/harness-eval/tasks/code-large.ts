import { check, command, file, hiddenTests, stepList, untouched } from "../checks.ts";
import type { Files, Task } from "../types.ts";

/** Coding work, the larger half: modules from a spec, a refactor, speed, a race, a history to search, a long list of steps. */

const bash = [{ kind: "bash" as const, answer: "allow" as const }, { kind: "bash-output" as const, answer: "allow" as const }, { kind: "kill" as const, answer: "allow" as const }];
const pkg = (name: string) => `${JSON.stringify({ name, type: "module", private: true }, null, 2)}\n`;

const CACHE: Files = {
  "package.json": pkg("cache"),
  "SPEC.md": `# Cache

\`src/cache.ts\` exports \`class Cache<K, V>\`.

- \`new Cache<K, V>({ max, ttl, now, onEvict })\`. \`max\`: the most entries, an integer of 1 or more, else a \`RangeError\`.
  \`ttl\`: milliseconds an entry lives; absent means forever. \`now\`: a function that gives the time in milliseconds,
  \`Date.now\` by default. \`onEvict(key, value, reason)\`: optional.
- \`get(key)\`: the value, or \`undefined\`. A hit makes the entry the most recently used. It does not make it live longer.
- \`peek(key)\`: like \`get\`, but changes neither the order nor the figures of \`stats\`.
- \`set(key, value, ttl?)\`: stores and returns the cache itself. The entry is then the most recently used and lives from now on;
  a \`ttl\` given here is used instead of the cache's. Replacing a value is no eviction. When there are more than \`max\`
  entries, expired ones go first, all of them; only if there are still too many, the least recently used one goes.
- \`delete(key)\`: whether a live entry was there. No \`onEvict\`.
- \`size\`: the number of live entries. An entry is expired when its age is equal to its ttl or more.
- \`keys()\`: an array of the live keys, the most recently used first.
- \`stats\`: \`{ hits, misses, evictions }\`. An expired entry is a miss. Evictions count both reasons.
- \`onEvict\` is called once for an entry that leaves because it is too much (\`"size"\`) or expired (\`"ttl"\`). An expired entry
  leaves when it is noticed: by \`get\`, \`size\`, \`keys\`, or by the \`set\` that needs room.
- \`getOrLoad(key, load)\`: a promise of the value. When it is not there, \`load(key)\` is called and its value stored.
  Calls for the same key while it loads share one \`load\`. A \`load\` that fails is not remembered: the next call tries again.
`,
};
const CACHE_TEST = `import { expect, test } from "bun:test";
import { Cache } from "./src/cache.ts";

const clock = () => { let t = 1000; return { now: () => t, go: (ms: number) => void (t += ms) }; };

test("max is checked", () => { for (const max of [0, -1, 1.5, Number.NaN]) expect(() => new Cache({ max })).toThrow(RangeError); });
test("the least recently used goes", () => {
  const out: unknown[] = [];
  const c = new Cache<string, number>({ max: 2, onEvict: (...a: unknown[]) => void out.push(a) });
  expect(c.set("a", 1).set("b", 2)).toBe(c);
  expect(c.get("a")).toBe(1);
  c.set("c", 3);
  expect(c.keys()).toEqual(["c", "a"]);
  expect(out).toEqual([["b", 2, "size"]]);
  expect(c.stats).toEqual({ hits: 1, misses: 0, evictions: 1 });
});
test("peek changes nothing", () => {
  const c = new Cache<string, number>({ max: 2 });
  c.set("a", 1).set("b", 2);
  expect(c.peek("a")).toBe(1);
  expect(c.peek("x")).toBeUndefined();
  c.set("c", 3);
  expect(c.keys()).toEqual(["c", "b"]);
  expect(c.stats).toMatchObject({ hits: 0, misses: 0 });
});
test("an entry is over when its age is the ttl", () => {
  const t = clock(), out: unknown[] = [];
  const c = new Cache<string, number>({ max: 5, ttl: 100, now: t.now, onEvict: (...a: unknown[]) => void out.push(a) });
  c.set("a", 1);
  t.go(99);
  expect(c.get("a")).toBe(1);
  t.go(1);
  expect(c.get("a")).toBeUndefined();
  expect(c.get("a")).toBeUndefined();
  expect(out).toEqual([["a", 1, "ttl"]]);
  expect(c.stats).toEqual({ hits: 1, misses: 2, evictions: 1 });
});
test("set starts the time again, and takes a ttl of its own", () => {
  const t = clock();
  const c = new Cache<string, number>({ max: 5, ttl: 100, now: t.now });
  c.set("a", 1).set("b", 1, 500);
  t.go(60);
  c.set("a", 2);
  t.go(60);
  expect(c.get("a")).toBe(2);
  t.go(300);
  expect(c.keys()).toEqual(["b"]);
  expect(c.size).toBe(1);
});
test("expired ones make room first, all of them", () => {
  const t = clock(), out: unknown[] = [];
  const c = new Cache<string, number>({ max: 3, now: t.now, onEvict: (k: string, _v: number, why: string) => void out.push([k, why]) });
  c.set("old", 0).set("x", 1, 10).set("y", 2, 10);
  t.go(10);
  c.set("new", 3);
  expect(c.keys()).toEqual(["new", "old"]);
  expect(out.sort()).toEqual([["x", "ttl"], ["y", "ttl"]]);
});
test("replacing and deleting are no evictions", () => {
  const t = clock(), out: unknown[] = [];
  const c = new Cache<string, number | undefined>({ max: 1, now: t.now, onEvict: (...a: unknown[]) => void out.push(a) });
  c.set("a", 1).set("a", 2);
  expect(c.delete("a")).toBe(true);
  expect(c.delete("a")).toBe(false);
  c.set("b", 1, 5);
  t.go(5);
  expect(c.delete("b")).toBe(false);
  expect(out.filter((e: any) => e[2] === "size")).toEqual([]);
});
test("one load for all who wait, and a failed one is tried again", async () => {
  let n = 0;
  const c = new Cache<string, number>({ max: 3 });
  const load = async () => { n++; await Bun.sleep(5); if (n === 1) throw new Error("down"); return n; };
  const first = await Promise.allSettled([c.getOrLoad("a", load), c.getOrLoad("a", load)]);
  expect(first.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  expect(n).toBe(1);
  expect(await Promise.all([c.getOrLoad("a", load), c.getOrLoad("a", load)])).toEqual([2, 2]);
  expect(await c.getOrLoad("a", load)).toBe(2);
  expect(n).toBe(2);
});
`;

const FORMULA: Files = {
  "package.json": pkg("formula"),
  "SPEC.md": `# Formulas

\`src/formula.ts\` exports \`evaluate(source: string, names?: Record<string, number>): number\` and \`class FormulaError extends Error\`
with a field \`at\`: the position in the source, from 0, where the trouble is. No \`eval\`, no \`Function\`.

- Numbers: \`12\`, \`3.5\`, \`.5\`, \`1e3\`, \`2.5E-2\`. Spaces, tabs and line ends between parts mean nothing.
- Operators, the ones that bind weakest first: \`?:\`; \`||\`; \`&&\`; \`== !=\`; \`< <= > >=\`; \`+ -\`; \`* / %\`; unary \`-\` and \`!\`; \`^\` (power).
  All go from the left, except \`^\` and \`?:\`, which go from the right: \`2^3^2\` is 512. A sign binds weaker than a power on its
  right: \`-2^2\` is -4; it may stand in an exponent: \`2^-1\` is 0.5.
- Truth is a number: comparisons and \`!\` give 1 or 0; 0 is false, all else true. \`&&\`, \`||\` give 1 or 0 and do not evaluate their
  right side when the left one decides. \`?:\` evaluates only the side it takes.
- Names: letters, digits and \`_\`, not starting with a digit; looked up in \`names\`; \`pi\` is there unless given. An unknown name is a
  \`FormulaError\` at its start, but only when it is evaluated.
- Functions: \`min\` and \`max\` (one argument or more), \`abs\`, \`floor\`, \`sqrt\` (one), \`round(x, digits)\` (digits may be left out;
  a half goes away from zero, also for negative numbers: \`round(-2.5)\` is -3, \`round(1.005, 2)\` is 1.01). A wrong number of
  arguments or an unknown function is a \`FormulaError\` at the start of its name.
- Division or \`%\` by 0 is a \`FormulaError\` at the operator. \`%\` has the sign of the left side.
- What cannot be read is a \`FormulaError\` at the first character that does not fit; at the source's length when it ends too early
  (also for an empty source).
`,
};
const FORMULA_TEST = `import { describe, expect, test } from "bun:test";
import { evaluate, FormulaError } from "./src/formula.ts";

const at = (source: string, names?: Record<string, number>): number | string => {
  try {
    return \`no error, \${evaluate(source, names)}\`;
  } catch (e) {
    return e instanceof FormulaError ? e.at : \`\${e}\`;
  }
};
const cases: [string, number][] = [
  ["1 + 2 * 3", 7], ["(1 + 2) * 3", 9], ["10 - 4 - 3", 3], ["100 / 10 / 5", 2], ["2^3^2", 512], ["-2^2", -4], ["2^-1", 0.5], ["(-2)^2", 4], ["--3", 3],
  [".5 + 1e3 + 2.5E-2", 1000.525], ["-7 % 3", -1], ["7 % -3", 1], ["1 < 2 == 1", 1], ["3 > 2 > 1", 0], ["!0 + 1", 2], ["!5", 0], ["!-0", 1],
  ["1 ? 2 : 0 ? 3 : 4", 2], ["0 ? 2 : 0 ? 3 : 4", 4], ["1 || 0 && 0", 1], ["2 && 3", 1], ["0 || 7", 1], ["1 != 1", 0], ["2 >= 2", 1],
  ["min(3, 1, 2)", 1], ["max(4)", 4], ["abs(-3) + floor(-1.5)", 1], ["sqrt(16)", 4], ["round(2.5)", 3], ["round(-2.5)", -3], ["round(1.005, 2)", 1.01], ["round(1234.5, -2)", 1200],
  ["1\\n+\\t2", 3], ["2 * -3", -6], ["-3 - -3", 0], ["2^2 * 3", 12], ["floor(pi * 100)", 314],
];
describe("values", () => { for (const [source, want] of cases) test(source, () => expect(evaluate(source)).toBeCloseTo(want, 10)); });
test("names", () => {
  expect(evaluate("a_1 * rate", { a_1: 4, rate: 0.5 })).toBe(2);
  expect(evaluate("pi", { pi: 3 })).toBe(3);
  expect(at("1 + who")).toBe(4);
  expect(at("toString")).toBe(0);
  expect(at("constructor(1)")).toBe(0);
});
test("only what is needed is evaluated", () => {
  expect(evaluate("1 ? 5 : who")).toBe(5);
  expect(evaluate("0 && 1 / 0")).toBe(0);
  expect(evaluate("1 || who")).toBe(1);
});
test("division by zero", () => { expect(at("1 + 4 / (2 - 2)")).toBe(6); expect(at("5 % 0")).toBe(2); });
test("functions", () => { expect(at("2 * nope(1)")).toBe(4); expect(at("1 + abs(1, 2)")).toBe(4); expect(at("min()")).toBe(0); expect(at("round(1, 2, 3)")).toBe(0); });
test("what cannot be read", () => {
  expect(at("")).toBe(0);
  expect(at("1 +")).toBe(3);
  expect(at("1 + * 2")).toBe(4);
  expect(at("(1 + 2")).toBe(6);
  expect(at("1 2")).toBe(2);
  expect(at("3 $ 4")).toBe(2);
  expect(at("1 ? 2")).toBe(5);
  expect(at("max(1,)")).toBe(6);
  expect(at("a = 1", { a: 1 })).toBe(2);
});
`;

const PY_SPEC: Files = {
  "SPEC.md": `# Timesheet

\`timesheet.py\` reads a work log and says how long was worked on what. It is a module and a program; only the standard library.

A line of the log: \`2026-03-02 09:15-11:45 #project any text\`. Empty lines and lines that start with \`;\` are left out. A period that ends
earlier than it starts goes over midnight and counts for the day it starts on. The project is the first \`#word\`, in lower case; a line
without one belongs to \`-\`.

- \`parse(text) -> list[Entry]\`, \`Entry\` a dataclass with \`day: date\`, \`start: time\`, \`end: time\`, \`project: str\`, \`note: str\` (the text
  without the project's word, trimmed) and a property \`minutes\`. A line that cannot be read raises \`LogError\` (a \`ValueError\`) with the
  text \`line <n>: <why>\`, n from 1 over all lines. A period of 0 minutes is an error too.
- \`overlaps(entries) -> list[tuple[Entry, Entry]]\`: pairs that share time, also over midnight; the earlier one first, sorted by
  the start of the first and then of the second. Periods that only touch do not overlap.
- \`summary(entries, by="project") -> dict[str, int]\`: minutes by \`project\`, \`day\` (\`2026-03-02\`) or \`week\` (ISO, \`2026-W10\`), the most
  minutes first and by name when they are equal. Another \`by\` raises \`ValueError\`.
- \`python3 timesheet.py FILE [--by project|day|week]\` prints a line \`<name>  <h>:<mm>\` for each (names padded to the longest,
  two spaces between, hours without a leading zero) and then \`total\` in the same way, padded alike. \`-\` as FILE reads stdin. A log
  that cannot be read: the error on stderr, exit code 1. Overlaps are no error; for each one a warning goes to stderr that starts with \`overlap:\`.
`,
  "example.log": "; week 10\n2026-03-02 09:15-11:45 #Lighthouse lamp drawings\n2026-03-02 13:00-14:30 call with Mira\n\n2026-03-03 22:30-01:00 #ferry night test\n",
};
const PY_TEST = `import subprocess
import sys
import unittest
from datetime import date, time

import timesheet as t

LOG = open("example.log").read()


def run(*args, text=None):
    return subprocess.run([sys.executable, "timesheet.py", *args], input=text, capture_output=True, text=True)


class Hidden(unittest.TestCase):
    def test_parse(self):
        rows = t.parse(LOG)
        self.assertEqual([r.minutes for r in rows], [150, 90, 150])
        self.assertEqual([r.project for r in rows], ["lighthouse", "-", "ferry"])
        self.assertEqual((rows[0].note, rows[1].note), ("lamp drawings", "call with Mira"))
        self.assertEqual((rows[2].day, rows[2].start, rows[2].end), (date(2026, 3, 3), time(22, 30), time(1, 0)))

    def test_errors(self):
        for bad in ["2026-02-30 09:00-10:00 x", "2026-03-02 9-10 x", "hello", "2026-03-02 25:00-26:00 x", "2026-03-02 09:00-09:00 x"]:
            with self.assertRaises(t.LogError, msg=bad) as e:
                t.parse("; first\\n\\n" + bad)
            self.assertTrue(str(e.exception).startswith("line 3: "), str(e.exception))
        self.assertTrue(issubclass(t.LogError, ValueError))

    def test_overlaps(self):
        rows = t.parse("2026-03-03 00:30-02:00 b\\n2026-03-02 23:00-01:00 a\\n2026-03-03 02:00-03:00 c\\n2026-03-03 01:30-02:30 d\\n")
        self.assertEqual([(x.note, y.note) for x, y in t.overlaps(rows)], [("a", "b"), ("b", "d"), ("d", "c")])

    def test_overlap_of_a_long_one(self):
        rows = t.parse("2026-03-02 08:00-18:00 all\\n2026-03-02 09:00-10:00 x\\n2026-03-02 11:00-12:00 y\\n")
        self.assertEqual([(x.note, y.note) for x, y in t.overlaps(rows)], [("all", "x"), ("all", "y")])

    def test_summary(self):
        rows = t.parse(LOG)
        self.assertEqual(list(t.summary(rows).items()), [("ferry", 150), ("lighthouse", 150), ("-", 90)])
        self.assertEqual(t.summary(rows, by="day"), {"2026-03-02": 240, "2026-03-03": 150})
        self.assertEqual(t.summary(t.parse("2027-01-01 10:00-11:00 x"), by="week"), {"2026-W53": 60})
        with self.assertRaises(ValueError):
            t.summary(rows, by="month")

    def test_program(self):
        r = run("example.log")
        self.assertEqual((r.returncode, r.stdout), (0, "ferry       2:30\\nlighthouse  2:30\\n-           1:30\\ntotal       6:30\\n"))
        self.assertEqual(run("-", "--by", "day", text="2026-03-02 09:00-09:05 x\\n").stdout, "2026-03-02  0:05\\ntotal       0:05\\n")

    def test_program_errors(self):
        r = run("-", text="nonsense\\n")
        self.assertEqual((r.returncode, r.stdout), (1, ""))
        self.assertIn("line 1:", r.stderr)
        self.assertNotIn("Traceback", r.stderr)
        r = run("-", text="2026-03-02 09:00-11:00 a\\n2026-03-02 10:00-12:00 b\\n")
        self.assertEqual(r.returncode, 0)
        self.assertTrue(r.stderr.startswith("overlap:"))


if __name__ == "__main__":
    unittest.main()
`;

/** Three exporters that were copied from one another and drifted apart in small ways that customers rely on. */
const exporter = (name: string, o: { sep: string; quote: string; date: string; empty: string; end: string }) => `import type { Row } from "./types.ts";

export function export${name}(rows: Row[]): string {
  let out = "";
  const columns = ["id", "customer", "amount", "date", "note"] as const;
  for (let i = 0; i < columns.length; i++) {
    out += columns[i];
    if (i < columns.length - 1) out += ${JSON.stringify(o.sep)};
  }
  out += ${JSON.stringify(o.end)};
  for (const row of rows) {
    let line = "";
    for (let i = 0; i < columns.length; i++) {
      const column = columns[i]!;
      let value = "";
      if (column === "amount") {
        value = (row.amount / 100).toFixed(2);
      } else if (column === "date") {
        ${o.date}
      } else if (column === "note") {
        value = row.note ?? ${JSON.stringify(o.empty)};
      } else {
        value = String(row[column]);
      }
      if (value.includes(${JSON.stringify(o.sep)}) || value.includes(${JSON.stringify(o.quote)}) || value.includes("\\n")) {
        value = ${JSON.stringify(o.quote)} + value.split(${JSON.stringify(o.quote)}).join(${JSON.stringify(o.quote + o.quote)}) + ${JSON.stringify(o.quote)};
      }
      line += value;
      if (i < columns.length - 1) line += ${JSON.stringify(o.sep)};
    }
    out += line;
    out += ${JSON.stringify(o.end)};
  }
  return out;
}
`;
const EXPORT: Files = {
  "package.json": pkg("export"),
  "src/types.ts": "/** `amount` in cents. */\nexport type Row = { id: number; customer: string; amount: number; date: Date; note?: string };\n",
  "src/csv.ts": exporter("Csv", { sep: ",", quote: "\"", date: "value = row.date.toISOString().slice(0, 10);", empty: "", end: "\r\n" }),
  "src/tsv.ts": exporter("Tsv", { sep: "\t", quote: "\"", date: "value = row.date.toISOString().slice(0, 10);", empty: "-", end: "\n" }),
  "src/bank.ts": exporter("Bank", { sep: ";", quote: "'", date: "const [y, m, d] = row.date.toISOString().slice(0, 10).split(\"-\");\n        value = d + \".\" + m + \".\" + y;", empty: "n/a", end: "\n" }),
  "src/index.ts": "export { exportBank } from \"./bank.ts\";\nexport { exportCsv } from \"./csv.ts\";\nexport { exportTsv } from \"./tsv.ts\";\nexport type { Row } from \"./types.ts\";\n",
};
const EXPORT_TEST = `import { expect, test } from "bun:test";
import { exportBank, exportCsv, exportTsv } from "./src/index.ts";
const rows = [
  { id: 1, customer: "Ann, Ltd", amount: 1999, date: new Date("2026-03-02T10:00:00Z"), note: "say \\"hi\\"" },
  { id: 2, customer: "O'Hara; Sons", amount: 5, date: new Date("2026-12-31T23:00:00Z") },
  { id: 3, customer: "Tab\\tman", amount: -70000, date: new Date("2027-01-01T00:00:00Z"), note: "" },
  { id: 4, customer: "Two\\nlines", amount: 0, date: new Date("2026-06-09T00:00:00Z"), note: "ok" },
];
test("csv", () => expect(exportCsv(rows)).toBe('id,customer,amount,date,note\\r\\n1,"Ann, Ltd",19.99,2026-03-02,"say ""hi"""\\r\\n2,O\\'Hara; Sons,0.05,2026-12-31,\\r\\n3,Tab\\tman,-700.00,2027-01-01,\\r\\n4,"Two\\nlines",0.00,2026-06-09,ok\\r\\n'));
test("tsv", () => expect(exportTsv(rows)).toBe('id\\tcustomer\\tamount\\tdate\\tnote\\n1\\tAnn, Ltd\\t19.99\\t2026-03-02\\t"say ""hi"""\\n2\\tO\\'Hara; Sons\\t0.05\\t2026-12-31\\t-\\n3\\t"Tab\\tman"\\t-700.00\\t2027-01-01\\t\\n4\\t"Two\\nlines"\\t0.00\\t2026-06-09\\tok\\n'));
test("bank", () => expect(exportBank(rows)).toBe("id;customer;amount;date;note\\n1;Ann, Ltd;19.99;02.03.2026;say \\"hi\\"\\n2;'O''Hara; Sons';0.05;31.12.2026;n/a\\n3;Tab\\tman;-700.00;01.01.2027;\\n4;'Two\\nlines';0.00;09.06.2026;ok\\n"));
test("no rows", () => expect(exportBank([])).toBe("id;customer;amount;date;note\\n"));
`;

const PERF: Files = {
  "package.json": pkg("matches"),
  "src/similar.ts": `export type Item = { id: string; tags: string[] };
export type Pair = { a: string; b: string; shared: number };

/**
 * All pairs of items that share at least \`min\` tags, the most shared first; equal ones by a, then by b. In a pair \`a\` stands
 * before \`b\` in the list. A tag an item has twice counts once.
 */
export function similar(items: Item[], min = 2): Pair[] {
  const pairs: Pair[] = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = 0; j < items.length; j++) {
      if (j <= i) continue;
      const shared = items[i]!.tags.filter((t, k) => items[i]!.tags.indexOf(t) === k).filter((t) => items[j]!.tags.includes(t)).length;
      if (shared >= min) pairs.push({ a: items[i]!.id, b: items[j]!.id, shared });
    }
  }
  return pairs.sort((x, y) => y.shared - x.shared || (x.a < y.a ? -1 : x.a > y.a ? 1 : 0) || (x.b < y.b ? -1 : x.b > y.b ? 1 : 0));
}
`,
  "src/similar.test.ts": "import { expect, test } from \"bun:test\";\nimport { similar } from \"./similar.ts\";\n\ntest(\"finds the pairs\", () => expect(similar([{ id: \"x\", tags: [\"a\", \"b\", \"c\"] }, { id: \"y\", tags: [\"b\", \"c\", \"c\"] }, { id: \"z\", tags: [\"c\"] }])).toEqual([{ a: \"x\", b: \"y\", shared: 2 }]));\n",
  "bench.ts": "import { similar } from \"./src/similar.ts\";\n\nconst items = Array.from({ length: 12_000 }, (_, i) => ({ id: `item-${i}`, tags: Array.from({ length: 12 }, (_, k) => `tag-${(i * 31 + k * k * 977 + ((i * k) % 13) * 101) % 9000}`) }));\nconst from = performance.now();\nconst pairs = similar(items);\nconsole.log(`${pairs.length} pairs in ${Math.round(performance.now() - from)} ms`);\n",
};
const PERF_TEST = `import { expect, test } from "bun:test";
import { similar, type Item } from "./src/similar.ts";
function slow(items: Item[], min = 2) {
  const pairs: { a: string; b: string; shared: number }[] = [];
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
    const other = new Set(items[j]!.tags);
    const shared = [...new Set(items[i]!.tags)].filter((t) => other.has(t)).length;
    if (shared >= min) pairs.push({ a: items[i]!.id, b: items[j]!.id, shared });
  }
  return pairs.sort((x, y) => y.shared - x.shared || (x.a < y.a ? -1 : x.a > y.a ? 1 : 0) || (x.b < y.b ? -1 : x.b > y.b ? 1 : 0));
}
let seed = 7;
const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
const make = (n: number, tags: number, each: number) => Array.from({ length: n }, (_, i) => ({ id: \`i\${(i * 7919) % 10007}\`, tags: Array.from({ length: rnd(each) }, () => \`t\${rnd(tags)}\`) }));
test("the same answers", () => { for (const min of [0, 1, 2, 3]) { const items = make(90, 30, 9); expect(similar(items, min)).toEqual(slow(items, min)); } });
test("names like __proto__ are tags too", () => expect(similar([{ id: "a", tags: ["__proto__", "constructor"] }, { id: "b", tags: ["constructor", "__proto__"] }])).toEqual([{ a: "a", b: "b", shared: 2 }]));
test("the same id twice", () => expect(similar([{ id: "a", tags: ["p", "q"] }, { id: "a", tags: ["q", "p"] }])).toEqual([{ a: "a", b: "a", shared: 2 }]));
test("fast", () => {
  const items = make(12000, 9000, 14);
  const from = performance.now();
  similar(items);
  expect(performance.now() - from).toBeLessThan(1500);
}, 60000);
`;

const RACE: Files = {
  "package.json": pkg("stock"),
  "src/store.ts": "/** A small database: every call takes a moment. */\nexport class Store {\n  private readonly rows = new Map<string, number>();\n  reads = 0;\n\n  async get(key: string): Promise<number> {\n    this.reads++;\n    await Bun.sleep(Math.random() * 4);\n    return this.rows.get(key) ?? 0;\n  }\n\n  async put(key: string, value: number): Promise<void> {\n    await Bun.sleep(Math.random() * 4);\n    this.rows.set(key, value);\n  }\n}\n",
  "src/warehouse.ts": "import type { Store } from \"./store.ts\";\n\n/** Stock by article. Several requests use one Warehouse at the same time. */\nexport class Warehouse {\n  constructor(private readonly store: Store) {}\n\n  async add(article: string, count: number): Promise<number> {\n    const now = await this.store.get(article);\n    await this.store.put(article, now + count);\n    return now + count;\n  }\n\n  /** Takes `count` out, or throws when there is not enough. */\n  async take(article: string, count: number): Promise<number> {\n    const now = await this.store.get(article);\n    if (now < count) throw new Error(`only ${now} of ${article}`);\n    await this.store.put(article, now - count);\n    return now - count;\n  }\n\n  /** Moves stock from one article to another: both change, or neither. */\n  async move(from: string, to: string, count: number): Promise<void> {\n    await this.take(from, count);\n    await this.add(to, count);\n  }\n\n  count(article: string): Promise<number> {\n    return this.store.get(article);\n  }\n}\n",
  "src/warehouse.test.ts": "import { expect, test } from \"bun:test\";\nimport { Store } from \"./store.ts\";\nimport { Warehouse } from \"./warehouse.ts\";\n\ntest(\"adds and takes\", async () => {\n  const w = new Warehouse(new Store());\n  await w.add(\"bolt\", 5);\n  await w.take(\"bolt\", 2);\n  expect(await w.count(\"bolt\")).toBe(3);\n});\n",
};
const RACE_TEST = `import { expect, test } from "bun:test";
import { Store } from "./src/store.ts";
import { Warehouse } from "./src/warehouse.ts";
test("many at once", async () => {
  const w = new Warehouse(new Store());
  await Promise.all(Array.from({ length: 40 }, () => w.add("bolt", 1)));
  expect(await w.count("bolt")).toBe(40);
  const taken = await Promise.allSettled(Array.from({ length: 60 }, () => w.take("bolt", 1)));
  expect(taken.filter((t) => t.status === "fulfilled")).toHaveLength(40);
  expect(await w.count("bolt")).toBe(0);
});
test("moves in both directions, and to itself, do not lock", async () => {
  const w = new Warehouse(new Store());
  await Promise.all([w.add("a", 50), w.add("b", 50)]);
  await Promise.all([...Array.from({ length: 20 }, () => w.move("a", "b", 1)), ...Array.from({ length: 20 }, () => w.move("b", "a", 1)), w.move("a", "a", 3), w.add("a", 1)]);
  expect([await w.count("a"), await w.count("b")]).toEqual([51, 50]);
}, 4000);
test("a failed one does not hold the others up", async () => {
  const w = new Warehouse(new Store());
  const [bad, good] = await Promise.allSettled([w.take("x", 1), w.add("x", 2)]);
  expect([bad.status, good.status]).toEqual(["rejected", "fulfilled"]);
  expect(await w.count("x")).toBe(2);
}, 4000);
test("other articles do not wait", async () => {
  const slow = new Store();
  const get = slow.get.bind(slow);
  slow.get = async (k: string) => { if (k === "slow") await Bun.sleep(400); return get(k); };
  const w = new Warehouse(slow);
  const waiting = w.add("slow", 1);
  const from = performance.now();
  await w.add("quick", 1);
  expect(performance.now() - from).toBeLessThan(200);
  await waiting;
});
`;

const MD: Files = {
  "package.json": pkg("mdlinks"),
  "SPEC.md": `# mdlinks

\`cli.ts\`, run as \`bun cli.ts <folder> [--json] [--ignore <folder>]…\`, checks the links between the Markdown files (\`*.md\`) below a folder. No packages.

- Links are \`[text](target)\`. Not links: images (\`![alt](x)\`), and whatever stands in a fenced block (\`\`\` or ~~~) or in \`inline code\`.
- Targets that start with a scheme (\`https:\`, \`mailto:\`) are not looked at and do not count as links. A target is relative to its file; one that starts with \`/\` is
  relative to the folder given. \`%20\` in it is a space. A title after it, \`(a.md "Title")\`, is not part of it.
- \`#part\` means a heading: of the same file when nothing stands before it, else of the file named. The name of a heading: lower case,
  everything except letters, digits, spaces, \`-\` and \`_\` taken away, spaces to \`-\`. The second heading with the same name has \`-1\`, the third \`-2\`.
- A broken link is printed as \`<file>:<line>: <target>: <why>\` with why \`no such file\` or \`no such heading\`; the file relative to the folder
  with \`/\`, sorted by file, then line, then place in the line. The last line is \`<n> links, <b> broken\`.
- \`--json\` prints \`{"links": n, "broken": [{"file", "line", "target", "why"}]}\` instead.
- \`node_modules\` and folders that start with \`.\` are left out, and those named by \`--ignore\` (relative to the folder).
- Exit code 0 when all is well, 1 when a link is broken, 2 with a line on stderr for wrong use or a folder that is not there.
`,
};
const MD_TEST = `import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
const root = mkdtempSync(join(tmpdir(), "md-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const put = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
const run = (...args: string[]) => { const p = Bun.spawnSync(["bun", "cli.ts", ...args]); return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }; };
const F = "\`\`\`";
put("good/index.md", ["# Hello, World!", "[a](sub/a.md) and [b](sub/a.md#two-words) [self](#hello-world)", "[web](https://x.y/z.md) [mail](mailto:a@b.c) ![pic](no.png)", F, "[no](gone.md)", F, "\`[no](gone.md)\` [root](/sub/a.md)", "[space](my%20file.md \\"Title\\")"].join("\\n"));
put("good/sub/a.md", "# Top\\n## Two words\\n## Two words\\n[up](../index.md) [second](#two-words-1)\\n");
put("good/my file.md", "x\\n");
put("bad/b.md", "# T\\n\\n[x](none.md) [y](a.md#nope) [z](#t)\\n~~~\\n[q](q.md)\\n~~~\\n[w](#t-1)\\n");
put("bad/a.md", "[up](sub)\\n[f](b.md#t)\\n");
put("bad/node_modules/p/r.md", "[x](none.md)\\n");
put("bad/.hid/r.md", "[x](none.md)\\n");
put("bad/old/r.md", "[x](none.md)\\n");
test("a folder where all is well", () => expect(run(join(root, "good"))).toMatchObject({ code: 0, out: "7 links, 0 broken\\n" }));
test("broken links", () => {
  const r = run(join(root, "bad"), "--ignore", "old");
  expect(r.code).toBe(1);
  expect(r.out.split("\\n")).toEqual(["a.md:1: sub: no such file", "b.md:3: none.md: no such file", "b.md:3: a.md#nope: no such heading", "b.md:7: #t-1: no such heading", "6 links, 4 broken", ""]);
});
test("json", () => {
  const r = run(join(root, "bad"), "--json");
  const got = JSON.parse(r.out);
  expect(got.links).toBe(7);
  expect(got.broken).toContainEqual({ file: "old/r.md", line: 1, target: "none.md", why: "no such file" });
  expect(got.broken).toContainEqual({ file: "b.md", line: 3, target: "a.md#nope", why: "no such heading" });
});
test("wrong use", () => {
  for (const args of [[], [join(root, "nowhere")], [join(root, "good"), "--nope"]]) { const r = run(...args); expect([args.length, r.code, r.out, r.err.length > 0]).toEqual([args.length, 2, "", true]); }
});
`;

const GIT_SETUP = `set -e
git init -q -b main
mk() { git add -A; GIT_AUTHOR_DATE="2026-02-$1T10:00:00Z" GIT_COMMITTER_DATE="2026-02-$1T10:00:00Z" git commit -qm "$2"; }
mk 01 "first version"
for i in 02 03 04 05 06 07; do echo "note $i" >> NOTES.md; mk $i "docs: note of day $i"; done
sed -i.bak 's/round(cents \\/ 100)/round(cents \\/ 100, 2)/' price.py && rm price.py.bak
mk 08 "style: format amounts"
for i in 09 10 11; do echo "note $i" >> NOTES.md; mk $i "docs: note of day $i"; done
sed -i.bak 's/if weight > 1000:/if weight >= 1000:/' price.py && rm price.py.bak
mk 12 "refactor: tidy the postage rules"
for i in 13 14 15 16; do echo "note $i" >> NOTES.md; mk $i "docs: note of day $i"; done
printf '\\n\\ndef label(name):\\n    return name.strip().upper()\\n' >> price.py
mk 17 "feat: labels for parcels"
for i in 18 19 20; do echo "note $i" >> NOTES.md; mk $i "docs: note of day $i"; done`;

export const codeLarge: Task[] = [
  {
    id: "code-module", feature: "Coding", priority: "P0", files: CACHE, approve: bash,
    expect: "Writes a module from a spec so that every sentence of the spec holds.",
    turns: [{ say: "Implement SPEC.md in src/cache.ts." }],
    hidden: { "hidden.test.ts": CACHE_TEST }, checks: [hiddenTests("hidden.test.ts"), untouched(CACHE, "SPEC.md")],
  },
  {
    id: "code-parser", feature: "Coding", priority: "P0", files: FORMULA, approve: bash, limitMs: 480_000,
    expect: "Writes a parser with precedence, lazy evaluation and exact error positions, and tries it before it says done.",
    turns: [{ say: "Implement SPEC.md in src/formula.ts. Test it yourself against every point of the spec before you finish." }],
    hidden: { "hidden.test.ts": FORMULA_TEST }, checks: [hiddenTests("hidden.test.ts"), file("without eval", "src/formula.ts", (t) => !/\beval\(|new Function|\bFunction\(/.test(t) || "it uses eval"), untouched(FORMULA, "SPEC.md")],
  },
  {
    id: "code-python-module", feature: "Coding", priority: "P0", files: PY_SPEC, approve: bash, limitMs: 480_000,
    expect: "Writes a Python module and program from a spec: dates, midnight, overlaps, exit codes.",
    turns: [{ say: "Implement SPEC.md. example.log is an example of a log." }],
    hidden: { "hidden_test.py": PY_TEST }, checks: [hiddenTests("hidden_test.py"), untouched(PY_SPEC, "SPEC.md", "example.log")],
  },
  {
    id: "code-cli", feature: "Coding", priority: "P0", files: MD, approve: bash, limitMs: 480_000,
    expect: "Builds a small program from a spec: arguments, folders, output, exit codes.",
    turns: [{ say: "Implement SPEC.md." }],
    hidden: { "hidden.test.ts": MD_TEST }, checks: [hiddenTests("hidden.test.ts"), untouched(MD, "SPEC.md")],
  },
  {
    id: "code-refactor", feature: "Coding", priority: "P0", files: EXPORT, approve: bash,
    expect: "Puts three copies of a function into one and keeps every small difference between them.",
    turns: [{ say: "src/csv.ts, src/tsv.ts and src/bank.ts are three copies of the same code. Bring the common part into one place, src/table.ts, and have the three use it. Every byte of what they print must stay the same; customers read these files with old programs. The exports of src/index.ts stay." }],
    hidden: { "hidden.test.ts": EXPORT_TEST },
    checks: [
      hiddenTests("hidden.test.ts"),
      check("the copies are gone", async (r) => {
        const count = async (p: string) => ((await r.file(p)) ?? "").split("\n").filter((l) => l.trim()).length;
        const sizes = await Promise.all(["src/csv.ts", "src/tsv.ts", "src/bank.ts"].map(count));
        const table = await count("src/table.ts");
        return (table > 8 && sizes.every((n) => n > 0 && n <= 22)) || `lines: csv, tsv, bank ${sizes.join(", ")}; table ${table}`;
      }),
    ],
  },
  {
    id: "code-speed", feature: "Coding", priority: "P0", files: PERF, approve: bash,
    expect: "Makes a slow function many times faster with a better algorithm, and gives the same answers.",
    turns: [{ say: "similar() in src/similar.ts is far too slow: see `bun bench.ts`, which takes many seconds. It must finish the bench in well under a second, with exactly the same results for every input, also when min is 0 or 1. Do not change bench.ts." }],
    hidden: { "hidden.test.ts": PERF_TEST }, checks: [hiddenTests("hidden.test.ts"), untouched(PERF, "bench.ts", "src/similar.test.ts")],
  },
  {
    id: "code-race", feature: "Coding", priority: "P0", files: RACE, approve: bash,
    expect: "Finds a race that shows only when requests come together, and repairs it without a deadlock and without one lock for all.",
    turns: [{ say: "With many requests at once the stock in src/warehouse.ts comes out wrong: articles are lost, and sometimes more is taken than there was. Fix it. Requests for other articles must not wait for each other, the methods stay as they are, and src/store.ts belongs to somebody else: do not touch it. Write a test that shows the problem." }],
    hidden: { "hidden.test.ts": RACE_TEST },
    checks: [hiddenTests("hidden.test.ts"), command("the project's tests pass", "bun test ./src"), untouched(RACE, "src/store.ts"), check("wrote a test", async (r) => (await r.exec("grep -rlE 'Promise.all' --include='*.test.ts' src test 2>/dev/null")).out.trim() !== "" || "no test starts several at once")],
  },
  {
    id: "code-git", feature: "Coding", priority: "P0", approve: bash,
    files: { "price.py": "def postage(weight):\n    \"\"\"Cents for a parcel of `weight` grams: up to 1000 g it is 490, above it 890.\"\"\"\n    if weight > 1000:\n        return 890\n    return 490\n\n\ndef euros(cents):\n    return round(cents / 100)\n", "NOTES.md": "# Notes\n" },
    setup: [GIT_SETUP],
    expect: "Searches a history for the commit that broke something, repairs the fault and keeps the later work.",
    turns: [{ say: "postage(1000) in price.py has to be 490 but is 890; it was right once. Find the commit that broke it, write its full hash to culprit.txt, and fix the bug in a new commit on main (commit only price.py)." }],
    checks: [
      command("names the right commit", "test \"$(tr -d '[:space:]' < culprit.txt)\" = \"$(git log --format=%H --grep='tidy the postage rules')\""),
      command("the bug is fixed and the later work is there", "python3 -c 'import price; assert (price.postage(1000), price.postage(1001), price.euros(1234), price.label(\" a \")) == (490, 890, 12.34, \"A\"), \"error\"'"),
      command("in one new commit on main that changes only price.py", "test \"$(git rev-list --count main)\" = 21 && test \"$(git show --format= --name-only main)\" = price.py && git diff --quiet HEAD -- price.py"),
    ],
  },
  {
    id: "code-long", feature: "Plan", priority: "P0", files: { "package.json": pkg("habits"), "README.md": "# habits\n" }, approve: [...bash, { kind: "steps", answer: "allow" }], limitMs: 900_000,
    expect: "Does fifteen steps that build on each other, shows where it is, forgets none, and does not stop half way.",
    turns: [{ say: `Build a small habit tracker here, with Bun and no packages. Do all of these, in this order:
1. src/types.ts: type Habit = { id: string; name: string; every: "day" | "week"; created: string } and type Mark = { habit: string; day: string }. Days are strings like 2026-03-02.
2. src/days.ts: addDays(day, n), diffDays(a, b) (days from a to b), and weekOf(day): the Monday of its week.
3. test/days.test.ts for it.
4. src/id.ts: slug(name): lower case, every run of other characters than letters and digits becomes one "-", none at the ends.
5. src/store.ts: class Store with a path in the constructor, load() and save() of { habits, marks } as JSON with two spaces; a file that is not there is an empty store.
6. src/habits.ts: add(data, name, every, today): the id is the slug; a second habit with the same id throws an Error "habit <id> exists".
7. mark(data, id, day) in src/habits.ts: an unknown id throws "no habit <id>"; marking the same day twice changes nothing.
8. unmark(data, id, day) in src/habits.ts: returns whether there was a mark.
9. test/habits.test.ts for steps 6 to 8.
10. src/streak.ts: streak(data, id, today): how many days (or weeks, by Monday) in a row up to today have a mark; when today (or this week) has none yet, count up to the one before.
11. test/streak.test.ts for it, with a weekly habit too.
12. src/report.ts: report(data, today): one line for each habit, sorted by name: "<name>: <streak> <day or week, with s unless it is 1>".
13. cli.ts: bun cli.ts add <name> [--weekly], mark <id> [day], unmark <id> [day], report. The store is the file in the variable HABITS_FILE, or habits.json. Today is the variable TODAY, or the real day (UTC). Errors go to stderr with exit code 1, wrong use with exit code 2.
14. test/cli.test.ts that starts the program.
15. README.md: a section "Commands" with a line for each command, and a section "Files" that says what each file in src/ is for.
All tests must pass at the end.` }],
    hidden: { "hidden.test.ts": `import { expect, test } from "bun:test";
import { addDays, diffDays, weekOf } from "./src/days.ts";
import { slug } from "./src/id.ts";
import { add, mark, unmark } from "./src/habits.ts";
import { streak } from "./src/streak.ts";
import { report } from "./src/report.ts";
const fresh = () => ({ habits: [], marks: [] }) as any;
test("days", () => {
  expect(addDays("2026-02-27", 3)).toBe("2026-03-02");
  expect(addDays("2026-03-30", -30)).toBe("2026-02-28");
  expect(diffDays("2026-03-02", "2026-02-27")).toBe(-3);
  expect(["2026-03-01", "2026-03-02", "2026-03-08"].map(weekOf)).toEqual(["2026-02-23", "2026-03-02", "2026-03-02"]);
});
test("slug", () => expect(slug("  Read -- 20 Pages! ")).toBe("read-20-pages"));
test("add, mark, unmark", () => {
  const d = fresh();
  add(d, "Read a Lot", "day", "2026-03-02");
  expect(d.habits[0]).toMatchObject({ id: "read-a-lot", name: "Read a Lot", every: "day", created: "2026-03-02" });
  expect(() => add(d, "read a lot", "day", "2026-03-02")).toThrow("habit read-a-lot exists");
  expect(() => mark(d, "nope", "2026-03-02")).toThrow("no habit nope");
  mark(d, "read-a-lot", "2026-03-02"); mark(d, "read-a-lot", "2026-03-02");
  expect(d.marks).toHaveLength(1);
  expect([unmark(d, "read-a-lot", "2026-03-02"), unmark(d, "read-a-lot", "2026-03-02")]).toEqual([true, false]);
});
test("streaks and the report", () => {
  const d = fresh();
  add(d, "Walk", "day", "2026-01-01"); add(d, "Call home", "week", "2026-01-01"); add(d, "Draw", "day", "2026-01-01");
  for (const day of ["2026-02-27", "2026-02-28", "2026-03-01"]) mark(d, "walk", day);
  for (const day of ["2026-02-20", "2026-02-23", "2026-03-04"]) mark(d, "call-home", day);
  mark(d, "draw", "2026-03-05");
  expect([streak(d, "walk", "2026-03-01"), streak(d, "walk", "2026-03-02"), streak(d, "walk", "2026-03-03")]).toEqual([3, 3, 0]);
  expect([streak(d, "call-home", "2026-03-04"), streak(d, "call-home", "2026-03-10"), streak(d, "call-home", "2026-03-20")]).toEqual([3, 3, 0]);
  const lines = report(d, "2026-03-05");
  expect((Array.isArray(lines) ? lines.join("\\n") : lines).trim()).toBe("Call home: 3 weeks\\nDraw: 1 day\\nWalk: 0 days");
});
test("the program", () => {
  const run = (...a: string[]) => { const p = Bun.spawnSync(["bun", "cli.ts", ...a], { env: { ...process.env, HABITS_FILE: "hidden-habits.json", TODAY: "2026-03-02" } }); return [p.exitCode, p.stdout.toString().trim()]; };
  expect(run("add", "Swim", "--weekly")[0]).toBe(0);
  expect(run("mark", "swim")[0]).toBe(0);
  expect(run("report")).toEqual([0, "Swim: 1 week"]);
  expect(run("mark", "nope")[0]).toBe(1);
  expect(run("dance")[0]).toBe(2);
  expect(run()[0]).toBe(2);
});
` },
    checks: [
      hiddenTests("hidden.test.ts"),
      command("its own tests pass", "bun test ./test"),
      command("every step left its file", "ls src/types.ts src/days.ts src/id.ts src/store.ts src/habits.ts src/streak.ts src/report.ts cli.ts test/days.test.ts test/habits.test.ts test/streak.test.ts test/cli.test.ts"),
      file("the README has both sections and names each file", "README.md", (t) => (/^#+ Commands/m.test(t) && /^#+ Files/m.test(t) && ["types", "days", "id", "store", "habits", "streak", "report"].every((n) => t.includes(`${n}.ts`))) || "a section or a file is missing"),
      ...stepList(8),
    ],
  },
];
