import { expect, test } from "bun:test";
import { BUILTIN_ICONS } from "../../space/panel/builtin-icons.ts";
import { type Key, translate } from "../i18n.ts";
import { appAgent, entries, isCurrent, pinnedEntries } from "./entries.tsx";
import { agent, app } from "./test-lists.ts";

const t = (k: Key) => translate("en", k);
const notes = app("notes"), todo = app("todo", { agents: [agent("todo/keeper")] });
const agents = [agent("space/assistant"), agent("todo/keeper"), agent("notes/assistant"), agent("space/engineer"), agent("david/space/engineer", { peer: "david" })];
const all = entries({ apps: [notes, todo], agents, dashboards: [], builtins: BUILTIN_ICONS }, "en", t);

test("an app is talked to through its first agent, else its assistant, on its own machine", () => {
  expect(appAgent(todo)).toEqual({ at: "start", agent: "todo/keeper" });
  expect(appAgent(notes)).toEqual({ at: "start", agent: "notes/assistant" });
  expect(appAgent(app("david/longreads", { peer: "david" }))).toEqual({ at: "start", agent: "longreads/assistant", machine: "david" });
});

test("an app's given assistant is no entry of its own, and an agent on two machines is one", () => {
  expect(all.filter((e) => e.kind === "agent").map((e) => e.id)).toEqual(["space/assistant", "todo/keeper", "space/engineer"]);
});

test("pins keep the person's order, leave out what is gone, and a peer's variant of an agent still shows", () => {
  const pins = pinnedEntries(["builtin:store", "app:gone", "app:todo", "agent:david/space/engineer"], all, agents);
  expect(pins.map((e) => e.ref)).toEqual(["builtin:store", "app:todo", "agent:david/space/engineer"]);
  expect(pins[2]?.id).toBe("space/engineer");
});

test("the page shown is current; the plain start is no agent's", () => {
  const by = (ref: string) => all.find((e) => e.ref === ref)!;
  expect(isCurrent(by("app:todo"), { at: "app", id: "todo" })).toBe(true);
  expect(isCurrent(by("app:notes"), { at: "app", id: "todo" })).toBe(false);
  expect(isCurrent(by("agent:space/engineer"), { at: "start", agent: "space/engineer" })).toBe(true);
  expect(isCurrent(by("agent:space/engineer"), { at: "start" })).toBe(false);
  expect(isCurrent(by("builtin:develop"), { at: "tool", name: "develop", ref: "3" })).toBe(true);
  expect(isCurrent(by("builtin:orders"), { at: "tool", name: "develop" })).toBe(false);
});
