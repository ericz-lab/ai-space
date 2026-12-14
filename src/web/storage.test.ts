import { describe, expect, test } from "bun:test";
import { type KV, browserStorage, stored, storedIn } from "./storage.ts";

const memory = (): KV & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};
const blocked: KV = {
  getItem: () => { throw new Error("blocked"); },
  setItem: () => { throw new Error("blocked"); },
  removeItem: () => { throw new Error("blocked"); },
};

describe("stored", () => {
  test("reads, writes and removes under the key given, unchanged", () => {
    const kv = memory();
    const s = storedIn(() => kv);
    expect(s.get("panel-prefs")).toBeNull();
    s.set("panel-prefs", "x");
    expect(kv.data.get("panel-prefs")).toBe("x");
    expect(s.get("panel-prefs")).toBe("x");
    s.remove("panel-prefs");
    expect(kv.data.has("panel-prefs")).toBe(false);
  });

  test("JSON round trip; absent or broken JSON reads as undefined", () => {
    const kv = memory();
    const s = storedIn(() => kv);
    expect(s.getJson("k")).toBeUndefined();
    s.setJson("k", { a: [1, "b"] });
    expect(kv.data.get("k")).toBe('{"a":[1,"b"]}');
    expect(s.getJson("k")).toEqual({ a: [1, "b"] });
    kv.data.set("k", "{not json");
    expect(s.getJson("k")).toBeUndefined();
  });

  test("blocked storage reads nothing and keeps nothing, without throwing", () => {
    const s = storedIn(() => blocked);
    expect(s.get("k")).toBeNull();
    expect(s.getJson("k")).toBeUndefined();
    expect(() => s.set("k", "v")).not.toThrow();
    expect(() => s.setJson("k", 1)).not.toThrow();
    expect(() => s.remove("k")).not.toThrow();
  });

  test("no storage at all (a test or a worker)", () => {
    const s = storedIn(() => null);
    expect(s.get("k")).toBeNull();
    expect(() => s.set("k", "v")).not.toThrow();
  });

  test("a getter that throws is the same as none", () => {
    const s = storedIn(() => { throw new Error("SecurityError"); });
    expect(s.get("k")).toBeNull();
    expect(() => s.set("k", "v")).not.toThrow();
  });

  test("the default works where the runtime has no localStorage", () => {
    if (typeof localStorage === "undefined") expect(browserStorage()).toBeNull();
    expect(() => stored.set("k", "v")).not.toThrow();
  });
});
