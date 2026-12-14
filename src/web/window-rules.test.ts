import { describe, expect, test } from "bun:test";
import { acceptsEscape, cycleTarget, escapeOutcome, scrimCloses, topLayer } from "./window-rules.ts";

describe("which layer takes the keys", () => {
  test("the newest window, and any dialog above every window", () => {
    expect(topLayer([])).toBeUndefined();
    const a = { kind: "window" as const, order: 1 };
    const b = { kind: "window" as const, order: 2 };
    const d = { kind: "dialog" as const, order: 0 };
    expect(topLayer([a, b])).toBe(b);
    expect(topLayer([b, a])).toBe(b);
    // A dialog mounted with its window registers first (child effects run first); it still wins.
    expect(topLayer([d, a, b])).toBe(d);
    const d2 = { kind: "dialog" as const, order: 3 };
    expect(topLayer([d, d2, b])).toBe(d2);
  });
});

describe("Escape", () => {
  const key = (over: Partial<{ key: string; defaultPrevented: boolean; isComposing: boolean; keyCode: number }> = {}) => ({ key: "Escape", defaultPrevented: false, isComposing: false, keyCode: 27, ...over });

  test("is ignored when something inside took it, while composing, and for other keys", () => {
    expect(acceptsEscape(key())).toBe(true);
    expect(acceptsEscape(key({ defaultPrevented: true }))).toBe(false);
    expect(acceptsEscape(key({ isComposing: true }))).toBe(false);
    // Safari ends a composition with keyCode 229 and isComposing already false.
    expect(acceptsEscape(key({ keyCode: 229 }))).toBe(false);
    expect(acceptsEscape(key({ key: "Enter" }))).toBe(false);
  });

  test("a dialog cancels first, unless it is busy", () => {
    expect(escapeOutcome({ kind: "dialog", cancellable: true }, false)).toBe("cancel");
    expect(escapeOutcome({ kind: "dialog", cancellable: false }, false)).toBe("none");
  });

  test("a window steps back inside itself, then closes", () => {
    expect(escapeOutcome({ kind: "window", page: false }, true)).toBe("stepped");
    expect(escapeOutcome({ kind: "window", page: false }, false)).toBe("close");
  });

  test("a page steps back but never closes", () => {
    expect(escapeOutcome({ kind: "window", page: true }, true)).toBe("stepped");
    expect(escapeOutcome({ kind: "window", page: true }, false)).toBe("none");
  });
});

describe("the scrim", () => {
  test("closes on a press that started on it, unless guarded or a page", () => {
    expect(scrimCloses({ pressedOnScrim: true, page: false, guarded: false })).toBe(true);
    expect(scrimCloses({ pressedOnScrim: true, page: false, guarded: true })).toBe(false);
    expect(scrimCloses({ pressedOnScrim: true, page: true, guarded: false })).toBe(false);
    // A drag from a text field that ends over the scrim is not a click on it.
    expect(scrimCloses({ pressedOnScrim: false, page: false, guarded: false })).toBe(false);
  });
});

describe("Tab inside a window", () => {
  test("wraps at both ends and leaves the middle to the browser", () => {
    expect(cycleTarget(3, 2, false)).toBe(0);
    expect(cycleTarget(3, 0, true)).toBe(2);
    expect(cycleTarget(3, 1, false)).toBeNull();
    expect(cycleTarget(3, 1, true)).toBeNull();
    expect(cycleTarget(3, 0, false)).toBeNull();
  });

  test("from the surface (or outside) goes to the first, or with Shift the last", () => {
    expect(cycleTarget(3, -1, false)).toBe(0);
    expect(cycleTarget(3, -1, true)).toBe(2);
  });

  test("with nothing to focus keeps the focus on the surface", () => {
    expect(cycleTarget(0, -1, false)).toBe(-1);
    expect(cycleTarget(0, -1, true)).toBe(-1);
    expect(cycleTarget(1, 0, false)).toBe(0);
  });
});
