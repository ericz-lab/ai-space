import { expect, test } from "bun:test";
import type { PermissionsView, PolicySubject, Scope } from "../../space/permissions/types.ts";
import { above, changed, inPlace, shown } from "./perms-rules.ts";

/** The permissions page's own reckoning: what it shows until the Server answers. */

const SPACE: Scope = { kind: "space", ref: "" };
const notes: PolicySubject = { scope: { kind: "app", ref: "notes" }, title: "Notes", icon: null };
const librarian: PolicySubject = { scope: { kind: "agent", ref: "notes/librarian" }, title: "Librarian", icon: null };
const view: PermissionsView = {
  ok: true,
  space: { level: "ask", children: "allow", apps: "ask", machines: "ask", from: { level: SPACE, children: SPACE, apps: SPACE, machines: SPACE } },
  exceptions: [],
  choices: [notes, librarian],
  machines: [],
};
const now = new Date("2026-12-18T09:00:00Z");
const NONE = { level: null, children: null, apps: null, machines: null };

test("a new exception takes its place at once, and leaves the search", () => {
  const v = changed(view, notes, { apps: "allow" }, now);
  expect(v.exceptions).toMatchObject([{ title: "Notes", policy: { level: null, apps: "allow" }, resolved: { level: "ask", apps: "allow", from: { apps: notes.scope, level: SPACE } }, changed: { by: "settings" } }]);
  expect(v.choices).toEqual([librarian]);
  const back = changed(v, notes, { apps: null }, now);
  expect(back.exceptions).toEqual([]);
  expect(back.choices.map((c) => c.title)).toEqual(["Librarian", "Notes"]);
});

test("a change of the Space or of an app reaches what goes with it", () => {
  let v = changed(view, librarian, { machines: "off" }, now);
  v = changed(v, notes, { level: "edit" }, now);
  expect(v.exceptions[0]!.resolved).toMatchObject({ level: "edit", machines: "off", from: { level: notes.scope } });
  v = changed(v, null, { apps: "off", level: "plan" }, now);
  expect(v.exceptions.map((e) => [e.title, e.resolved.level, e.resolved.apps])).toEqual([["Librarian", "edit", "off"], ["Notes", "edit", "off"]]);
  v = changed(v, notes, NONE, now);
  expect(v.exceptions[0]!.resolved.level).toBe("plan");
  expect(above(v, librarian.scope).level).toBe("plan");
});

test("the Server's answer does not move the rows", () => {
  const mine = changed(changed(view, librarian, { apps: "off" }, now), notes, { level: "edit" }, now);
  const answer = { ...mine, exceptions: [...mine.exceptions].reverse() };
  expect(inPlace(mine, answer).exceptions.map((e) => e.title)).toEqual(["Librarian", "Notes"]);
  expect(inPlace(view, answer).exceptions.map((e) => e.title)).toEqual(["Notes", "Librarian"]);
});

test("a closed row says its level, else its first switch, and how many more", () => {
  expect(shown({ ...NONE, level: "full", apps: "allow" })).toEqual({ field: "level", more: 1 });
  expect(shown({ ...NONE, machines: "off" })).toEqual({ field: "machines", more: 0 });
  expect(shown(NONE)).toBeNull();
});
