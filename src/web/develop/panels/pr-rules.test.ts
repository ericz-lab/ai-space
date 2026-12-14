import { expect, test } from "bun:test";
import { CHECKS_FRESH_MS, checkKey, picksOf, stillTicked, wantsLookup } from "./pr-rules.ts";

const check = (name: string, state: "failing" | "pending" | "passing" | "skipped", workflow = "CI") => ({ name, workflow, state });

test("opening the tab looks up only when nothing, or nothing fresh, is known", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  const at = (ms: number) => new Date(now - ms).toISOString();
  expect(wantsLookup({ branch: null, pr: null }, now)).toBe(false);
  expect(wantsLookup({ branch: "b", pr: null }, now)).toBe(true);
  // Counts from the tracker's timer, but no list yet: one lookup.
  expect(wantsLookup({ branch: "b", pr: {} }, now)).toBe(true);
  expect(wantsLookup({ branch: "b", pr: {}, checkList: { at: at(5_000) } }, now)).toBe(false);
  expect(wantsLookup({ branch: "b", pr: {}, checkList: { at: at(CHECKS_FRESH_MS + 1) } }, now)).toBe(true);
});

test("ticks: a check that passed since drops out; Send names the ticked failing ones, or all when none is ticked", () => {
  const before = [check("test (linux)", "failing"), check("test (windows)", "failing"), check("lint", "failing", "Lint")];
  const ticked = new Set([checkKey(before[0]!), checkKey(before[2]!)]);
  expect(picksOf(ticked, before)).toEqual([{ name: "test (linux)", workflow: "CI" }, { name: "lint", workflow: "Lint" }]);
  const after = [check("test (linux)", "passing"), check("test (windows)", "failing"), check("lint", "failing", "Lint")];
  const kept = stillTicked(ticked, after);
  expect([...kept]).toEqual([checkKey(before[2]!)]);
  expect(picksOf(new Set(), after)).toBeUndefined();
  // The same name in two workflows are two checks.
  expect(checkKey(check("build", "failing", "A"))).not.toBe(checkKey(check("build", "failing", "B")));
});
