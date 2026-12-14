import { expect, test } from "bun:test";
import { newerVersion } from "./version-compare.ts";

test("versions compare by number, part by part", () => {
  expect(newerVersion("0.10.0", "0.9.9")).toBe(true);
  expect(newerVersion("1.10.0", "1.9.9")).toBe(true);
  expect(newerVersion("0.2.0", "0.2.1")).toBe(false);
  expect(newerVersion("0.9.0", "1.0.0")).toBe(false);
  expect(newerVersion("1.0.0", "1.0.0")).toBe(false);
});

test("a leading v is dropped", () => {
  expect(newerVersion("v1.0.0", "1.0.0")).toBe(false);
  expect(newerVersion("1.0.0", "v1.0.0")).toBe(false);
  expect(newerVersion("v1.0.1", "1.0.0")).toBe(true);
});

// The app catalog's and the studio's copies split on "." only, so a suffix made the patch NaN and
// every comparison false; the command's copy ignored the suffix. The suffix is ignored.
test("a pre-release or build suffix is ignored", () => {
  expect(newerVersion("1.2.3-dev.abc", "1.2.2")).toBe(true);
  expect(newerVersion("1.2.0-beta", "1.1.9")).toBe(true);
  expect(newerVersion("1.2.0", "1.2.0-beta")).toBe(false);
  expect(newerVersion("1.2.0-beta", "1.2.0")).toBe(false);
  expect(newerVersion("1.2.3+build.7", "1.2.2")).toBe(true);
});

test("a missing part counts as 0", () => {
  expect(newerVersion("1.2", "1.2.0")).toBe(false);
  expect(newerVersion("1.2.1", "1.2")).toBe(true);
});
