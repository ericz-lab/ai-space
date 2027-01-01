import { expect, test } from "bun:test";
import type { AgentInfo, AppInfo } from "../api.ts";
import { appOfTalk } from "./app-front.ts";
import { listedAgents } from "./entries.tsx";
import { atApp, runHere } from "./runs-on.ts";

const agents = [
  { id: "space/assistant", app: "space", name: "assistant" },
  { id: "hub/topics/assistant", app: "topics", name: "assistant", peer: "hub" },
  { id: "hub/board/analyst", app: "board", name: "analyst", peer: "hub" },
  { id: "topics@hub/assistant", app: "topics@hub", name: "assistant", away: { app: "topics", peer: "hub" } },
] as AgentInfo[];

test("an app's agent and the one run here for it are told from each other", () => {
  const there = { agent: "topics/assistant", machine: "hub" }, here = { agent: "topics@hub/assistant", machine: null };
  expect(atApp(there)).toEqual(there);
  expect(atApp(here)).toEqual(there);
  expect(runHere(agents, there)?.id).toBe("topics@hub/assistant");
  expect(runHere(agents, here)?.id).toBe("topics@hub/assistant");
  // Its machine does not offer it, or the app is here already.
  expect(runHere(agents, { agent: "board/analyst", machine: "hub" })).toBeUndefined();
  expect(runHere(agents, { agent: "space/assistant", machine: null })).toBeUndefined();
});

test("the one run here is in no list, and its conversation is the app's", () => {
  expect(listedAgents(agents, []).map((g) => g.key)).toEqual(["space/assistant", "topics/assistant", "board/analyst"]);
  const apps = [{ id: "topics", name: "topics" }, { id: "hub/topics", name: "topics", peer: "hub", connection: "c1" }] as AppInfo[];
  expect(appOfTalk(apps, { app: "topics@hub", machine: null })?.id).toBe("hub/topics");
  // A hub that hears of it from another machine does not know that machine's peers.
  expect(appOfTalk(apps, { app: "topics@hub", machine: "box" })).toBeUndefined();
});
