import { expect, test } from "bun:test";
import { everyText, iso, scheduleText, targetText } from "./task-view.ts";

// The pure text helpers every task verb prints with, over every kind they know. What the verbs do
// with them (lookup, questions, bodies) is in the golden transcripts of task.test.ts and app.test.ts.

test("everyText: the largest whole unit, for every unit and a value off each", () => {
  const units: [number, string][] = [[86_400_000, "d"], [3_600_000, "h"], [60_000, "m"], [1000, "s"], [1, "ms"]];
  for (const [i, [size, unit]] of units.entries()) {
    for (const n of [1, 2, 7]) {
      // n of this unit, when n is not a whole number of the next larger one.
      const larger = units[i - 1]?.[0];
      if (larger && (n * size) % larger === 0) continue;
      expect(everyText(n * size)).toBe(`${n}${unit}`);
    }
  }
  expect(everyText(25 * 3_600_000)).toBe("25h");
  expect(everyText(90_000)).toBe("90s");
  expect(everyText(1500)).toBe("1500ms");
  expect(everyText(48 * 3_600_000)).toBe("2d");
});

test("scheduleText and targetText: every kind", () => {
  expect(scheduleText(undefined)).toBe("");
  expect(scheduleText({ kind: "manual" })).toBe("manual");
  expect(scheduleText({ kind: "at", at: "2026-04-01T08:00:00Z" })).toBe("at 2026-04-01T08:00:00Z");
  expect(scheduleText({ kind: "every", everyMs: 900_000 })).toBe("every 15m");
  expect(scheduleText({ kind: "cron", expr: "0 7 * * *" })).toBe("cron 0 7 * * *");
  expect(scheduleText({ kind: "cron", expr: "0 7 * * *", tz: "Asia/Shanghai" })).toBe("cron 0 7 * * * Asia/Shanghai");
  expect(targetText({ kind: "http", url: "/x" })).toBe("http GET /x");
  expect(targetText({ kind: "http", method: "POST" })).toBe("http POST ");
  expect(targetText({ kind: "command", command: "bun a.ts" })).toBe("command bun a.ts");
  expect(targetText({ kind: "command" })).toBe("command ");
  expect(targetText({ kind: "agent", runtime: "claude", model: "haiku" })).toBe("agent claude");
  expect(targetText({ kind: "agent", model: "haiku" })).toBe("agent haiku");
  expect(targetText({ kind: "agent" })).toBe("agent");
  expect(targetText({ kind: "webhook" })).toBe("webhook");
});

test("iso: epoch milliseconds or a string, as given", () => {
  expect(iso(undefined)).toBeUndefined();
  expect(iso(0)).toBe("1970-01-01T00:00:00.000Z");
  expect(iso("2026-03-01T12:00:00Z")).toBe("2026-03-01T12:00:00Z");
});
