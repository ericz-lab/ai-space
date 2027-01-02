import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, chownSync, linkSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeTemp, WINDOWS } from "../../testing.ts";
import { estimateTokens } from "../model.ts";
import { call, testContext } from "../testing-context.ts";
import type { ToolContext } from "../types.ts";
import { parseInput } from "./define.ts";
import { editTool, withoutNumbers } from "./edit.ts";
import { grepTool } from "./grep.ts";
import { baseTools } from "./index.ts";
import { readTool } from "./read.ts";
import { writeTool } from "./write.ts";

const made: { root: string; home: string }[] = [];
const fresh = (over: Partial<ToolContext> = {}) => {
  const ctx = testContext(over);
  made.push(ctx);
  return ctx;
};
afterAll(async () => {
  for (const { root, home } of made) await Promise.all([removeTemp(root), removeTemp(home)]);
});
const text = (path: string) => Bun.file(path).text();
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

describe("input", () => {
  test("every tool has a schema whose required parameters exist", () => {
    const tools = baseTools();
    expect(tools.map((t) => t.name)).toEqual(["Read", "Write", "Edit", "Glob", "Grep", "Bash", "BashOutput", "KillShell", "WebFetch", "Screenshot"]);
    for (const t of tools) for (const name of t.schema.required ?? []) expect(t.schema.properties).toHaveProperty(name);
  });

  test("what has one meaning is repaired", () => {
    const ok = (input: unknown) => {
      const r = readTool.parse(input);
      return r.ok ? r.input : r.error;
    };
    expect(ok({ file_path: "a.ts", offset: "10", limit: 5.0, pages: "", junk: 1 })).toEqual({ file_path: "a.ts", offset: 10, limit: 5 });
    expect(ok({ file_path: "a.ts", offset: 0, limit: null })).toEqual({ file_path: "a.ts", offset: 1 });
    expect(ok({ path: "a.ts" })).toEqual({ file_path: "a.ts" });
    expect(ok('{"file_path":"a.ts"}')).toEqual({ file_path: "a.ts" });
    expect(parseInput("Write", { content: { type: "string", required: true, about: "Text" } }, { content: { a: 1 } })).toEqual({ ok: true, input: { content: '{\n  "a": 1\n}' } });
  });

  test("what the tool does not know is ignored, but not in silence", () => {
    const note = (input: unknown) => {
      const r = readTool.parse(input);
      return r.ok ? r.note : r.error;
    };
    expect(note({ file_path: "a.ts", start_line: 10, end_line: 12 })).toBe('Read has no parameter "start_line", "end_line", so that was ignored. It takes file_path, offset, limit.');
    expect(note({ path: "a.ts", pages: "", encoding: null, raw: false })).toBeUndefined();
    const edits = editTool.parse({ file_path: "a", edits: [{ old_string: "x", new_string: "y" }] });
    expect(edits.ok ? "" : edits.error).toMatch(/old_string is missing.* It has no parameter "edits"\.$/);
  });

  test("what has none is refused in words that help", () => {
    const wrong = (tool: typeof readTool, input: unknown) => {
      const r = tool.parse(input);
      return r.ok ? "" : r.error;
    };
    expect(wrong(readTool, {})).toContain("file_path is missing");
    expect(wrong(readTool, { file_path: "a", offset: "ten" })).toContain('offset must be a number, not "ten"');
    expect(wrong(readTool, "a.ts")).toContain("takes a JSON object");
    expect(wrong(writeTool, { file_path: "a.ts" })).toContain("may have been cut");
    expect(wrong(editTool, { file_path: "a", old_string: "x", new_string: "x" })).toContain("the same");
  });
});

describe("Read", () => {
  test("numbers lines, goes on where it is told, and knows the file whole after all parts", async () => {
    const ctx = fresh(), path = join(ctx.root, "a.txt");
    writeFileSync(path, "one\r\ntwo\nthree\n");
    expect((await call(readTool, { file_path: "a.txt" }, ctx)).text).toBe("1\tone\n2\ttwo\n3\tthree");
    writeFileSync(path, Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join("\n"));
    const first = await call(readTool, { file_path: path }, ctx);
    expect(first.text).toContain("\n2000\tline 2000\n");
    expect(first.text).toContain("Lines 1 to 2000 of 5000. To go on, Read with offset 2001.");
    expect(ctx.files.seen(path)?.partial).toBe(true);
    await call(readTool, { file_path: path, offset: 4001 }, ctx);
    expect(ctx.files.seen(path)?.partial).toBe(true);
    await call(readTool, { file_path: path, offset: 2001 }, ctx);
    expect(ctx.files.seen(path)?.partial).toBe(false);
    expect(await call(readTool, { file_path: path, offset: 9000 }, ctx)).toMatchObject({ isError: true, text: expect.stringContaining("only 5000 lines") });
  });

  test("cuts long lines and large answers", async () => {
    const ctx = fresh(), path = join(ctx.root, "min.js");
    writeFileSync(path, `${"x".repeat(3_000_000)}\nend`);
    const got = await call(readTool, { file_path: path }, ctx);
    expect(got.text.length).toBeLessThan(2300);
    expect(got.text).toContain("[cut: the line has 3,000,000 characters]");
    expect(got.text).toContain("\n2\tend\n");
    writeFileSync(path, `${"y".repeat(1000)}\n`.repeat(500));
    const large = await call(readTool, { file_path: path }, ctx);
    expect(large.text.length).toBeLessThan(83_000);
    expect(large.text).toMatch(/Lines 1 to 79 of 500\. To go on, Read with offset 80/);
  });

  test("an answer is measured in tokens, and by the model's window", async () => {
    const ctx = fresh(), path = join(ctx.root, "zh.md");
    writeFileSync(path, `${"\u4e00\u884c\u4e2d\u6587".repeat(25)}\n`.repeat(2000));
    const cost = (got: { text: string }) => estimateTokens([], [got.text]);
    const got = await call(readTool, { file_path: path }, ctx);
    expect(cost(got)).toBeWithin(20_000, 26_000);
    expect(got.text).toMatch(/Lines 1 to (\d+) of 2000\. To go on, Read with offset/);
    writeFileSync(path, `${"word ".repeat(20)}\n`.repeat(2000));
    expect(cost(await call(readTool, { file_path: path }, ctx))).toBeWithin(20_000, 26_000);
    expect(cost(await call(readTool, { file_path: path }, { ...ctx, window: () => 32_000 }))).toBeWithin(3_500, 5_500);
    const found = await call(grepTool, { pattern: "word", output_mode: "content", head_limit: 0 }, { ...ctx, window: () => 32_000 });
    expect(cost(found)).toBeLessThan(5_500);
    expect(found.text).toContain("there are more");
  });

  test("a name that only looks the same is told, not opened", async () => {
    const ctx = fresh(), name = "Shot at 3.04.05\u202FPM.txt";
    writeFileSync(join(ctx.root, name), "x");
    writeFileSync(join(ctx.root, "\u201Cnotes\u201D.md"), "x");
    const got = await call(readTool, { file_path: "Shot at 3.04.05 PM.txt" }, ctx);
    expect(got).toMatchObject({ isError: true, text: expect.stringContaining(`Did you mean ${join(ctx.root, name)}? It has U+202F where you wrote U+0020`) });
    expect((await call(writeTool, { file_path: "a/Shot.txt", content: "" }, ctx)).isError).toBeUndefined();
    expect((await call(editTool, { file_path: '"notes".md', old_string: "x", new_string: "y" }, ctx)).text).toContain("It has U+201C (\u201C) where you wrote U+0022 (\")");
  });

  test("shows pictures, refuses binaries and directories, says what is close to a missing name", async () => {
    const ctx = fresh();
    writeFileSync(join(ctx.root, "p.png"), PNG);
    writeFileSync(join(ctx.root, "b.bin"), new Uint8Array([1, 0, 2]));
    writeFileSync(join(ctx.root, "empty"), "");
    writeFileSync(join(ctx.root, "config.ts"), "x");
    const picture = await call(readTool, { file_path: "p.png" }, ctx);
    expect(picture.content[1]).toMatchObject({ type: "image", source: { media_type: "image/png", data: PNG.toString("base64") } });
    expect(await call(readTool, { file_path: "b.bin" }, ctx)).toMatchObject({ isError: true, text: expect.stringContaining("binary file") });
    expect(await call(readTool, { file_path: "." }, ctx)).toMatchObject({ isError: true, text: expect.stringContaining("Use Glob") });
    expect((await call(readTool, { file_path: "empty" }, ctx)).text).toContain("empty");
    expect((await call(readTool, { file_path: "config.js" }, ctx)).text).toContain(`Did you mean ${join(ctx.root, "config.ts")}?`);
    expect((await call(readTool, { file_path: "no/where.ts" }, ctx)).text).toContain(`${ctx.root} is the last part that exists`);
  });

  test("refuses a picture that is too large to look at, or broken", async () => {
    const ctx = fresh();
    const png = (w: number, h: number) => {
      const b = new Uint8Array(PNG);
      new DataView(b.buffer).setUint32(16, w);
      new DataView(b.buffer).setUint32(20, h);
      return b;
    };
    const jpeg = (w: number, h: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x23, 0x28, ...Array(0x2326).fill(1), 0xff, 0xc4, 0, 3, 0, 0xff, 0xff, 0xc2, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0, 0xff, 0xd9]);
    const gif = (w: number, h: number) => new Uint8Array([...Buffer.from("GIF89a"), w & 255, w >> 8, h & 255, h >> 8, 0, 0, 0, 0x3b]);
    const webp = (kind: string, ...body: number[]) => new Uint8Array([...Buffer.from("RIFF"), 40, 0, 0, 0, ...Buffer.from(`WEBP${kind}`), 20, 0, 0, 0, ...body, ...Array(20 - body.length).fill(0)]);
    const le = (n: number) => [n & 255, n >> 8];
    const read = async (bytes: Uint8Array) => {
      writeFileSync(join(ctx.root, "p"), bytes);
      const got = await call(readTool, { file_path: "p" }, ctx);
      return got.isError ? got.text : "shown";
    };
    for (const make of [png, jpeg, gif, (w: number, h: number) => webp("VP8 ", 0, 0, 0, 0x9d, 1, 0x2a, ...le(w), ...le(h)), (w: number, h: number) => webp("VP8X", 0, 0, 0, 0, ...le(w - 1), 0, ...le(h - 1), 0)]) {
      expect(await read(make(1280, 8000))).toBe("shown");
      expect(await read(make(1280, 12000))).toMatch(/1280 x 12000 .*8000.*sips -Z 1600/s);
    }
    const bits = (1280 - 1) | ((12000 - 1) << 14);
    expect(await read(webp("VP8L", 0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, bits >>> 24))).toContain("1280 x 12000");
    for (const broken of [PNG.subarray(0, 40), PNG.subarray(0, 20), jpeg(1, 1).subarray(0, 60), png(0, 5)]) expect(await read(broken)).toContain("damaged");
  });

  test("reads UTF-16", async () => {
    const ctx = fresh();
    writeFileSync(join(ctx.root, "u.txt"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("héllo\nyou", "utf16le")]));
    expect((await call(readTool, { file_path: "u.txt" }, ctx)).text).toContain("1\théllo\n2\tyou");
  });
});

describe("Edit", () => {
  async function editing(content: string | Uint8Array, name = "f.ts") {
    const ctx = fresh(), path = join(ctx.root, name);
    writeFileSync(path, content);
    await call(readTool, { file_path: path }, ctx);
    return { ctx, path, edit: (old_string: string, new_string: string, more = {}) => call(editTool, { file_path: path, old_string, new_string, ...more }, ctx) };
  }

  test("replaces one place and shows it", async () => {
    const { path, edit } = await editing("a\nb\nc\nd\ne\nf\n");
    const got = await edit("c\n", "C $& $1\nC2\n");
    expect(await text(path)).toBe("a\nb\nC $& $1\nC2\nd\ne\nf\n");
    expect(got.text).toContain("3\tC $& $1\n4\tC2");
    expect(got.detail).toMatchObject({ filePath: path, structuredPatch: [{ oldStart: 1, newStart: 1, lines: [" a", " b", "-c", "+C $& $1", "+C2", " d", " e", " f"] }] });
  });

  test("refuses what was not read, or has changed since", async () => {
    const ctx = fresh(), path = join(ctx.root, "a");
    writeFileSync(path, "x");
    const change = () => call(editTool, { file_path: path, old_string: "x", new_string: "y" }, ctx);
    expect(await change()).toMatchObject({ isError: true, text: expect.stringContaining("have not read") });
    await call(readTool, { file_path: path }, ctx);
    utimesSync(path, new Date(), new Date(Date.now() + 5000));
    expect(await change()).toMatchObject({ isError: true, text: expect.stringContaining("changed since") });
    await call(readTool, { file_path: path }, ctx);
    expect((await change()).isError).toBeUndefined();
    expect(await text(path)).toBe("y");
  });

  test("wants one place, or replace_all", async () => {
    const { path, edit } = await editing("n = 1\nm = 2\nn = 3\n");
    expect(await edit("n = ", "k = ")).toMatchObject({ isError: true, text: expect.stringContaining("2 times (lines 1, 3)") });
    expect((await edit("n = ", "k = ", { replace_all: "true" })).text).toContain("Replaced 2 places");
    expect(await text(path)).toBe("k = 1\nm = 2\nk = 3\n");
  });

  test("shows every place it replaced as it is now, up to a limit", async () => {
    const { edit } = await editing(Array.from({ length: 30 }, (_, i) => (i % 10 === 4 ? "old()" : `line ${i + 1}`)).join("\n"));
    const got = await edit("old()", "a()\nb()", { replace_all: true });
    expect(got.text).toEndWith("They now read:\n4\tline 4\n5\ta()\n6\tb()\n7\tline 6\n[…]\n15\tline 14\n16\ta()\n17\tb()\n18\tline 16\n[…]\n26\tline 24\n27\ta()\n28\tb()\n29\tline 26");
    // Places side by side are shown once, and one line with many of them is one row.
    const near = await editing("x x\nx\nend\n");
    expect((await near.edit("x", "y", { replace_all: true })).text).toEndWith("Replaced 3 places in " + near.path + ". They now read:\n1\ty y\n2\ty\n3\tend");
    const many = await editing("x\n-\n-\n-\n".repeat(1000));
    const all = (await many.edit("x", "y", { replace_all: true })).text;
    expect(all).toMatch(/\n\[\d+ more places, not shown\]$/);
    expect(all.split("\n").length).toBeLessThan(50);
  });

  test("places that overlap are two places", async () => {
    const { path, edit } = await editing("foo\nfoo\nfoo\n");
    expect(await edit("foo\nfoo\n", "bar\n")).toMatchObject({ isError: true, text: expect.stringContaining("2 times (lines 1, 2)") });
    expect(await text(path)).toBe("foo\nfoo\nfoo\n");
    expect((await edit("foo\nfoo\n", "bar\n", { replace_all: true })).isError).toBeUndefined();
    expect(await text(path)).toBe("bar\nfoo\n");
  });

  test("draws the changes of one line once, and stays small for a file of one long line", async () => {
    const few = await editing("a x b x\nc\nd x\n");
    expect((await few.edit("x", "why", { replace_all: true })).detail).toMatchObject({ structuredPatch: [
      { oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: ["-a x b x", "+a why b why", " c", " d x", " "] },
      { oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: [" a x b x", " c", "-d x", "+d why", " "] },
    ] });
    const line = `let v=1;${"x".repeat(1990)};\n`.repeat(100).replaceAll("\n", "");
    const { path, edit } = await editing(line);
    const got = await edit("let v=1", "let w=2", { replace_all: true });
    expect(got.text).toContain("Replaced 100 places");
    expect(await text(path)).toBe(line.replaceAll("let v=1", "let w=2"));
    expect(JSON.stringify(got.detail).length).toBeLessThan(20_000);
    const lines = await editing(`${"y".repeat(1500)}\n`.repeat(1000));
    const whole = `${"y".repeat(1500)}\n`.repeat(900);
    expect(JSON.stringify((await lines.edit(whole, whole.replaceAll("y", "z"), { replace_all: true })).detail).length).toBeLessThan(1_000_000);
  });

  test("keeps line endings, the byte order mark and the mode", async () => {
    const { path, edit } = await editing("\uFEFFone\r\ntwo\r\nbare\nthree\r\n");
    chmodSync(path, 0o755);
    expect((await edit("two\nbare", "2\n2b")).isError).toBeUndefined();
    expect(await Bun.file(path).bytes()).toEqual(new TextEncoder().encode("\uFEFFone\r\n2\r\n2b\nthree\r\n"));
    if (!WINDOWS) expect(statSync(path).mode & 0o777).toBe(0o755);
  });

  test("says what is nearest when nothing matches", async () => {
    const { edit } = await editing('function add(a, b) {\n\treturn a + b;\n}\nconst s = "hi";\nconst t = `it’s`;\n');
    expect((await edit("  return a + b;", "x")).text).toMatch(/indentation differ.* at line 2:\n\treturn a \+ b;/s);
    expect((await edit("const s = “hi”;", "x")).text).toContain('quotation marks, dashes or special spaces differ');
    expect((await edit("function add(a, b, c) {\n\treturn a + b;", "x")).text).toMatch(/first line that differs is line 1\..*at lines 1 to 2/s);
    expect((await edit("return b\\n}", "x")).text).toContain("not in");
    expect((await edit("}\\nconst s", "x")).text).toContain("extra backslashes");
    expect((await edit("gone", 'const s = "hi";')).text).toContain("already (line 4)");
    expect((await edit("zzzzqqqq", "x")).text).toContain("Nothing in the file looks like it");
  });

  test("names the character that differs when the text looks the same", async () => {
    const { edit } = await editing("const a\u200B = 1;\n\u4F60\u597D\uFF0C\u4E16\u754C\uFF01\n\u1112\u1161\u11AB\nit\u2019s\nok \u2714\uFE0F done\na\u00A0b c\n");
    const miss = async (old: string) => (await edit(old, "x")).text;
    expect(await miss("const a = 1;")).toMatch(/look alike.*Line 1 has U\+200B where old_string has U\+0020/s);
    expect(await miss("a = 1")).toContain("Line 1 has U+200B where old_string has U+0020");
    expect(await miss("\u4F60\u597D,\u4E16\u754C!")).toContain("Line 2 has U+FF0C (\uFF0C) where old_string has U+002C (,)");
    expect(await miss("\uD55C")).toContain("Line 3 has U+1112");
    expect(await miss("it\\u2019s")).toContain("Line 4 has U+2019 (\u2019) where old_string has U+005C (\\)");
    expect(await miss("ok \u2714 done")).toContain("Line 5 has U+FE0F where old_string has U+0020");
    expect(await miss("done\u00A0")).not.toContain("U+");
    expect(await miss("a  =")).not.toContain("where old_string has nothing");
    expect(await miss("a b c")).toContain("Line 6 has U+00A0 where old_string has U+0020");
  });

  test("takes Read's line numbers out", async () => {
    expect(withoutNumbers("  1\ta\n2\t\n3→b")).toBe("a\n\nb");
    expect(withoutNumbers("1\ta\nb")).toBeNull();
    const { path, edit } = await editing("a\n  b\nc\n");
    expect((await edit("2\t  b\n3\tc", "2\t  B\n3\tc")).text).toContain("leave them out");
    expect(await text(path)).toBe("a\n  B\nc\n");
  });

  test("two edits of one file at once are both kept", async () => {
    const { path, edit } = await editing("1\n2\n3\n");
    const all = await Promise.all([edit("1", "one"), edit("2", "two"), edit("3", "three")]);
    expect(all.some((r) => r.isError)).toBe(false);
    expect(await text(path)).toBe("one\ntwo\nthree\n");
  });

  test("leaves a read-only file alone, and a file its group", async () => {
    if (WINDOWS) return;
    const { ctx, path, edit } = await editing("x\n");
    chmodSync(path, 0o444);
    await expect(edit("x", "y")).rejects.toThrow("read-only");
    await expect(call(writeTool, { file_path: path, content: "y" }, ctx)).rejects.toThrow("read-only");
    expect(await text(path)).toBe("x\n");
    chmodSync(path, 0o640);
    const own = statSync(path).gid, other = process.getgroups!().find((g) => g !== own);
    if (other === undefined) return;
    chownSync(path, process.getuid!(), other);
    expect((await edit("x", "y")).isError).toBeUndefined();
    expect(statSync(path)).toMatchObject({ gid: other });
    expect(statSync(path).mode & 0o777).toBe(0o640);
  });

  test("goes through a link, and leaves nothing beside the file", async () => {
    if (WINDOWS) return;
    const { ctx, path, edit } = await editing("x\n");
    symlinkSync(path, join(ctx.root, "link"));
    linkSync(path, join(ctx.root, "hard"));
    expect((await call(editTool, { file_path: "link", old_string: "x", new_string: "y" }, ctx)).isError).toBeUndefined();
    expect(lstatSync(join(ctx.root, "link")).isSymbolicLink()).toBe(true);
    expect(await text(join(ctx.root, "hard"))).toBe("y\n");
    await edit("y", "z");
    expect(readdirSync(ctx.root).sort()).toEqual(["f.ts", "hard", "link"]);
  });

  test("an empty old_string makes a new file, and other encodings are refused", async () => {
    const ctx = fresh();
    expect((await call(editTool, { file_path: "new/a.txt", old_string: "", new_string: "hi" }, ctx)).text).toContain("Created");
    expect(await text(join(ctx.root, "new/a.txt"))).toBe("hi");
    expect((await call(editTool, { file_path: "new/a.txt", old_string: "", new_string: "ho" }, ctx)).text).toContain("old_string is empty");
    const { edit } = await editing(new Uint8Array([0xc4, 0xe3, 0x0a]));
    expect((await edit("a", "b")).text).toContain("not UTF-8");
  });
});

describe("Write", () => {
  test("creates with directories, and replaces only what was read whole", async () => {
    const ctx = fresh(), path = join(ctx.root, "d/e/a.txt");
    expect((await call(writeTool, { file_path: "d/e/a.txt", content: "a\nb\n" }, ctx)).text).toBe(`Created ${path} (2 lines).`);
    expect((await call(writeTool, { file_path: path, content: "a\nc\n" }, ctx)).detail).toMatchObject({ type: "update", structuredPatch: [{ lines: [" a", "-b", "+c", " "] }] });
    const other = join(ctx.root, "o.txt");
    writeFileSync(other, "1\n2\n3\n");
    expect((await call(writeTool, { file_path: other, content: "x" }, ctx)).text).toContain("have not read");
    await call(readTool, { file_path: other, limit: 1 }, ctx);
    expect((await call(writeTool, { file_path: other, content: "x" }, ctx)).text).toContain("only a part");
    await call(readTool, { file_path: other }, ctx);
    expect((await call(writeTool, { file_path: other, content: "x" }, ctx)).isError).toBeUndefined();
    mkdirSync(join(ctx.root, "dir"));
    expect((await call(writeTool, { file_path: "dir", content: "x" }, ctx)).text).toContain("is a directory");
  });

  test("replaces nothing that Read could not show", async () => {
    const ctx = fresh(), path = join(ctx.root, "f.txt");
    const write = () => call(writeTool, { file_path: path, content: "new\n" }, ctx);
    for (const bytes of [new Uint8Array([0x2f, 0x2f, 0xc4, 0xe3, 0x0a]), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hi\n", "utf16le")]), PNG]) {
      writeFileSync(path, bytes);
      await call(readTool, { file_path: path }, ctx);
      expect(await write()).toMatchObject({ isError: true, text: expect.stringContaining("not UTF-8 text") });
      expect(await Bun.file(path).bytes()).toEqual(new Uint8Array(bytes));
    }
    // On purpose: the old file goes first.
    rmSync(path);
    expect((await write()).text).toContain("Created");

    writeFileSync(path, `a = 1\n${"x".repeat(5000)}\n`);
    expect((await call(readTool, { file_path: path }, ctx)).text).toContain("Long lines were cut");
    expect(await write()).toMatchObject({ isError: true, text: expect.stringContaining("only a part") });
    expect((await call(editTool, { file_path: path, old_string: "a = 1", new_string: "a = 2" }, ctx)).isError).toBeUndefined();
    expect(await text(path)).toBe(`a = 2\n${"x".repeat(5000)}\n`);
  });

  test("what a client draws of a very large change is bounded", async () => {
    const ctx = fresh(), path = join(ctx.root, "data.json");
    await call(writeTool, { file_path: path, content: "x".repeat(2_000_000) }, ctx);
    const got = await call(writeTool, { file_path: path, content: "z".repeat(2_000_000) }, ctx);
    expect(got.detail).toMatchObject({ structuredPatch: [{ oldStart: 1, newStart: 1 }] });
    expect(JSON.stringify(got.detail).length).toBeLessThan(10_000);
    await call(writeTool, { file_path: path, content: "line\n".repeat(200_000) }, ctx);
    expect((await call(writeTool, { file_path: path, content: "other\n".repeat(200_000) }, ctx)).detail).toMatchObject({ structuredPatch: [] });
  });

  test("keeps the line endings a file has", async () => {
    const ctx = fresh(), path = join(ctx.root, "w.txt");
    writeFileSync(path, "a\r\nb\r\n");
    await call(readTool, { file_path: path }, ctx);
    await call(writeTool, { file_path: path, content: "a\nc\n" }, ctx);
    expect(await text(path)).toBe("a\r\nc\r\n");
  });
});
