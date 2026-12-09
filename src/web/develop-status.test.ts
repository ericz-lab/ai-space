import { expect, test } from "bun:test";
import type { LimitView } from "./develop-api.ts";
import { filterSessions, limitLevel, needsYou, shownLimits, untilText, windowKey, withCount } from "./develop-status.ts";

const limit = (over: Partial<LimitView>): LimitView => ({ runtime: "claude", window: "five_hour", status: "allowed", utilization: null, resetsAt: null, at: "2026-12-09T00:00:00.000Z", ...over });

test("the Needs you filter and count: archived sessions are not counted", () => {
  const sessions = [{ state: "needs-you", archived: false }, { state: "needs-you", archived: true }, { state: "working", archived: false }, { state: "done", archived: false }] as const;
  expect(needsYou([...sessions])).toBe(1);
  expect(filterSessions([...sessions], "needs-you").map((s) => s.state)).toEqual(["needs-you", "needs-you"]);
  expect(filterSessions([...sessions], "all")).toHaveLength(4);
});

test("the tab's title carries the count, and loses it at 0", () => {
  expect(withCount("Develop · Space", 2)).toBe("(2) Develop · Space");
  expect(withCount("(2) Develop · Space", 3)).toBe("(3) Develop · Space");
  expect(withCount("(3) Develop · Space", 0)).toBe("Develop · Space");
});

test("time until a reset: minutes, hours, days; nothing once passed", () => {
  const now = Date.parse("2026-12-09T00:00:00.000Z");
  expect(untilText("2026-12-09T00:45:00.000Z", now)).toBe("45m");
  expect(untilText("2026-12-09T03:00:00.000Z", now)).toBe("3h");
  expect(untilText("2026-12-13T00:00:00.000Z", now)).toBe("4d");
  expect(untilText("2026-12-08T23:00:00.000Z", now)).toBeNull();
  expect(untilText(null, now)).toBeNull();
});

test("the meter: the window's word, its tone, the windows hit first", () => {
  expect(windowKey("five_hour")).toBe("develop.limit.fiveHour");
  expect(windowKey("seven_day_opus")).toBe("develop.limit.week");
  expect(windowKey("other")).toBeNull();
  expect(limitLevel(limit({ utilization: 0.5 }))).toEqual({ percent: 50, tone: "ok" });
  expect(limitLevel(limit({ status: "warning", utilization: null }))).toEqual({ percent: null, tone: "warn" });
  expect(limitLevel(limit({ utilization: 0.85 })).tone).toBe("warn");
  expect(limitLevel(limit({ status: "rejected" })).tone).toBe("hit");
  const shown = shownLimits([limit({ window: "a", utilization: 0.2 }), limit({ window: "b", status: "rejected" }), limit({ window: "c", utilization: 0.6 })]);
  expect(shown.map((l) => l.window)).toEqual(["b", "c", "a"]);
  expect(shownLimits([])).toEqual([]);
});

test("develop/fix-ui: the live region says a turn ended in the open session and a session needing you, once, and nothing on the first read", async () => {
  const { announcements } = await import("./develop-status.ts");
  type S = { id: number; state: "working" | "needs-you" | "done" | "failed" | "idle"; archived: boolean; title: string };
  const before = (list: S[]) => new Map(list.map((s) => [s.id, s.state]));
  const a: S = { id: 1, state: "working", archived: false, title: "Cart" };
  const b: S = { id: 2, state: "idle", archived: false, title: "Search" };
  expect(announcements(new Map(), [a, b], 1)).toEqual([]);
  expect(announcements(before([a, b]), [{ ...a, state: "done" }, b], 1)).toEqual([{ kind: "ended", title: "Cart" }]);
  expect(announcements(before([a, b]), [{ ...a, state: "failed" }, b], 1)).toEqual([{ kind: "failed", title: "Cart" }]);
  // Another session's turn ending is not said (the sidebar shows it); its needing you is.
  expect(announcements(before([a, b]), [{ ...a, state: "done" }, b], 2)).toEqual([]);
  expect(announcements(before([a, b]), [a, { ...b, state: "needs-you" }], 1)).toEqual([{ kind: "needs", title: "Search" }]);
  expect(announcements(before([a, b]), [a, { ...b, state: "needs-you", archived: true }], 1)).toEqual([]);
  // No change, nothing said again; read and marked idle after done, nothing.
  expect(announcements(before([a, b]), [a, b], 1)).toEqual([]);
  expect(announcements(before([{ ...a, state: "done" }]), [{ ...a, state: "idle" }], 1)).toEqual([]);
});
