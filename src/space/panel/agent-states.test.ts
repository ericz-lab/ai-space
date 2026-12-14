import { describe, expect, test } from "bun:test";
import { agentStates } from "./agent-states.ts";

describe("agent states", () => {
  test("an agent with a running turn works; one whose turn waits on the person waits, whatever its other turns do", () => {
    const running = [{ agent: "space/director" }, { agent: "space/engineer" }, { agent: "space/engineer" }, { agent: "ai-todo/planner" }];
    const waiting = [{ agent: "space/engineer" }];
    expect(agentStates(running, waiting)).toEqual({ "space/director": "working", "space/engineer": "waiting", "ai-todo/planner": "working" });
  });

  test("waiting wins even when listed before the running turns, and nothing running is empty", () => {
    expect(agentStates([{ agent: "a/b" }], [{ agent: "a/b" }])).toEqual({ "a/b": "waiting" });
    expect(agentStates([], [])).toEqual({});
  });
});
