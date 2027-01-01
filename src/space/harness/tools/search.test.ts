import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { removeTemp, WINDOWS } from "../../testing.ts";
import { createPermissions } from "../permissions.ts";
import { call, testContext } from "../testing-context.ts";
import { ignoreRule } from "../walk.ts";
import { globTool } from "./glob.ts";
import { expression, grepTool } from "./grep.ts";

const RG = Bun.which("rg");
const made: { root: string; home: string }[] = [];
afterAll(async () => {
  for (const { root, home } of made) await Promise.all([removeTemp(root), removeTemp(home)]);
});

function tree(files: Record<string, string | Uint8Array>, env?: Record<string, string | undefined>) {
  const ctx = testContext(env ? { env } : {});
  made.push(ctx);
  let at = Date.now() / 1000 - 1000;
  for (const [name, content] of Object.entries(files)) {
    const path = join(ctx.root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    utimesSync(path, ++at, at);
  }
  return ctx;
}

const FILES = {
  ".git/config": "needle",
  ".gitignore": "dist/\n*.log\n!keep.log\n/only-top\n",
  "src/a.ts": "import x\nconst needle = 1;\nexport { needle };\n",
  "src/deep/b.tsx": "one\ntwo\nNeedle(3)\nfour\nfive\n",
  "src/deep/.gitignore": "c.ts\n",
  "src/deep/c.ts": "needle",
  "src/only-top": "needle top",
  "dist/out.ts": "needle",
  "node_modules/p/i.ts": "needle",
  "run.log": "needle",
  "keep.log": "needle kept",
  "bin.dat": new Uint8Array([110, 101, 101, 100, 108, 101, 0, 1]),
};

describe("ignore rules", () => {
  test.each([
    ["*.log", "a/b.log", true],
    ["/a", "x/a", false],
    ["/a", "a", true],
    ["a/b", "x/a/b", false],
    ["a/**/z", "a/z", true],
    ["a/**/z", "a/b/c/z", true],
    ["**/t", "x/y/t", true],
    ["d/**", "d/x/y", true],
    ["f?o[0-9].ts", "foo1.ts", true],
    ["f[!a]o", "fao", false],
    ["a.b", "axb", false],
    ["\\#x", "#x", true],
  ])("%s and %s: %p", (rule, path, fits) => expect(ignoreRule(rule)!.match.test(path)).toBe(fits));
  test("lines without a pattern", () => expect(["", "# c", "  "].map(ignoreRule)).toEqual([null, null, null]));
});

describe("Glob", () => {
  const ctx = tree(FILES);
  const glob = async (pattern: string, path?: string) => (await call(globTool, { pattern, path }, ctx)).text;

  test("newest first, without what is ignored", async () => {
    expect(await glob("**/*.{ts,tsx}")).toBe("src/deep/b.tsx\nsrc/a.ts");
    expect(await glob("src/*.ts")).toBe("src/a.ts");
    expect(await glob("*.log")).toBe("keep.log");
    expect(await glob(join(ctx.root, "src/**/*.ts"))).toBe("src/a.ts");
    expect(await glob("*", "src")).toContain("src/deep/");
  });
  test("a name alone is looked for in every directory, and an ignored file is found when nothing else fits", async () => {
    expect(await glob("b.tsx")).toMatch(/^src\/deep\/b\.tsx\n\n\[Nothing fits "b\.tsx" in .* itself/);
    expect(await glob("**/out.ts")).toBe("dist/out.ts\n\n[Only files that .gitignore leaves out fit.]");
    expect(await glob("*.ts", "node_modules/p")).toBe("node_modules/p/i.ts");
    expect(await glob("**/*.go")).toContain('No file fits "**/*.go"');
    expect(await glob("*", "nowhere")).toContain("does not exist");
  });
  test("names with brackets, in either form of Unicode, and behind a link", async () => {
    const odd = tree({ "app/[slug]/page.tsx": "", "app/[...all]/(group)/x.ts": "", "\u1112\u1161\u11ab.txt": "", "real/xy/b.ts": "" });
    const find = async (pattern: string) => (await call(globTool, { pattern }, odd)).text;
    expect(await find("app/[slug]/page.tsx")).toBe("app/[slug]/page.tsx");
    expect(await find(join(odd.root, "app/[slug]/*.tsx"))).toBe("app/[slug]/page.tsx");
    expect(await find("**/[...all]/**/*.ts")).toBe("app/[...all]/(group)/x.ts");
    expect(await find("\ud55c.*")).toBe("\u1112\u1161\u11ab.txt");
    expect(await find("none/*.ts")).toMatch(/^No file fits "none\/\*\.ts"\. .*none does not exist/);
    mkdirSync(join(odd.root, "w"));
    symlinkSync(join(odd.root, "real"), join(odd.root, "w", "pkg"), "dir");
    expect(await find("w/pkg/**/*.ts")).toBe("w/pkg/xy/b.ts");
    // What permissions are asked about is where the search starts, so that a link out of the project is still seen.
    expect(globTool.access({ pattern: "w/pkg/**/*.ts" }, odd)).toEqual({ kind: "read", paths: [join(odd.root, "w/pkg")] });
    expect(globTool.access({ pattern: "a/../../x/*.ts" }, odd)).toEqual({ kind: "read", paths: [join(odd.root, "../x")] });
    expect(globTool.access({ pattern: "*/b.ts", path: "real" }, odd)).toEqual({ kind: "read", paths: [join(odd.root, "real")] });
  });
  test("many files are cut", async () => {
    const many = tree(Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`f${i}.txt`, ""])));
    const got = await call(globTool, { pattern: "*.txt" }, many);
    expect(got.text).toStartWith("f129.txt\n");
    expect(got.text).toContain("The 100 newest of 130");
  });
});

// The same answers with and without ripgrep; where the machine has none, only the search of our own is tested.
for (const [name, path] of [["own search", "/nonexistent"], ["ripgrep", RG ? dirname(RG) : ""]] as const) {
  describe.skipIf(!path)(`Grep, ${name}`, () => {
    const ctx = tree(FILES, { PATH: path, HOME: "/nonexistent" });
    const grep = async (input: object) => (await call(grepTool, input, ctx)).text;

    test("files, counts and lines", async () => {
      expect(await grep({ pattern: "needle" })).toBe("keep.log\nsrc/only-top\nsrc/a.ts");
      expect(await grep({ pattern: "needle", "-i": true, glob: "*.{ts,tsx}" })).toBe("src/deep/b.tsx\nsrc/a.ts");
      expect(await grep({ pattern: "needle", output_mode: "count", path: "src/a.ts" })).toBe("src/a.ts:2\n\n2 matches in 1 file.");
      expect(await grep({ pattern: "^const (\\w+)", output_mode: "content" })).toBe("src/a.ts\n2:const needle = 1;");
      expect(await grep({ pattern: "Needle\\(", output_mode: "content", "-C": "1" })).toBe("src/deep/b.tsx\n2-two\n3:Needle(3)\n4-four");
      expect(await grep({ pattern: "needle", glob: "src/**/*.ts" })).toBe("src/a.ts");
      expect(await grep({ pattern: "needle", type: "ts" })).toBe("src/a.ts");
      expect(await grep({ pattern: "needle", path: "dist" })).toBe("dist/out.ts");
      expect(await grep({ pattern: "needle", path: "node_modules/p" })).toBe("node_modules/p/i.ts");
    });
    test("over several lines", async () => {
      expect(await grep({ pattern: "two.*four", multiline: true, output_mode: "content" })).toBe("src/deep/b.tsx\n2:two\n3:Needle(3)\n4:four");
      expect(await grep({ pattern: "two.*four" })).toContain("No matches");
    });
    test("what is no expression, or grep's own spelling, is still found", async () => {
      expect(await grep({ pattern: "Needle(", output_mode: "content" })).toMatch(/3:Needle\(3\)\n\n\["Needle\(" is not a valid regular expression/);
      expect(await grep({ pattern: "nowhere\\|four" })).toMatch(/^src\/deep\/b\.tsx\n\n\[.*matches of "nowhere\|four"/);
      expect(await grep({ pattern: "needle(?= =)" })).toBe("src/a.ts");
    });
    test("what the person's rules forbid to read is not in any answer, and not told", async () => {
      const ours = tree({ "a.txt": "alice", "private/salary.txt": "alice 90000", "sub/.env": "alice" }, { PATH: path, HOME: "/nonexistent" });
      const { hides } = createPermissions({ mode: () => "default", cwd: ours.root, home: ours.home, sandboxed: () => false, deny: ["Read(./private/**)", "Read(**/.env)"] });
      const got = async (input: object) => (await call(grepTool, input, { ...ours, hides: hides! })).text;
      const note = "Files that the person's rules forbid to read are left out.";
      expect(await got({ pattern: "alice" })).toBe(`a.txt\n\n[${note}]`);
      expect(await got({ pattern: "alice", output_mode: "content" })).toBe(`a.txt\n1:alice\n\n[${note}]`);
      expect(await got({ pattern: "alice", output_mode: "count" })).toBe(`a.txt:1\n\n1 matches in 1 file.\n\n[${note}]`);
      // The same words whether a hidden file has it or not.
      for (const pattern of ["alice 9", "alice 8"]) expect(await got({ pattern })).toBe(`No matches for "${pattern}" in the working directory. ${note}`);
    });
    test("a glob means the files it would mean to a person", async () => {
      const names = ["app/[slug]/page.tsx", "[id].ts", "My File.js", "a.js", "a.test.js", "gen/b.js", "docs/r.md", "p.py", "\u1112\u1161\u11ab.txt"];
      const all = tree(Object.fromEntries(names.map((n) => [n, "needle"])), { PATH: path, HOME: "/nonexistent" });
      const found = async (more: object) => (await call(grepTool, { pattern: "needle", ...more }, all)).text.split("\n").sort();
      const js = ["My File.js", "a.js", "gen/b.js"];
      const cases: [object, string[]][] = [
        [{ glob: "app/[slug]/page.tsx" }, ["app/[slug]/page.tsx"]],
        [{ glob: "[id].ts" }, ["[id].ts"]],
        [{ glob: "[a-c].js" }, ["a.js", "gen/b.js"]],
        [{ glob: "*.js,!*.test.js" }, js],
        [{ glob: "*.js !*.test.js !gen" }, ["My File.js", "a.js"]],
        [{ glob: "!*.{js,ts,tsx,txt}" }, ["docs/r.md", "p.py"]],
        [{ glob: "My File.js" }, ["My File.js"]],
        [{ glob: "*.md *.py" }, ["docs/r.md", "p.py"]],
        [{ glob: join(all.root, "*.js") }, ["My File.js", "a.js", "a.test.js"]],
        [{ glob: join(all.root, "**/*.md"), path: "docs" }, ["docs/r.md"]],
        [{ glob: "\ud55c.txt" }, ["\u1112\u1161\u11ab.txt"]],
        [{ type: "python" }, ["p.py"]],
        [{ type: "markdown" }, ["docs/r.md"]],
        [{ type: "javascript", path: "gen" }, ["gen/b.js"]],
      ];
      for (const [more, files] of cases) expect([more, await found(more)]).toEqual([more, [...files].sort()]);
    });
    test("line ends of Windows, and a pattern with a line break", async () => {
      const crlf = tree({ "w.txt": "const a = 1;\r\nfoo()\r\n\r\nbar();\r\n", "u.txt": "foo\nbar\n" }, { PATH: path, HOME: "/nonexistent" });
      const lines = async (pattern: string, more = {}) => (await call(grepTool, { pattern, output_mode: "content", ...more }, crlf)).text;
      expect(await lines(";$")).toBe("w.txt\n1:const a = 1;\n4:bar();");
      expect(await lines("^$")).toBe("w.txt\n3:");
      expect(await lines(";$", { multiline: true })).toBe("w.txt\n1:const a = 1;\n4:bar();");
      for (const pattern of ["foo\\nbar", "foo\nbar", "^foo\\n.*$"]) expect(await lines(pattern)).toBe("u.txt\n1:foo\n2:bar\n\n[The pattern has a line break in it, so it was searched as with multiline.]");
      expect(await lines("oo[^\\n]")).toBe("w.txt\n2:foo()");
      expect(await lines("a\\\\nb")).toBe('No matches for "a\\\\nb" in the working directory.');
    });
    test.skipIf(WINDOWS || process.getuid?.() === 0)("says what it may not open", async () => {
      const shut = tree({ "a.txt": "needle\n", "locked/b.txt": "needle\n", "c.txt": "needle\n" }, { PATH: path, HOME: "/nonexistent" });
      const locked = join(shut.root, "locked");
      for (const p of [locked, join(shut.root, "c.txt")]) chmodSync(p, 0);
      try {
        const search = async (more: object) => (await call(grepTool, { pattern: "needle", ...more }, shut)).text;
        expect(await search({})).toBe("a.txt\n\n[2 places could not be opened (permission denied): c.txt, locked.]");
        expect(await search({ pattern: "zebra" })).toBe('No matches for "zebra" in the working directory. 2 places could not be opened (permission denied): c.txt, locked.');
        for (const p of ["locked", "c.txt"]) expect(await call(grepTool, { pattern: "needle", path: p }, shut)).toMatchObject({ isError: true, text: expect.stringMatching(/permission denied/i) });
        expect((await call(grepTool, { pattern: "needle", path: "locked/b.txt" }, shut)).text).toMatch(/cannot be read: .*permission denied/i);
        expect((await call(globTool, { pattern: "**/*.txt" }, shut)).text).toBe("c.txt\na.txt\n\n[1 place could not be opened (permission denied): locked.]");
        for (const input of [{ pattern: "*", path: "locked" }, { pattern: "b.txt", path: "locked/sub" }]) expect(await call(globTool, input, shut)).toMatchObject({ isError: true, text: expect.stringMatching(/permission denied/i) });
      } finally {
        chmodSync(locked, 0o700);
      }
    });
    test("a large file is searched, or named", async () => {
      const big = tree({ "a.log": `${"x".repeat(999)}\n`.repeat(21 * 1024) + "needle\n" }, { PATH: path, HOME: "/nonexistent" });
      expect((await call(grepTool, { pattern: "needle" }, big)).text).toMatch(/^a\.log$|1 file over 20 MB skipped/);
      expect((await call(grepTool, { pattern: "needle", path: "a.log", output_mode: "content" }, big)).text).toBe("a.log\n21505:needle");
    });
    test("a file with a zero byte near its start is searched when it is asked for by name", async () => {
      const log = tree({ "app.log": `${"\0".repeat(64)}start\nERROR disk\n` }, { PATH: path, HOME: "/nonexistent" });
      expect((await call(grepTool, { pattern: "ERROR", path: "app.log", output_mode: "content" }, log)).text).toBe("app.log\n2:ERROR disk");
      for (const more of [{}, { path: "." }, { glob: "*.log" }]) expect((await call(grepTool, { pattern: "ERROR", ...more }, log)).text).toStartWith("No matches");
    });
    test("one long line with very many matches holds nothing up", async () => {
      const long = tree({ "a.js": `${"ab c;".repeat(800_000)}\nend b\n`, "b.js": "b\n" }, { PATH: path, HOME: "/nonexistent" });
      const got = [];
      for (const more of [{}, { multiline: true }]) got.push((await call(grepTool, { pattern: "\\w", output_mode: "content", ...more }, long)).text);
      for (const text of got) expect(text).toMatch(/^a\.js\n1:ab c;.{390,400}…\n2:end b\n\nb\.js\n1:b$/);
    });
    test("nothing found, and too much found", async () => {
      expect(await grep({ pattern: "zebra" })).toBe('No matches for "zebra" in the working directory.');
      expect(await grep({ pattern: "zebra", path: "gone" })).toContain("does not exist");
      const got = await grep({ pattern: ".", output_mode: "content", path: "src/deep/b.tsx", head_limit: 2 });
      expect(got).toBe("src/deep/b.tsx\n1:one\n2:two\n\n[Only the first 2 lines are here; there are more. Narrow it with path or glob, or make head_limit larger.]");
    });
  });
}

test("long lines are shown around their match", async () => {
  const ctx = tree({ "a.js": `${"x".repeat(5000)}needle${"y".repeat(5000)}` });
  const got = await call(grepTool, { pattern: "needle", output_mode: "content" }, ctx);
  expect(got.text.length).toBeLessThan(450);
  expect(got.text).toContain("xneedley");
});

test("a stop reaches a slow expression", async () => {
  const stop = new AbortController();
  const ctx = tree({ "a.txt": "hello world this is a long line of words there\n".repeat(200) }, { PATH: "/nonexistent" });
  setTimeout(() => stop.abort(), 20);
  // Counted, not timed: one try cannot be interrupted, and takes from half a second to three, as the machine is.
  const pattern = "(\\s*\\w+\\s*)*=", plain = RegExp.prototype.test;
  let tries = 0;
  const spy = spyOn(RegExp.prototype, "test").mockImplementation(function (this: RegExp, text: string) {
    if (this.source === pattern && ++tries > 5) throw new Error("it went on after the stop");
    return plain.call(this, text);
  });
  try {
    await expect(call(grepTool, { pattern }, { ...ctx, signal: stop.signal })).rejects.toThrow("abort");
  } finally {
    spy.mockRestore();
  }
  // The whole text, and then none or few of its 200 lines.
  expect(tries).toBeWithin(1, 4);
});

test("spellings of other expressions", () => {
  expect(expression("(?i)abc", { ignoreCase: false, dotall: false }).flags).toBe("gim");
  expect("a b").toMatch(expression("a[[:space:]]b", { ignoreCase: false, dotall: false }));
  expect(expression("(?P<n>x)", { ignoreCase: false, dotall: false }).source).toBe("(?<n>x)");
});
