import { describe, expect, test } from "bun:test";
import { agentRing } from "./space-mood.ts";

describe("agent ring", () => {
  const mood = { agents: { "space/director": "working", "space/engineer": "waiting", "a/b": "sleeping" } };

  test("an agent of this machine shows its own state from the mood", () => {
    expect(agentRing(mood, { id: "space/director" })).toBe("working");
    expect(agentRing(mood, { id: "space/engineer", peer: null })).toBe("waiting");
  });

  test("none for an agent without a turn, a state it does not draw, a peer's agent, or a Space too old to say", () => {
    expect(agentRing(mood, { id: "space/assistant" })).toBeUndefined();
    expect(agentRing(mood, { id: "a/b" })).toBeUndefined();
    expect(agentRing({ agents: { "david/space/director": "working", "space/director": "working" } }, { id: "david/space/director", peer: "david" })).toBeUndefined();
    expect(agentRing({}, { id: "space/director" })).toBeUndefined();
    expect(agentRing(null, { id: "space/director" })).toBeUndefined();
  });
});
