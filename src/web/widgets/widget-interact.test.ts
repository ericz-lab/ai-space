import { afterEach, expect, test } from "bun:test";
import { loadView, saveView } from "./widget-interact.ts";

const store = new Map<string, string>();
const fakeStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
afterEach(() => {
  store.clear();
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

test("the chosen view is kept per widget and falls back to the first when gone", () => {
  (globalThis as { localStorage?: unknown }).localStorage = fakeStorage;
  expect(loadView("usage/spend", ["today", "7d"])).toBe("today");
  saveView("usage/spend", "7d");
  saveView("other/w", "b");
  expect(loadView("usage/spend", ["today", "7d"])).toBe("7d");
  expect(loadView("usage/spend", ["today", "30d"])).toBe("today");
  expect(JSON.parse(store.get("panel-widget-views")!)).toEqual({ "usage/spend": "7d", "other/w": "b" });
  store.set("panel-widget-views", "not json");
  expect(loadView("usage/spend", ["today", "7d"])).toBe("today");
});

test("without storage the first view is used and saving does not throw", () => {
  expect(loadView("usage/spend", ["today", "7d"])).toBe("today");
  expect(() => saveView("usage/spend", "7d")).not.toThrow();
});
