import { expect, test } from "bun:test";
import { type Centre, clampSplit, closeTab, initialCentre, keepCentre, pickTab, readCentre, showTab, toggleSplit } from "./centre-rules.ts";

const c0 = initialCentre();

test("showing a tab opens it in the focused pane, or beside the conversation when split", () => {
  const t = showTab(c0, "terminal");
  expect(t).toEqual({ open: ["chat", "terminal"], left: "terminal", right: null, focus: "left" });
  const split: Centre = { open: ["chat", "terminal"], left: "chat", right: "terminal", focus: "left" };
  expect(showTab(split, "preview")).toEqual({ open: ["chat", "terminal", "preview"], left: "chat", right: "preview", focus: "right" });
  // Shown already: its pane takes the focus, nothing moves.
  expect(showTab(split, "chat")).toEqual({ ...split, focus: "left" });
  expect(showTab(split, "terminal")).toEqual({ ...split, focus: "right" });
  // The conversation on the right: the new tab goes left.
  expect(showTab({ open: ["chat", "terminal"], left: "terminal", right: "chat", focus: "right" }, "preview")).toEqual({ open: ["chat", "terminal", "preview"], left: "preview", right: "chat", focus: "left" });
});

test("closing a tab never closes the conversation, and a pane that showed it falls back", () => {
  expect(closeTab(c0, "chat")).toBe(c0);
  expect(closeTab({ open: ["chat", "terminal"], left: "terminal", right: null, focus: "left" }, "terminal")).toEqual(c0);
  expect(closeTab({ open: ["chat", "terminal"], left: "chat", right: "terminal", focus: "right" }, "terminal")).toEqual(c0);
  expect(closeTab({ open: ["chat", "terminal", "preview"], left: "terminal", right: "preview", focus: "left" }, "terminal")).toEqual({ open: ["chat", "preview"], left: "chat", right: "preview", focus: "left" });
  expect(closeTab({ open: ["chat", "terminal", "preview"], left: "terminal", right: "chat", focus: "left" }, "terminal")).toEqual({ open: ["chat", "preview"], left: "preview", right: "chat", focus: "left" });
  expect(closeTab({ open: ["chat", "terminal"], left: "terminal", right: "chat", focus: "left" }, "terminal")).toEqual(c0);
  // Open but not shown: only the strip changes.
  expect(closeTab({ open: ["chat", "terminal", "preview"], left: "chat", right: null, focus: "left" }, "preview")).toEqual({ open: ["chat", "terminal"], left: "chat", right: null, focus: "left" });
});

test("splitting puts the conversation left and the tab shown beside it, opening the terminal when there is none; joining keeps the focused pane", () => {
  expect(toggleSplit(c0)).toEqual({ open: ["chat", "terminal"], left: "chat", right: "terminal", focus: "right" });
  expect(toggleSplit({ open: ["chat", "preview"], left: "chat", right: null, focus: "left" })).toEqual({ open: ["chat", "preview"], left: "chat", right: "preview", focus: "right" });
  expect(toggleSplit({ open: ["chat", "preview"], left: "preview", right: null, focus: "left" })).toEqual({ open: ["chat", "preview"], left: "chat", right: "preview", focus: "right" });
  expect(toggleSplit({ open: ["chat", "terminal"], left: "chat", right: "terminal", focus: "right" })).toEqual({ open: ["chat", "terminal"], left: "terminal", right: null, focus: "left" });
  expect(toggleSplit({ open: ["chat", "terminal"], left: "chat", right: "terminal", focus: "left" })).toEqual({ open: ["chat", "terminal"], left: "chat", right: null, focus: "left" });
});

test("a tab picked in the strip goes to the focused pane", () => {
  const split: Centre = { open: ["chat", "terminal", "preview"], left: "chat", right: "terminal", focus: "right" };
  expect(pickTab(split, "preview")).toEqual({ ...split, right: "preview" });
  expect(pickTab({ ...split, focus: "left" }, "preview")).toEqual({ ...split, left: "preview", focus: "left" });
  expect(pickTab(split, "chat")).toEqual({ ...split, focus: "left" });
});

test("a stored centre is read back whole or starts over", () => {
  expect(readCentre(null)).toEqual(c0);
  expect(readCentre({ open: ["terminal", "nope"], left: "terminal", right: "terminal", focus: "right" })).toEqual({ open: ["chat", "terminal"], left: "terminal", right: null, focus: "left" });
  expect(readCentre({ open: ["preview", "chat"], left: "chat", right: "preview", focus: "right" })).toEqual({ open: ["chat", "preview"], left: "chat", right: "preview", focus: "right" });
  expect(readCentre({ open: [], left: "preview" })).toEqual(c0);
});

test("the split's share and the kept centres stay bounded", () => {
  expect(clampSplit(0.1)).toBe(0.25);
  expect(clampSplit(0.9)).toBe(0.75);
  expect(clampSplit(Number.NaN)).toBe(0.5);
  const one = showTab(c0, "terminal");
  let all: Record<string, Centre> = {};
  for (let i = 1; i <= 5; i++) all = keepCentre(all, i, one, 3);
  expect(Object.keys(all)).toEqual(["3", "4", "5"]);
  // A centre with nothing but the conversation is not kept.
  expect(Object.keys(keepCentre(all, 4, c0, 3))).toEqual(["3", "5"]);
});
