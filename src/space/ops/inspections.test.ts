import { expect, test } from "bun:test";
import type { CheckAssertion } from "../checks/spec.ts";
import type { CheckView } from "../panel/api.ts";
import { evaluate, inspect, valueAt } from "./inspections.ts";

/** 16:00 in Shanghai. */
const NOW = Date.parse("2026-12-26T08:00:00.000Z");
const today: CheckAssertion[] = [{ path: "$.last.at", operator: "today" }];
const at = (iso: string) => ({ last: { at: iso } });

test("a path walks objects and lists, and only what is their own", () => {
  expect(valueAt({ a: { b: [{ c: 1 }] } }, "$.a.b[0].c")).toBe(1);
  expect(valueAt({ a: 1 }, "$.a.b")).toBeUndefined();
  expect(valueAt({}, "$.constructor")).toBeUndefined();
});

test("done today, not due yet, late: by the check's own zone", () => {
  const c = { done: today, timezone: "Asia/Shanghai", due: "17:00" };
  // 01:00 on the 26th in Shanghai, still the 25th in UTC.
  expect(evaluate(c, at("2026-12-25T17:00:00Z"), NOW).state).toBe("done");
  expect(evaluate(c, at("2026-12-25T15:00:00Z"), NOW).state).toBe("pending");
  expect(evaluate({ ...c, due: "15:30" }, at("2026-12-25T15:00:00Z"), NOW).state).toBe("late");
});

test("a day the work is not expected is off; what cannot be read is unknown, never late", () => {
  const when: CheckAssertion[] = [{ path: "$.open", operator: "eq", value: true }];
  expect(evaluate({ done: today, when }, { open: false }, NOW).state).toBe("off");
  expect(evaluate({ done: today, when }, {}, NOW).state).toBe("unknown");
  expect(evaluate({ done: today }, at("2026-12-26 08:00"), NOW).state).toBe("unknown");
  expect(evaluate({ done: [{ path: "$.n", operator: "gt", value: 3 }] }, { n: "4" }, NOW).state).toBe("unknown");
});

test("an address that does not answer makes the check unknown, with the reason", async () => {
  const c = { id: "news/daily", app: "news", appTitle: "News", name: "daily", path: "/api/today", done: today, url: "" } as CheckView;
  const r = await inspect(c, () => Promise.reject(new Error("HTTP 500")), NOW);
  expect(r).toMatchObject({ id: "news/daily", title: "daily", state: "unknown", detail: expect.stringContaining("HTTP 500") });
});
