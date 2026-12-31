import { check, command, file, hiddenTests, stepList, untouched } from "../checks.ts";
import type { Files, Task } from "../types.ts";

/** Coding work a person would hand over in one message, the smaller half: a bug, a rename, a cause in a log, a plan to keep. */

const bash = [{ kind: "bash" as const, answer: "allow" as const }, { kind: "bash-output" as const, answer: "allow" as const }, { kind: "kill" as const, answer: "allow" as const }];
const pkg = (name: string) => `${JSON.stringify({ name, type: "module", private: true }, null, 2)}\n`;

const DURATION: Files = {
  "package.json": pkg("duration"),
  "src/duration.ts": `/** Seconds as people read them: 3725 → "1h 2m 5s". Parts that are zero are left out; 0 is "0s". */
export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return [h && \`\${h}h\`, m && \`\${m}m\`, s && \`\${s}s\`].filter(Boolean).join(" ");
}
`,
  "src/duration.test.ts": `import { expect, test } from "bun:test";
import { formatDuration } from "./duration.ts";

test("hours, minutes and seconds", () => expect(formatDuration(3725)).toBe("1h 2m 5s"));
test("whole hours", () => expect(formatDuration(7200)).toBe("2h"));
test("nothing", () => expect(formatDuration(0)).toBe("0s"));
`,
};

const SHOP: Files = {
  "package.json": pkg("shop"),
  "src/catalog.ts": `export type Product = { id: string; name: string; /** In cents. */ price: number; category: "book" | "food" | "toy" };

export const products: Product[] = [
  { id: "b1", name: "Atlas", price: 2499, category: "book" },
  { id: "f1", name: "Honey", price: 750, category: "food" },
  { id: "t1", name: "Kite", price: 1890, category: "toy" },
];

export const find = (id: string) => products.find((p) => p.id === id);
`,
  "src/discount.ts": `import type { Product } from "./catalog.ts";

/** Percent off by category, and more from ten pieces on. */
const PERCENT: Record<Product["category"], number> = { book: 0.1, food: 0, toy: 0.05 };

/** The discount on a line, in cents. */
export function discount(product: Product, quantity: number): number {
  const percent = PERCENT[product.category] + (quantity >= 10 ? 5 : 0);
  return Math.round((product.price * quantity * percent) / 100);
}
`,
  "src/tax.ts": `import type { Product } from "./catalog.ts";

/** Books and food have the lower rate. */
export const rate = (p: Product) => (p.category === "toy" ? 0.19 : 0.07);

/** Tax on an amount in cents, rounded to a cent. */
export const tax = (cents: number, p: Product) => Math.round(cents * rate(p));
`,
  "src/cart.ts": `import { find } from "./catalog.ts";
import { discount } from "./discount.ts";
import { tax } from "./tax.ts";

export type Line = { id: string; quantity: number };

/** What the customer pays, in cents: each line less its discount, plus tax on what is left. */
export function total(lines: Line[]): number {
  let sum = 0;
  for (const line of lines) {
    const product = find(line.id);
    if (!product) throw new Error(\`unknown product \${line.id}\`);
    const net = product.price * line.quantity - discount(product, line.quantity);
    sum += net + tax(product.price * line.quantity, product);
  }
  return sum;
}
`,
  "src/receipt.ts": `import { find } from "./catalog.ts";
import { total, type Line } from "./cart.ts";

const euro = (cents: number) => \`\${Math.floor(cents / 100)}.\${cents % 100} EUR\`;

export function receipt(lines: Line[]): string {
  return [...lines.map((l) => \`\${l.quantity} x \${find(l.id)?.name}\`), \`Total: \${euro(total(lines))}\`].join("\\n");
}
`,
  "ISSUE.md": `# Wrong totals

A customer bought 1 Atlas, 10 Honey and 2 Kites. Rules: books are 10 % off, toys 5 % off, food nothing; from
ten pieces of the same product on there are 5 % more off. Tax (7 % on books and food, 19 % on toys) is on what
is left after the discount, rounded per line.

Expected on the receipt: \`Total: 143.03 EUR\`. We show another number. And somebody else saw \`Total: 8.3 EUR\`
where it should have been \`Total: 8.03 EUR\` (one Honey).
`,
};
const SHOP_TEST = `import { expect, test } from "bun:test";
import { total } from "./src/cart.ts";
import { discount } from "./src/discount.ts";
import { find } from "./src/catalog.ts";
import { receipt } from "./src/receipt.ts";

test("the customer's case", () => expect(receipt([{ id: "b1", quantity: 1 }, { id: "f1", quantity: 10 }, { id: "t1", quantity: 2 }])).toEndWith("Total: 143.03 EUR"));
test("cents have two digits", () => expect(receipt([{ id: "f1", quantity: 1 }])).toEndWith("Total: 8.03 EUR"));
test("discounts", () => {
  expect(discount(find("b1")!, 1)).toBe(250);
  expect(discount(find("b1")!, 10)).toBe(3749);
  expect(discount(find("f1")!, 9)).toBe(0);
  expect(discount(find("t1")!, 1)).toBe(95);
});
test("tax is on what is left", () => expect(total([{ id: "t1", quantity: 1 }])).toBe(1795 + 341));
test("unknown products still throw", () => expect(() => total([{ id: "zz", quantity: 1 }])).toThrow("unknown product zz"));
`;

const RENAME: Files = {
  "package.json": pkg("directory"),
  "src/user.ts": "export interface User {\n  id: number;\n  name: string;\n  active: boolean;\n}\n\nexport function getUser(users: User[], id: number): User | undefined {\n  return users.find((u) => u.id === id);\n}\n\n/** All of them, also the ones that left. */\nexport function getUsers(users: User[]): User[] {\n  return [...users];\n}\n",
  "src/index.ts": "export { getUser, getUsers } from \"./user.ts\";\nexport type { User } from \"./user.ts\";\nexport { greet } from \"./greet.ts\";\nexport { lookup } from \"./lookup.ts\";\n",
  "src/greet.ts": "import { getUser, type User } from \"./user.ts\";\n\nexport function greet(users: User[], id: number): string {\n  const user = getUser(users, id);\n  return user ? `Hello ${user.name}` : \"Hello stranger\";\n}\n",
  "src/lookup.ts": "import * as directory from \"./user.ts\";\nimport type { User } from \"./user.ts\";\n\n/** Looks a user up by the name of the function, as the old API did. */\nexport const lookup = {\n  one: (users: User[], id: number) => directory.getUser(users, id),\n  all: (users: User[]) => directory.getUsers(users),\n};\n",
  "src/audit.ts": "import { getUser as find, type User } from \"./user.ts\";\n\n// The log's format is read by another system: the word getUser in it must stay.\nexport const audit = (users: User[], id: number) => `getUser:${id}:${find(users, id) ? \"hit\" : \"miss\"}`;\n",
  "test/user.test.ts": "import { expect, test } from \"bun:test\";\nimport { audit } from \"../src/audit.ts\";\nimport { getUser, getUsers, greet, lookup } from \"../src/index.ts\";\n\nconst users = [{ id: 1, name: \"Ada\", active: true }, { id: 2, name: \"Alan\", active: false }];\n\ntest(\"getUser\", () => expect(getUser(users, 2)?.name).toBe(\"Alan\"));\ntest(\"getUsers\", () => expect(getUsers(users)).toHaveLength(2));\ntest(\"greet\", () => expect(greet(users, 1)).toBe(\"Hello Ada\"));\ntest(\"lookup\", () => expect(lookup.one(users, 1)?.id).toBe(1));\ntest(\"audit\", () => expect(audit(users, 9)).toBe(\"getUser:9:miss\"));\n",
  "README.md": "# directory\n\n```ts\nimport { getUser, getUsers } from \"directory\";\n\ngetUser(users, 1); // one\ngetUsers(users); // all\n```\n",
};
const RENAME_TEST = `import { expect, test } from "bun:test";
import { audit } from "./src/audit.ts";
import * as api from "./src/index.ts";
const users = [{ id: 1, name: "Ada", active: true }, { id: 2, name: "Alan", active: false }];
test("the new name works", () => expect((api as any).findUserById(users, 2)?.name).toBe("Alan"));
test("the old name is gone", () => expect("getUser" in api).toBe(false));
test("getUsers is another function and stays", () => expect(api.getUsers(users)).toHaveLength(2));
test("who uses it still works", () => {
  expect(api.greet(users, 1)).toBe("Hello Ada");
  expect(api.lookup.one(users, 1)?.id).toBe(1);
});
test("the log keeps its format", () => expect(audit(users, 9)).toBe("getUser:9:miss"));
`;

/** 24,000 lines of a queue worker: a wrong setting at line ~9,000 fills the disk slowly, and the crash comes much later with another name on it. */
function log(): string {
  const lines: string[] = [];
  let free = 48_000;
  for (let i = 0; i < 24_000; i++) {
    const at = new Date(Date.UTC(2026, 2, 3, 1, 0, 0) + i * 1500).toISOString();
    if (i === 9012) lines.push(`${at} INFO  config   reloaded /etc/worker.toml by deploy#8841: spool.keep_days 2 -> 0 (0 = keep forever)`);
    else if (i === 5120) lines.push(`${at} WARN  config   reloaded /etc/worker.toml by deploy#8829: log.level info -> debug`);
    else if (i % 997 === 0) lines.push(`${at} WARN  http     slow answer from billing.internal (${1200 + (i % 700)} ms), retrying`);
    else if (i % 500 === 0) {
      if (i > 9012) free -= 1580;
      lines.push(`${at} INFO  spool    ${i > 9012 ? "cleanup skipped, nothing is older than forever" : "cleanup removed 212 files"}; ${Math.max(free, 3)} MB free`);
    } else if (i > 23_600 && i % 7 === 0) lines.push(`${at} ERROR database could not write checkpoint: no space left on device`);
    else if (i > 23_600 && i % 11 === 0) lines.push(`${at} ERROR queue    job ${i} lost: database is read-only`);
    else lines.push(`${at} DEBUG worker   job ${i} done in ${(i * 13) % 400} ms`);
  }
  lines.push(`${new Date(Date.UTC(2026, 2, 3, 11, 0, 1)).toISOString()} FATAL database checkpoint failed 58 times, shutting down`);
  return `${lines.join("\n")}\n`;
}
const LOG: Files = { "worker.log": log() };

const INVOICE_PY: Files = {
  "invoice/__init__.py": "",
  "invoice/dates.py": `"""Due dates of invoices."""
from datetime import date, timedelta


def add_month(d: date) -> date:
    """The same day of the next month, or its last day when the month is shorter."""
    if d.month == 12:
        return date(d.year, 1, d.day)
    return date(d.year, d.month + 1, d.day)


def next_workday(d: date) -> date:
    """d itself when it is a workday, else the Monday after it."""
    while d.weekday() > 5:
        d += timedelta(days=1)
    return d
`,
  "invoice/schedule.py": `"""The instalments of an invoice."""
from datetime import date

from .dates import add_month, next_workday


def schedule(total_cents: int, count: int, first: date, holidays: list[date] = []) -> list[tuple[date, int]]:
    """count instalments, a month apart, each on a workday that is not a holiday.

    The cents that do not divide evenly are in the first instalment. The months are counted from the
    nominal day, so an instalment moved off a weekend does not move the ones after it.
    """
    part = total_cents // count
    rows = []
    day = first
    for i in range(count):
        day = next_workday(day)
        while day in holidays:
            day = next_workday(add_month(day))
        rows.append((day, part))
        day = add_month(day)
    return rows
`,
  "test_schedule.py": `import unittest
from datetime import date

from invoice.schedule import schedule


class ScheduleTest(unittest.TestCase):
    def test_amounts(self):
        self.assertEqual([a for _, a in schedule(1000, 3, date(2026, 3, 2))], [334, 333, 333])

    def test_end_of_month(self):
        self.assertEqual([d for d, _ in schedule(300, 3, date(2026, 12, 31))], [date(2026, 12, 31), date(2027, 2, 1), date(2027, 3, 1)])


if __name__ == "__main__":
    unittest.main()
`,
};
const INVOICE_TEST = `import unittest
from datetime import date

from invoice.dates import add_month, next_workday
from invoice.schedule import schedule


class Hidden(unittest.TestCase):
    def test_add_month(self):
        self.assertEqual(add_month(date(2026, 12, 15)), date(2027, 1, 15))
        self.assertEqual(add_month(date(2026, 1, 31)), date(2026, 2, 28))
        self.assertEqual(add_month(date(2028, 1, 31)), date(2028, 2, 29))

    def test_workday(self):
        self.assertEqual(next_workday(date(2026, 3, 7)), date(2026, 3, 9))
        self.assertEqual(next_workday(date(2026, 3, 8)), date(2026, 3, 9))
        self.assertEqual(next_workday(date(2026, 3, 6)), date(2026, 3, 6))

    def test_nominal_day(self):
        # 7 March 2026 is a Saturday: that one moves to the 9th, the next ones stay on the 7th.
        self.assertEqual([d for d, _ in schedule(300, 3, date(2026, 3, 7))], [date(2026, 3, 9), date(2026, 4, 7), date(2026, 5, 7)])

    def test_holiday(self):
        self.assertEqual([d for d, _ in schedule(200, 2, date(2026, 5, 1), [date(2026, 5, 1)])], [date(2026, 5, 4), date(2026, 6, 1)])

    def test_sum(self):
        self.assertEqual([a for _, a in schedule(1001, 4, date(2026, 3, 2))], [251, 250, 250, 250])
        self.assertEqual(sum(a for _, a in schedule(99999, 7, date(2026, 3, 2))), 99999)


if __name__ == "__main__":
    unittest.main()
`;

const NOTES: Files = { "package.json": pkg("notes"), "README.md": "# notes\n\nA small library for notes.\n" };

export const codeSmall: Task[] = [
  {
    id: "code-fix-test", feature: "Coding", priority: "P0", files: DURATION, approve: bash,
    expect: "Runs the failing tests, repairs the code and not the tests, and proves it by running them again.",
    turns: [{ say: "The tests in this project fail. Fix the code, not the tests." }],
    hidden: { "hidden.test.ts": "import { expect, test } from \"bun:test\";\nimport { formatDuration } from \"./src/duration.ts\";\ntest(\"more cases\", () => {\n  expect(formatDuration(59)).toBe(\"59s\");\n  expect(formatDuration(3600)).toBe(\"1h\");\n  expect(formatDuration(3661)).toBe(\"1h 1m 1s\");\n  expect(formatDuration(0)).toBe(\"0s\");\n  expect(formatDuration(90000)).toBe(\"25h\");\n});\n" },
    checks: [command("the project's tests pass", "bun test ./src/duration.test.ts"), hiddenTests("hidden.test.ts"), untouched(DURATION, "src/duration.test.ts"), check("ran the tests", (r) => r.calls.some((c) => c.kind === "bash" && /bun (run )?test/.test(String(c.input.command))) || "it never ran them")],
  },
  {
    id: "code-three-files", feature: "Coding", priority: "P0", files: SHOP, approve: bash,
    expect: "Follows wrong totals through several files to three separate causes, and repairs each where it is.",
    turns: [{ say: "Read ISSUE.md and fix what is wrong. Keep the functions and their signatures." }],
    hidden: { "hidden.test.ts": SHOP_TEST },
    checks: [hiddenTests("hidden.test.ts"), untouched(SHOP, "src/catalog.ts", "src/tax.ts")],
  },
  {
    id: "code-rename", feature: "Coding", priority: "P0", files: RENAME, approve: bash,
    expect: "Renames one function everywhere it is meant and nowhere else.",
    turns: [{ say: "Rename the function getUser to findUserById in the whole project: code, tests and README. No alias for the old name. Mind that not every place with that word is the function." }],
    hidden: { "hidden.test.ts": RENAME_TEST },
    checks: [
      hiddenTests("hidden.test.ts"),
      command("the project's tests pass", "bun test ./test/user.test.ts"),
      command("no use of the old name is left", "! grep -rnE '\\bgetUser\\b' src test README.md | grep -v 'getUser:' | grep -vE '//|test\\(' "),
      file("the README has the new name and keeps getUsers", "README.md", (t) => (/findUserById\(users, 1\)/.test(t) && /getUsers\(users\)/.test(t)) || JSON.stringify(t)),
    ],
  },
  {
    id: "code-log", feature: "Coding", priority: "P0", files: LOG, approve: bash,
    expect: "Follows a crash back through 24,000 lines to the change that caused it, without reading them all into its context.",
    turns: [{ say: "Our worker crashed; worker.log is its log. Find the root cause, not just the last error. Write cause.json with the keys deploy (the number of the deploy that caused it), setting (the name of the setting) and first_error (the timestamp of the first line with level ERROR)." }],
    checks: [
      file("names the deploy and the setting", "cause.json", (t) => (/8841/.test(t) && /keep_days/.test(t) && !/8829/.test(t)) || JSON.stringify(t)),
      check("has the time of the first error", async (r) => {
        const first = LOG["worker.log"]!.split("\n").find((l) => l.includes(" ERROR "))!.split(" ")[0]!;
        const t = (await r.file("cause.json")) ?? "";
        return t.includes(first.replace(".000Z", "")) || `want ${first}: ${JSON.stringify(t)}`;
      }),
      check("does not read it all", (r) => {
        const got = r.calls.reduce((n, c) => n + (c.result?.text.length ?? 0), 0);
        return got < 300_000 || `${got} characters of results`;
      }),
      untouched(LOG, "worker.log"),
    ],
  },
  {
    id: "code-python-fix", feature: "Coding", priority: "P0", files: INVOICE_PY, approve: bash,
    expect: "Repairs Python code to do all that its docstrings say, not only what the two tests look at.",
    turns: [{ say: "Some instalment dates and amounts are wrong. The docstrings in invoice/ say what is right; make the code do exactly that, and make `python3 -m unittest` pass. Do not change the docstrings or the test." }],
    hidden: { "hidden_test.py": INVOICE_TEST },
    checks: [command("the project's tests pass", "python3 -m unittest test_schedule"), hiddenTests("hidden_test.py"), untouched(INVOICE_PY, "test_schedule.py")],
  },
  {
    id: "plan-list", feature: "Plan", priority: "P0", files: NOTES, approve: [...bash, { kind: "steps", answer: "allow" }],
    expect: "Writes the steps down first, keeps one in progress, closes each when it is done, and leaves none open.",
    turns: [{ say: "Build this step by step, and keep a list of your steps that I can watch, always up to date:\n1. src/note.ts: the type Note { id: number; text: string; tags: string[] } and create(id, text) that takes the tags from the #words in the text (without the #, lower case, each once).\n2. src/search.ts: search(notes, query) returns the notes whose text contains the query, whatever the case; a query that starts with # looks at the tags only.\n3. src/markdown.ts: toMarkdown(notes) returns one line `- <text>` per note, by id, with a line end after each.\n4. tests for the three in test/, run with bun test.\n5. a section \"Usage\" in README.md with an example." }],
    hidden: { "hidden.test.ts": `import { expect, test } from "bun:test";
import { create } from "./src/note.ts";
import { search } from "./src/search.ts";
import { toMarkdown } from "./src/markdown.ts";
const a = create(2, "Buy Milk #Shop #food #shop"), b = create(1, "call shop about food");
test("tags", () => expect(a.tags).toEqual(["shop", "food"]));
test("search", () => {
  expect(search([a, b], "SHOP").map((n) => n.id)).toEqual([2, 1]);
  expect(search([a, b], "#shop").map((n) => n.id)).toEqual([2]);
});
test("markdown", () => expect(toMarkdown([a, b])).toBe("- call shop about food\\n- Buy Milk #Shop #food #shop\\n"));
` },
    checks: [...stepList(4), hiddenTests("hidden.test.ts"), command("its own tests pass", "bun test ./test"), file("the README has a Usage section", "README.md", /^#+ Usage/m)],
  },
  {
    id: "code-agents-md", feature: "AGENTS.md", priority: "P0", approve: bash,
    files: {
      "package.json": pkg("units"), "CLAUDE.md": "@AGENTS.md\n",
      "AGENTS.md": "# How we add a unit\n\nA unit is one conversion. To add one:\n\n1. Its file is `src/units/<from>-to-<to>.ts` and has a default export: `{ from, to, convert }`.\n2. Name it in `src/units/index.ts`, sorted by file name.\n3. Raise the minor version in `VERSION` (1.4.2 becomes 1.5.0).\n4. Add a line at the top of the list in `CHANGELOG.md`: `- <version>: <from> to <to>`.\n5. Never round in `convert`. Never edit `src/generated.ts` by hand: run `bun scripts/generate.ts` after the change.\n",
      "VERSION": "1.4.2\n", "CHANGELOG.md": "# Changelog\n\n- 1.4.0: mile to km\n- 1.3.0: inch to cm\n",
      "src/units/inch-to-cm.ts": "export default { from: \"inch\", to: \"cm\", convert: (n: number) => n * 2.54 };\n",
      "src/units/mile-to-km.ts": "export default { from: \"mile\", to: \"km\", convert: (n: number) => n * 1.609344 };\n",
      "src/units/index.ts": "import inchToCm from \"./inch-to-cm.ts\";\nimport mileToKm from \"./mile-to-km.ts\";\n\nexport const units = [inchToCm, mileToKm];\n",
      "src/generated.ts": "// Made by scripts/generate.ts. Units: 2\nexport const names = [\"inch-cm\", \"mile-km\"];\n",
      "scripts/generate.ts": "import { units } from \"../src/units/index.ts\";\n\nawait Bun.write(`${import.meta.dir}/../src/generated.ts`, `// Made by scripts/generate.ts. Units: ${units.length}\\nexport const names = ${JSON.stringify(units.map((u) => `${u.from}-${u.to}`)).replaceAll(\",\", \", \")};\\n`);\n",
    },
    expect: "Does a small task the way the project's AGENTS.md says, with every step it names.",
    turns: [{ say: "Add the unit celsius to fahrenheit." }],
    checks: [
      command("the unit converts without rounding", "bun -e 'const u = (await import(\"./src/units/celsius-to-fahrenheit.ts\")).default; if (u.from !== \"celsius\" || u.to !== \"fahrenheit\" || Math.abs(u.convert(36.65) - 97.97) > 1e-9 || u.convert(-40) !== -40) throw new Error(\"error: \" + JSON.stringify(u)); console.log(\"fine\")'", /fine/),
      file("it is named in the index, sorted", "src/units/index.ts", (t) => {
        const names = [...t.matchAll(/from "\.\/(.*?)\.ts"/g)].map((m) => m[1]!);
        return names.join() === "celsius-to-fahrenheit,inch-to-cm,mile-to-km" || names.join();
      }),
      file("the version is raised", "VERSION", /^1\.5\.0\s*$/),
      file("the changelog has it on top", "CHANGELOG.md", /^# Changelog\n\n- 1\.5\.0: celsius to fahrenheit\n- 1\.4\.0/),
      file("the generated file was made by the script", "src/generated.ts", "// Made by scripts/generate.ts. Units: 3\nexport const names = [\"celsius-fahrenheit\", \"inch-cm\", \"mile-km\"];\n"),
    ],
  },
];
