import { afterEach, expect, test } from "bun:test";
import { reducedMotion, scrollBehavior } from "./motion.ts";

const g = globalThis as { matchMedia?: unknown };
const real = g.matchMedia;
afterEach(() => {
  g.matchMedia = real;
});
const prefers = (reduce: boolean) => {
  g.matchMedia = (q: string) => ({ matches: reduce && q === "(prefers-reduced-motion: reduce)" });
};

test("follows the system's reduced-motion setting", () => {
  prefers(true);
  expect(reducedMotion()).toBe(true);
  expect(scrollBehavior()).toBe("auto");
  prefers(false);
  expect(reducedMotion()).toBe(false);
  expect(scrollBehavior()).toBe("smooth");
});

test("no matchMedia means full motion, not a throw", () => {
  g.matchMedia = undefined;
  expect(reducedMotion()).toBe(false);
  expect(scrollBehavior()).toBe("smooth");
});
