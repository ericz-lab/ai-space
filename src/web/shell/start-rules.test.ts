import { describe, expect, test } from "bun:test";
import type { AgentInfo } from "../api.ts";
import { offlineLast } from "../offline-last.ts";
import type { ProjectView } from "../develop/develop-api.ts";
import { groupAgents } from "../agent-groups.ts";
import { type Place, agentOn, cardOpen, firstPlace, lackOf, offered, parentOf, readBegun, readLast, recentProjects, settle, shortPath, underBox, writeBegun, writeLast } from "./start-rules.ts";
import { agent, talk } from "./test-lists.ts";
import { findItems } from "./TalkMenu.tsx";

const project = (id: number, day: number, missing = false): ProjectView => ({ id, path: `/Users/ada/code/p${id}`, name: `p${id}`, pinned: false, createdAt: "2026-01-01T00:00:00Z", missing, sessions: 0, lastUsedAt: `2026-02-${String(day).padStart(2, "0")}T00:00:00Z` });
const ids = (all: ProjectView[]) => all.map((p) => p.id);

describe("the projects", () => {
  const all = [project(1, 3), project(2, 9), project(3, 20, true), project(4, 5)];
  test("the one worked in last is first, a gone folder last", () => expect(ids(recentProjects(all, null, 5))).toEqual([2, 4, 1, 3]));
  test("the chosen one is not hidden behind More", () => {
    expect(ids(recentProjects(all, 1, 2))).toEqual([2, 1, 4, 3]);
    expect(ids(recentProjects(all, 2, 2))).toEqual([2, 4, 1, 3]);
    expect(ids(recentProjects(all, 99, 2))).toEqual([2, 4, 1, 3]);
  });
  test("are found by name and by folder", () => {
    const items = [{ key: "1", label: "Shop", title: "/srv/web/shop" }, { key: "2", label: "Notes", title: "/srv/notes" }];
    expect(findItems(items, "SHOP web").map((i) => i.key)).toEqual(["1"]);
    expect(findItems(items, "srv").length).toBe(2);
    expect(findItems(items, "nothing")).toEqual([]);
  });
});

test("the list offers the assistant, the chosen one, and who is in the sidebar or was talked with", () => {
  const all = groupAgents([agent("space/assistant"), agent("space/director"), agent("space/engineer"), agent("todo/planner"), agent("david/todo/planner", { peer: "david" }), agent("notes/writer")]);
  const keys = (rail: string[], talks: Parameters<typeof offered>[2], who = "space/assistant") => offered(all, rail, talks, ["space/assistant", who]).map((g) => g.key);
  expect(keys(["builtin:store", "app:todo"], [])).toEqual(["space/assistant"]);
  // One an address or All opened is there while it is chosen.
  expect(keys([], [], "space/engineer")).toEqual(["space/assistant", "space/engineer"]);
  expect(keys(["agent:space/director", "agent:david/todo/planner"], [talk("a", { agent: "notes/writer" })])).toEqual(["space/assistant", "space/director", "todo/planner", "notes/writer"]);
  // One another agent called was not talked with.
  expect(keys([], [talk("a", { agent: "space/engineer", parentId: "b" })])).toEqual(["space/assistant"]);
});

describe("under the box", () => {
  const own = { label: "Mail", text: "Write a mail" };
  test("examples until the first conversation, then nothing, as while that is not known", () => {
    expect([false, null, true].map((begun) => underBox(begun, true, []))).toEqual(["examples", null, null]);
  });
  test("no examples with a project, another agent or something missing, and none in place of what the person put there", () => {
    expect([false, null, true].map((begun) => underBox(begun, false, []))).toEqual([null, null, null]);
    for (const line of [["app"], [own]] as Parameters<typeof underBox>[2][]) for (const begun of [false, null, true]) expect(underBox(begun, true, line)).toBe("shortcuts");
  });
  test("only an open card about something missing keeps them away", () => {
    const line = (r: Parameters<typeof lackOf>[0], later = "", anyway = "") => underBox(false, !cardOpen(lackOf(r), later, anyway), []);
    const out = { machine: "", state: "signed-out", canSend: false } as const;
    expect(line(out)).toBeNull();
    // Put away, or the person has messages sent all the same.
    expect(line(out, ":signed-out")).toBe("examples");
    expect(line(out, "", ":signed-out")).toBe("examples");
    // That was said of something else.
    expect(line(out, ":none", "peer:signed-out")).toBeNull();
    // A CLI whose sign-in is not known holds nothing.
    expect(line({ machine: "", state: "unknown", canSend: true })).toBe("examples");
  });
  test("a browser that saw a conversation keeps that", () => {
    const kept = new Map<string, string>();
    const kv = () => ({ getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) });
    expect(readBegun(kv)).toBe(false);
    writeBegun(kv);
    expect(readBegun(kv)).toBe(true);
  });
});

test("a folder's parent, and a home as ~, on any system", () => {
  expect(["/Users/ada/code/shop", "/shop", "/srv/a/", "C:\\Users\\ada\\shop"].map(parentOf)).toEqual(["/Users/ada/code", "/", "/srv", "C:\\Users\\ada"]);
  expect(["/Users/ada/code", "/home/ada", "/root/x", "C:\\Users\\ada\\code", "/srv/home/x", "/rooted"].map(shortPath)).toEqual(["~/code", "~", "~/x", "~\\code", "/srv/home/x", "/rooted"]);
  expect(shortPath("/Users/ada/Documents/work/clients/shops")).toBe("…/clients/shops");
  expect(shortPath("/averyveryverylongfoldername")).toBe("/averyveryverylongfoldername");
});

test("a list of machines puts the offline ones last without reordering the shared list", () => {
  const peer = (name: string, online: boolean) => ({ name, online, heardAt: null });
  const machines = Object.freeze([peer("laptop-win", false), peer("thinkbook", true), peer("desktop", false), peer("mac", true)]);
  expect(offlineLast(machines, (m) => m.online).map((m) => m.name)).toEqual(["thinkbook", "mac", "laptop-win", "desktop"]);
});

test("another machine keeps the agent it has, else takes the usual one, else any", () => {
  const agent = (app: string, name: string, peer?: string) => ({ app, name, peer }) as AgentInfo;
  const agents = [agent("space", "assistant"), agent("notes", "helper"), agent("space", "assistant", "lab"), agent("notes", "helper", "lab"), agent("shop", "clerk", "store")];
  const to = (machine: string | null, who: string) => agentOn(agents, machine, who, "space/assistant");
  expect(to("lab", "notes/helper")).toBe("notes/helper");
  expect(to("lab", "gone/one")).toBe("space/assistant");
  expect(to("store", "notes/helper")).toBe("shop/clerk");
  expect(to("closed", "notes/helper")).toBeNull();
  expect(to(null, "notes/helper")).toBe("notes/helper");
});

describe("a new conversation begins", () => {
  const usual = "space/assistant";
  const none: Place = { agent: usual, machine: null, project: null, settled: true };
  const read = (...projects: ProjectView[]) => ({ projects, failed: false });
  const p = project(4, 5);
  const onLab = firstPlace({}, usual, { machine: "lab", project: p });

  test("in the last project, on its machine, before anything is read", () => {
    expect(onLab).toEqual({ agent: usual, machine: "lab", project: p, settled: false });
    expect(settle(onLab, { projects: null, failed: false }, true, usual)).toBe(onLab);
    const renamed = { ...p, name: "shop" };
    expect(settle(onLab, read(project(1, 9), renamed), true, usual)).toEqual({ ...onLab, project: renamed, settled: true });
  });
  test("without one after no project was chosen, whatever was worked in since", () => {
    const place = firstPlace({}, usual, { machine: null, project: null });
    expect(place).toEqual(none);
    expect(settle(place, read(p), true, usual)).toBe(place);
  });
  test("with whom the address names, never in the last project", () => {
    const last = { machine: "lab", project: p };
    expect(firstPlace({ agent: "space/engineer" }, usual, last)).toEqual({ ...none, agent: "space/engineer" });
    expect(firstPlace({ machine: "den" }, usual, last)).toEqual({ ...none, machine: "den" });
  });
  test("with the assistant here when that project is gone, or its machine does not answer", () => {
    expect(settle(onLab, read({ ...p, missing: true }), true, usual)).toEqual(none);
    expect(settle(onLab, read(project(1, 9)), true, usual)).toEqual(none);
    expect(settle(onLab, read({ ...p, path: "/another" }), true, usual)).toEqual(none);
    expect(settle(onLab, read(p), false, usual)).toEqual(none);
    expect(settle(onLab, { projects: null, failed: true }, true, usual)).toEqual(none);
  });
  test("where nothing was chosen in this browser, in the newest project worked in", () => {
    const place = firstPlace({}, usual, undefined);
    expect(place).toEqual({ ...none, settled: false });
    const unused = { ...project(7, 28), createdAt: "2026-02-28T00:00:00Z" };
    expect(settle(place, read(project(1, 3), unused), true, usual)).toEqual({ ...none, project: project(1, 3) });
    expect(settle(place, read(project(3, 20, true)), true, usual)).toEqual(none);
    expect(settle(place, read(), true, usual)).toEqual(none);
  });
  test("the choice is kept in the browser; what cannot be read is no choice", () => {
    const m = new Map<string, string>();
    const kv = () => ({ getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
    expect(readLast(kv)).toBeUndefined();
    writeLast({ machine: "lab", project: p }, kv);
    expect(readLast(kv)).toEqual({ machine: "lab", project: p });
    writeLast({ machine: null, project: null }, kv);
    expect(readLast(kv)).toEqual({ machine: null, project: null });
    for (const k of m.keys()) m.set(k, '{"project":3}');
    expect(readLast(kv)).toBeUndefined();
  });
});

test("the last machine is kept without a project on it, unless it does not answer", () => {
  const place = firstPlace({}, "space/assistant", { machine: "mac", project: null });
  expect(place).toEqual({ agent: "space/assistant", machine: "mac", project: null, settled: false, bare: true });
  // Its projects are read, and none is put in for the person.
  expect(settle(place, { projects: null, failed: false }, true, "space/assistant")).toBe(place);
  expect(settle(place, { projects: [project(1, 3)], failed: false }, true, "space/assistant")).toEqual({ agent: "space/assistant", machine: "mac", project: null, settled: true });
  const here = { agent: "space/assistant", machine: null, project: null, settled: true };
  expect(settle(place, { projects: null, failed: true }, true, "space/assistant")).toEqual(here);
  expect(settle(place, { projects: null, failed: false }, false, "space/assistant")).toEqual(here);
  expect(firstPlace({}, "space/assistant", { machine: null, project: null })).toEqual(here);
});
