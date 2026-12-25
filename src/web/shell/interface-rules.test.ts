import { expect, test } from "bun:test";
import { decodeValue } from "../../space/decode.ts";
import { type Change, DEFAULT_INTERFACE, type InterfaceView, type Part } from "../../space/interface/types.ts";
import { interfaceView, movePart, named, noticeOf, openHere, openRoute, partRef, patched, spaceColours } from "./interface-rules.ts";

const read = (raw: unknown) => decodeValue(raw, interfaceView, "test");
const part = (id: string, place: Part["place"] = "start"): Part => ({ id, place, ref: `component:${id}`, h: 120 });
const view = (rev: number, changes: Change[] = []): InterfaceView => ({ ok: true, interface: DEFAULT_INTERFACE, rail: [], rev, changes });
const change = (at: number, by: string | null = "space/director"): Change => ({ at, by, what: ["colours"] });

test("a field that cannot be read is its default, and the rest is kept", () => {
  const got = read({
    interface: {
      look: { text: "gigantic", density: "roomy", theme: "no-such-theme", light: { ground: "red" }, radius: 99 },
      layout: { railSide: "right", railWidth: 5000, hide: ["inbox", "settings"], shortcuts: ["app", { label: "Plan" }, { label: "Plan", text: "Plan my day" }] },
      parts: [part("a"), { id: "b", place: "ceiling", ref: "component:b", h: 100 }, { ...part("c"), ref: "app:c" }],
    },
    rev: 4,
    changes: [{ at: 1, by: null, what: ["colours", "smell"] }],
  });
  expect(got.interface.look).toEqual({ ...DEFAULT_INTERFACE.look, density: "roomy", radius: 28 });
  expect(got.interface.layout).toEqual({ ...DEFAULT_INTERFACE.layout, railSide: "right", railWidth: 420, hide: ["inbox"], shortcuts: ["app", { label: "Plan", text: "Plan my day" }] });
  expect(got.interface.parts).toEqual([part("a")]);
  expect(got.changes).toEqual([{ at: 1, by: null, what: ["colours"] }]);
  expect(() => read("<!doctype html>")).toThrow();
  expect(() => read({ ok: false, error: "not found" })).toThrow();
});

test("a change touches only the fields it names", () => {
  const now = patched(DEFAULT_INTERFACE, { look: { text: "large" }, parts: [{ place: "talk", ref: "component:x", h: 80 }] });
  expect(now.look).toEqual({ ...DEFAULT_INTERFACE.look, text: "large" });
  expect(now.layout).toEqual(DEFAULT_INTERFACE.layout);
  expect(now.parts[0]!.id).toBeTruthy();
  expect(spaceColours(now.look)).toBe(false);
  expect(spaceColours({ ...now.look, theme: "warm" })).toBe(true);
});

test("a part moves among those of its own place", () => {
  const parts = [part("a"), part("x", "talk"), part("b")];
  expect(movePart(parts, "b", -1).map((p) => p.id)).toEqual(["b", "x", "a"]);
  expect(movePart(parts, "b", 1)).toBe(parts);
  expect(movePart(parts, "x", 1)).toBe(parts);
  expect(movePart(parts, "gone", 1)).toBe(parts);
});

test("a part names a widget or a component, whatever is in its id", () => {
  expect(partRef("widget:david/todo/today")).toEqual({ kind: "widget", id: "david/todo/today" });
  expect(partRef("component:")).toBeNull();
  expect(partRef("app:todo")).toBeNull();
});

test("what opens first is a page of the shell, on another machine too", () => {
  expect(openRoute("start")).toEqual({ at: "start" });
  expect(openRoute("app:david/todo")).toEqual({ at: "app", id: "david/todo" });
  expect(openRoute("agent:space/director")).toEqual({ at: "start", agent: "space/director" });
  expect(openRoute("agent:david/space/director")).toEqual({ at: "start", agent: "space/director", machine: "david" });
  expect(openRoute("builtin:inbox")).toEqual({ at: "inbox" });
  expect(openRoute("builtin:orders")).toEqual({ at: "tool", name: "orders" });
  expect(openRoute("builtin:nothing")).toBeNull();
});

test("one that is gone is not here", () => {
  const lists = { apps: [{ id: "todo" }], agents: [{ id: "space/director" }], dashboards: [] };
  expect(openHere("app:todo", lists)).toBe(true);
  expect(openHere("app:gems", lists)).toBe(false);
  expect(openHere("dashboard:d1", lists)).toBe(false);
  expect(openHere("builtin:all", lists)).toBe(true);
  expect(openHere("start", lists)).toBe(true);
});

test("a notice is for an agent's change that was not there before: not at load, not for the person's, not after an undo", () => {
  const first = change(10), second = change(20);
  expect(noticeOf(null, view(1, [first]))).toBeNull();
  expect(noticeOf(view(1), view(2, [first]))).toEqual(first);
  expect(noticeOf(view(2, [first]), view(3, [second, first]))).toEqual(second);
  expect(noticeOf(view(2, [first]), view(3, [change(20, null), first]))).toBeNull();
  expect(noticeOf(view(3, [second, first]), view(4, [first]))).toBeNull();
});

test("a change of many things is told as one", () => {
  expect(named(["colours", "text"])).toEqual(["colours", "text"]);
  expect(named(["colours", "text", "rail"])).toBeNull();
  expect(named([])).toBeNull();
});
