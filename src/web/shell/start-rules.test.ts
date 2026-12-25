import { describe, expect, test } from "bun:test";
import type { AgentInfo } from "../api.ts";
import type { ProjectView } from "../develop/develop-api.ts";
import { agentOn, parentOf, recentProjects, shortPath } from "./start-rules.ts";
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

test("a folder's parent, and a home as ~, on any system", () => {
  expect(["/Users/ada/code/shop", "/shop", "/srv/a/", "C:\\Users\\ada\\shop"].map(parentOf)).toEqual(["/Users/ada/code", "/", "/srv", "C:\\Users\\ada"]);
  expect(["/Users/ada/code", "/home/ada", "/root/x", "C:\\Users\\ada\\code", "/srv/home/x", "/rooted"].map(shortPath)).toEqual(["~/code", "~", "~/x", "~\\code", "/srv/home/x", "/rooted"]);
  expect(shortPath("/Users/ada/Documents/work/clients/shops")).toBe("…/clients/shops");
  expect(shortPath("/averyveryverylongfoldername")).toBe("/averyveryverylongfoldername");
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
