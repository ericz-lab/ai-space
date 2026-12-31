import { afterAll, expect, test } from "bun:test";
import { closeSync, existsSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../testing.ts";
import { cutMiddle, fitResult, OutputFile, plainText } from "./output.ts";

const home = mkdtempSync(join(tmpdir(), "harness-output-"));
afterAll(() => removeTemp(home));
const where = (toolUseId: string) => ({ home, sessionId: "s/../1", toolUseId });

test("colours go, and a progress line keeps its last state", () => {
  expect(plainText("\x1b[31mred\x1b[0m\r\n10%\r50%\r100%\ndone\x07")).toBe("red\n100%\ndone");
});

test("a progress line and a long line cost one pass over the text", () => {
  // Each took more than ten seconds, with the whole harness waiting.
  const long = "x".repeat(240_000), returns = "\r".repeat(240_000), at = performance.now();
  expect(plainText(`10%\r${long}`) === long).toBe(true);
  expect(plainText(`${returns}x`)).toBe("x");
  expect(performance.now() - at).toBeLessThan(2000);
});

test("a long text keeps its lines at both ends", () => {
  const text = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
  const cut = cutMiddle(text, 1000, "/f.txt");
  expect(cut.length).toBeLessThan(1200);
  expect(cut).toStartWith("line 0\nline 1\n");
  expect(cut).toEndWith("\nline 999");
  expect(cut).toMatch(/\n\n\[\.\.\. [\d,]+ characters left out here\. The whole output is in \/f\.txt: Grep it, or Read it with offset and limit\.\]\n\nline \d+\n/);
  expect(cutMiddle("short", 1000)).toBe("short");
});

test("the whole of a cut result is in its file", async () => {
  const text = "ab\n".repeat(20_000), got = await fitResult(where("t1"), text);
  const path = /whole output is in (\S+):/.exec(got)![1]!;
  expect(path).toStartWith(join(home, "outputs"));
  expect(await Bun.file(path).text()).toBe(text);
  expect(await fitResult(where("t2"), "x")).toBe("x");
});

test("a command's output is read from its file, also in parts and between characters", async () => {
  const file = new OutputFile(where("t3"));
  file.write(new TextEncoder().encode("héllo\n"));
  expect(file.text()).toBe("héllo\n");
  expect(file.slice(2, 7)).toBe("llo\n");
  const seen = file.bytes;
  file.write(new TextEncoder().encode("more"));
  file.close();
  expect(file.text(100, seen)).toBe("more");
  file.remove();
  expect(existsSync(file.path)).toBe(false);
  const large = new OutputFile(where("t4"));
  for (let i = 0; i < 20_000; i++) large.write(new TextEncoder().encode(`row ${i} 你好\n`));
  const text = large.text(3000);
  expect(text.length).toBeLessThan(3400);
  expect(text).toStartWith("row 0 你好\n");
  expect(text).toEndWith("row 19999 你好\n");
  expect(text).not.toContain("\uFFFD");
  large.close();
});

/** A home that takes no output files: `outputs` is a file, as on a full or closed disk. */
const closedHome = () => {
  const closed = mkdtempSync(join(home, "closed-"));
  writeFileSync(join(closed, "outputs"), "");
  return closed;
};

test("output that no file takes is kept in memory, its last part when it is long", async () => {
  const file = new OutputFile({ ...where("t5"), home: closedHome() });
  expect([file.text(), file.problem]).toEqual(["", ""]);
  file.write(new TextEncoder().encode("héllo\n"));
  expect(file.text()).toBe("héllo\n");
  expect(file.slice(2, 7)).toBe("llo\n");
  expect(file.problem).toContain("could not be kept in a file");
  for (let i = 0; i < 60_000; i++) file.write(new TextEncoder().encode(`row ${i} 你好\n`));
  const seen = file.bytes;
  const text = file.text(3000);
  expect(text).toEndWith("row 59999 你好\n");
  expect(text).toMatch(/\[\.\.\. about [\d,]+ bytes left out here\.\]/);
  expect(text).not.toContain("\uFFFD");
  // What is gone is not put together with what is left.
  expect(file.slice(0, 100)).toBe("");
  file.write(new TextEncoder().encode("more"));
  expect(file.text(100, seen)).toBe("more");
  // One part longer than all that is kept.
  file.write(new TextEncoder().encode(`${"x".repeat(1_000_000)}end`));
  expect(file.text()).toEndWith("xend");
  file.remove();
  expect(await fitResult({ ...where("t6"), home: closedHome() }, "ab\n".repeat(20_000))).toMatch(/characters left out here\.\]/);
});

test("a disk that fills up while a command writes: the start from the file, the rest from memory", () => {
  const file = new OutputFile(where("t7")), write = (s: string) => file.write(new TextEncoder().encode(s));
  write("one 你");
  // Opened for reading only, every further write fails.
  closeSync(Reflect.get(file, "fd"));
  Reflect.set(file, "fd", openSync(file.path, "r"));
  write("好 two\n");
  write("three\n");
  expect(file.text()).toBe("one 你好 two\nthree\n");
  expect(file.slice(4, 10)).toBe("你好");
  expect(file.text(100, 10)).toBe(" two\nthree\n");
  expect(file.problem).toContain("could not be kept in a file");
  for (let i = 0; i < 60_000; i++) write(`row ${i}\n`);
  const text = file.text(3000);
  expect(text).toStartWith("one 你\n\n[... about");
  expect(text).toEndWith("row 59999\n");
  file.close();
  expect(file.text(3000)).toBe(text);
  file.remove();
  expect(existsSync(file.path)).toBe(false);
});
