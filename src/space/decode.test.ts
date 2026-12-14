import { describe, expect, test } from "bun:test";
import {
  array,
  bodyFields,
  boolean,
  type Decoder,
  DecodeError,
  decode,
  decodeValue,
  fields,
  int,
  lenient,
  mapping,
  nullable,
  number,
  object,
  oneOf,
  optional,
  record,
  refine,
  string,
  tagged,
  text,
  unknown,
  withDefault,
} from "./decode.ts";
import { MAX_UNPACKED_BYTES, type PackageIndex, parsePackageIndex } from "./packages/contract.ts";

/** The message a decoder throws for `raw`, or null when it decodes. */
function failure<T>(d: Decoder<T>, raw: unknown): string | null {
  try {
    d(raw, "$");
    return null;
  } catch (e) {
    expect(e).toBeInstanceOf(DecodeError);
    return (e as Error).message;
  }
}

describe("scalars", () => {
  test("accept their type and name the path otherwise", () => {
    expect(string("a", "$")).toBe("a");
    expect(boolean(false, "$")).toBe(false);
    expect(number(1.5, "$")).toBe(1.5);
    expect(failure(string, 1)).toBe("$ must be a string");
    expect(failure(boolean, "true")).toBe("$ must be a boolean");
    expect(failure(number, Number.NaN)).toBe("$ must be a number");
    expect(failure(int(0, 10), 11)).toBe("$ must be an integer from 0 to 10");
    expect(failure(int(), 1.5)).toContain("must be an integer");
    expect(failure(oneOf(["a", "b"]), "c")).toBe("$ must be one of a, b");
    expect(() => text(" padded", "name")).toThrow("name must be a non-empty string");
  });

  test("mapping refuses an unknown key and a non-object", () => {
    expect(mapping({ a: 1 }, "doc", ["a", "b"])).toEqual({ a: 1 });
    expect(() => mapping({ c: 1 }, "doc", ["a"])).toThrow('doc has unknown key "c"');
    expect(() => mapping([1], "doc", ["a"])).toThrow("doc must be a mapping");
    expect(() => fields(null, "body")).toThrow("body must be an object");
  });
});

describe("objects", () => {
  const point = object({ x: number, y: number, label: optional(string), seen: withDefault(boolean, false) });

  test("decode named fields, drop unknown keys and leave absent optional fields out", () => {
    const p = point({ x: 1, y: 2, extra: true }, "$");
    expect(p).toEqual({ x: 1, y: 2, seen: false });
    expect("label" in p).toBe(false);
    expect(point({ x: 1, y: 2, label: "a", seen: true }, "$")).toEqual({ x: 1, y: 2, label: "a", seen: true });
  });

  test("report the path of the bad field", () => {
    expect(failure(object({ a: array(object({ b: string })) }), { a: [{ b: "x" }, { b: 2 }] })).toBe("$.a[1].b must be a string");
    expect(failure(record(int()), { ok: 1, "a b": "x" })).toBe('$["a b"] must be an integer from -9007199254740991 to 9007199254740991');
    expect(failure(point, [])).toBe("$ must be an object");
  });

  test("nullable reads null and absence as null; lenient drops a wrong value", () => {
    const d = object({ a: nullable(string), b: lenient(number) });
    expect(d({ b: "x" }, "$")).toEqual({ a: null });
    expect(d({ a: "s", b: 2 }, "$")).toEqual({ a: "s", b: 2 });
  });

  test("lenient passes on errors that are not decode errors", () => {
    const boom: Decoder<number> = () => {
      throw new TypeError("bug");
    };
    expect(() => lenient(boom)(1, "$")).toThrow(TypeError);
  });

  test("tagged unions pick the case by the tag", () => {
    const shape = tagged("kind", {
      circle: object({ kind: oneOf(["circle"]), r: number }),
      square: object({ kind: oneOf(["square"]), side: number }),
    });
    expect(shape({ kind: "circle", r: 1 }, "$")).toEqual({ kind: "circle", r: 1 });
    expect(failure(shape, { kind: "triangle" })).toBe("$.kind must be one of circle, square");
    expect(failure(shape, { kind: "square", side: "2" })).toBe("$.side must be a number");
  });

  test("refine adds a check with its own message", () => {
    const even = refine(int(), (n) => n % 2 === 0, "must be even");
    expect(even(4, "$")).toBe(4);
    expect(failure(even, 3)).toBe("$ must be even");
  });
});

describe("entry points", () => {
  test("decode names the source and the path", () => {
    const d = object({ apps: array(object({ app: string })) });
    expect(decode('{"apps":[{"app":"a"}]}', d, "peer seoul")).toEqual({ apps: [{ app: "a" }] });
    expect(() => decode('{"apps":[{"app":1}]}', d, "peer seoul")).toThrow("peer seoul: $.apps[0].app must be a string");
    expect(() => decode("{nope", d, "peer seoul")).toThrow(/^peer seoul: \$ is not JSON/);
    try {
      decode("[]", d, "a.json");
    } catch (e) {
      expect(e).toBeInstanceOf(DecodeError);
      expect((e as DecodeError).source).toBe("a.json");
      expect((e as DecodeError).path).toBe("$");
    }
  });

  test("decodeValue nests sources", () => {
    expect(() => decodeValue({ a: 1 }, (raw, path) => decodeValue(raw, object({ a: string }), "inner", path), "outer")).toThrow("outer: inner: $.a must be a string");
  });

  test("bodyFields reads an object body and nothing else", async () => {
    const body = (text: string) => bodyFields(new Request("http://x/", { method: "POST", body: text }));
    expect(await body('{"a":1}')).toEqual({ a: 1 });
    for (const t of ["", "nope", "[1]", '"s"', "5", "null"]) expect(await body(t)).toBeNull();
  });
});

// Property-style checks over seeded random values: no dependency, the same values on every run.

/** mulberry32: a small seeded generator. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

/** A random JSON value, biased toward the keys and shapes the package index uses. */
function json(r: () => number, depth = 0): unknown {
  const keys = ["format", "target", "os", "arch", "files", "path", "size", "sha256", "executable", "sourceIncluded", "x"];
  const k = depth > 3 ? Math.floor(r() * 5) : Math.floor(r() * 7);
  switch (k) {
    case 0: return null;
    case 1: return r() < 0.5;
    case 2: return pick(r, [0, 1, -1, 1.5, 2 ** 53, Math.floor(r() * 1000)]);
    case 3: return pick(r, ["", "any", "linux", "space.yaml", "a/../b", "x".repeat(64), "a".repeat(64)]);
    case 4: return pick(r, [[], {}]);
    case 5: return Array.from({ length: Math.floor(r() * 4) }, () => json(r, depth + 1));
    default: return Object.fromEntries(Array.from({ length: Math.floor(r() * 5) }, () => [pick(r, keys), json(r, depth + 1)]));
  }
}

/** A random valid package index. */
function packageIndex(r: () => number): PackageIndex {
  const portable = r() < 0.5;
  const names = new Set<string>(["space.yaml"]);
  const n = 1 + Math.floor(r() * 6);
  while (names.size < n) names.add(`${pick(r, ["src", "public", "lib"])}/${pick(r, ["a", "b", "c", "d"])}${Math.floor(r() * 100)}.${pick(r, ["ts", "js", "css"])}`);
  const hex = () => Array.from({ length: 64 }, () => "0123456789abcdef"[Math.floor(r() * 16)]).join("");
  return {
    format: 1,
    target: portable ? { os: "any", arch: "any" } : { os: pick(r, ["linux", "darwin"] as const), arch: pick(r, ["x64", "arm64"] as const) },
    sourceIncluded: r() < 0.5,
    files: [...names].map((path) => ({ path, size: Math.floor(r() * MAX_UNPACKED_BYTES / 100), sha256: hex(), executable: path !== "space.yaml" && r() < 0.2 })),
  };
}

const packageDecoder: Decoder<PackageIndex> = (raw) => parsePackageIndex(raw);

describe("properties", () => {
  test("a package index survives encode and decode unchanged", () => {
    const r = rng(1);
    for (let i = 0; i < 300; i++) {
      const index = packageIndex(r);
      expect(decode(JSON.stringify(index), packageDecoder, "package.json")).toEqual(index);
    }
  });

  test("any JSON value either decodes or throws a DecodeError, never another error", () => {
    const r = rng(2);
    const decoders: Decoder<unknown>[] = [
      packageDecoder,
      object({ format: int(), target: optional(object({ os: oneOf(["any", "linux"]), arch: string })), files: array(object({ path: string, size: lenient(number) })) }),
      tagged("os", { any: object({ os: string }), linux: record(unknown) }),
      record(nullable(array(boolean))),
    ];
    let decoded = 0;
    for (let i = 0; i < 2000; i++) {
      const raw = json(r);
      const text = JSON.stringify(raw);
      for (const d of decoders) {
        try {
          decode(text, d, "random");
          decoded++;
        } catch (e) {
          if (!(e instanceof DecodeError)) throw new Error(`${text} threw ${String(e)}`);
        }
      }
    }
    expect(decoded).toBeGreaterThan(0);
  });
});
