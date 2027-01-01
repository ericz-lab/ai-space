import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BUILTIN_ICONS } from "../../space/panel/builtin-icons.ts";
import { type Key, translate } from "../i18n.ts";
import { EntryIcon, appAgent, canTalk, entries, isCurrent, pinnedEntries } from "./entries.tsx";
import { agent, app } from "./test-lists.ts";

const t = (k: Key) => translate("en", k);
const notes = app("notes"), todo = app("todo", { agents: [agent("todo/keeper")] });
const agents = [agent("space/assistant"), agent("todo/keeper"), agent("notes/assistant"), agent("space/engineer"), agent("david/space/engineer", { peer: "david" })];
const all = entries({ apps: [notes, todo], agents, dashboards: [] }, "en", t);

test("the panel's own things are drawn in the text's colour, here and on a peer; an app and an icon pack bring a picture, a pack never for a tool", () => {
  const html = (kind: "agent" | "tool" | "app" | "dashboard", id: string, icon: string) => renderToStaticMarkup(<EntryIcon entry={{ kind, id, icon, fallback: "" }} />);
  for (const drawn of [
    html("dashboard", "home", ""),
    html("tool", "store", BUILTIN_ICONS.store),
    html("tool", "terminal", "/api/panel/icons/paper/app?id=space/terminal"),
    html("agent", "space/director", "/api/agents/space/director/avatar"),
    html("agent", "david/space/engineer", "/api/peers/david/agents/space/engineer/avatar"),
  ]) {
    expect(drawn).toContain("currentColor");
    expect(drawn).not.toMatch(/<img|#[0-9a-f]{3}|var\(--(accent|warning|danger|success)/);
  }
  for (const picture of [
    html("app", "notes", "/api/apps/notes/icon"),
    html("agent", "todo/keeper", "/api/agents/todo/keeper/avatar"),
    html("agent", "space/director", "/api/panel/icons/paper/agent?id=space/director"),
  ]) expect(picture).toContain("<img");
});

test("an app is talked to through its first agent, else its assistant, on its own machine", () => {
  expect(appAgent(todo)).toEqual({ at: "start", agent: "todo/keeper" });
  expect(appAgent(notes)).toEqual({ at: "start", agent: "notes/assistant" });
  expect(appAgent(app("david/longreads", { peer: "david" }))).toEqual({ at: "start", agent: "longreads/assistant", machine: "david" });
});

test("an app another Space shares is talked to only while that Space names an agent of it", () => {
  const shared = app("box/topics", { name: "topics", peer: "box", connection: "c1" });
  const its = { ...agents[0]!, id: "box/topics/assistant", app: "topics", name: "assistant", peer: "box", implicit: true };
  expect(canTalk(shared, agents)).toBe(false);
  expect(canTalk(shared, [its])).toBe(true);
  expect(canTalk(shared, [{ ...its, peer: "david" }])).toBe(false);
  expect(canTalk(todo, [])).toBe(true);
  expect(appAgent(shared)).toEqual({ at: "start", agent: "topics/assistant", machine: "box" });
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
