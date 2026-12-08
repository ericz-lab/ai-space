import { describe, expect, test } from "bun:test";
import { type Cast, castsOf, compare, counted, lowered, parseBaseline } from "./boundary-casts.ts";

const found = (text: string) => castsOf("src/space/a.ts", text).map((c) => `${c.line} ${c.source}`);

describe("castsOf", () => {
  test("finds parsed data cast to a shape", () => {
    const text = [
      "const a = JSON.parse(s) as A;",
      "const b = (await res.json()) as B;",
      "const c = (await req.json().catch(() => null)) as C | null;",
      "const d = Bun.YAML.parse(y) as D;",
      "const e = JSON.parse(s) as unknown as E;",
      "const f: F = JSON.parse(s);",
      "const g = ((await r.json()) ?? {}) as G;",
      "const h = (JSON.parse(s) as H[]).map(x);",
      "const i = <I>JSON.parse(s);",
      "const j = (await Bun.file(p).json()) as J;",
    ].join("\n");
    expect(found(text)).toEqual([
      "1 JSON.parse",
      "2 .json()",
      "3 .json()",
      "4 YAML.parse",
      "5 JSON.parse",
      "6 JSON.parse",
      "7 .json()",
      "8 JSON.parse",
      "9 JSON.parse",
      "10 .json()",
    ]);
  });

  test("leaves checked and opaque uses alone", () => {
    const text = [
      "const a: unknown = JSON.parse(s);",
      "const b = JSON.parse(s) as unknown;",
      "const c = decode(s, d, 'x');",
      "const e = parse(JSON.parse(s));",
      "const f = await bodyFields(req);",
      "const g = JSON.parse(s);",
      "const h = x.json(1) as H;",
      "const i = JSON.stringify(v) as string;",
      "const j = [1] as const;",
      "const k: any = JSON.parse(s);",
    ].join("\n");
    expect(found(text)).toEqual([]);
  });

  test("reads TSX", () => {
    expect(castsOf("src/web/A.tsx", "const a = <div>{(JSON.parse(s) as A).b}</div>;").map((c) => c.line)).toEqual([1]);
  });
});

describe("counted", () => {
  test("skips tests, test helpers, declarations, mobile and node_modules; takes backslash paths", () => {
    expect(counted("src/space/a.ts")).toBe(true);
    expect(counted("src\\space\\a.ts")).toBe(true);
    expect(counted("src\\space\\a.test.ts")).toBe(false);
    expect(counted("src/space/testing.ts")).toBe(false);
    expect(counted("src\\space\\runtimes\\testing-codex-stream.ts")).toBe(false);
    expect(counted("src/types.d.ts")).toBe(false);
    expect(counted("mobile/x.ts")).toBe(false);
    expect(counted("a/node_modules/b.ts")).toBe(false);
    expect(counted("README.md")).toBe(false);
  });
});

describe("the baseline", () => {
  const cast = (line: number): Cast => ({ line, source: "JSON.parse", code: "x" });

  test("a file over its count fails with each cast; one at its count passes", () => {
    const f = compare(new Map([["src/a.ts", [cast(1), cast(5)]], ["src/b.ts", [cast(2)]]]), { "src/a.ts": 1, "src/b.ts": 1 });
    expect(f.map((x) => x.file)).toEqual(["src/a.ts"]);
    expect(f[0]!.message).toContain("src/a.ts:5: JSON.parse");
  });

  test("a new file with a cast fails", () => {
    expect(compare(new Map([["src/new.ts", [cast(1)]]]), {}).map((x) => x.file)).toEqual(["src/new.ts"]);
  });

  test("a count that dropped is stale and fails until lowered", () => {
    const now = new Map([["src/a.ts", [cast(1)]]]);
    const base = { "src/a.ts": 3, "src/gone.ts": 2 };
    expect(compare(now, base).map((x) => x.message.split(";")[0])).toEqual(["src/a.ts: 1 unchecked cast(s), baseline 3", "src/gone.ts: 0 unchecked cast(s), baseline 2"]);
    expect(lowered(now, base)).toEqual({ "src/a.ts": 1 });
    expect(compare(now, lowered(now, base))).toEqual([]);
  });

  test("lowering never raises a count or adds a file", () => {
    expect(lowered(new Map([["src/a.ts", [cast(1), cast(2)]], ["src/b.ts", [cast(1)]]]), { "src/a.ts": 1 })).toEqual({ "src/a.ts": 1 });
  });

  test("paths spelled with backslashes, as on Windows, match the baseline", () => {
    const now = new Map([["src\\space\\a.ts", [cast(1)]]]);
    expect(compare(now, { "src/space/a.ts": 1 })).toEqual([]);
    expect(compare(new Map([["src/space/a.ts", [cast(1)]]]), parseBaseline('{"src\\\\space\\\\a.ts": 1}'))).toEqual([]);
    expect(lowered(now, { "src\\space\\a.ts": 2 })).toEqual({ "src/space/a.ts": 1 });
  });

  test("the file holds only positive integer counts", () => {
    expect(() => parseBaseline("[]")).toThrow("must be an object");
    expect(() => parseBaseline('{"a.ts": 0}')).toThrow("positive integer");
    expect(() => parseBaseline('{"a.ts": "1"}')).toThrow("positive integer");
  });
});
