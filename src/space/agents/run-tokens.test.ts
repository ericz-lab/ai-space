import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { ChatCallbacks, ChatHandle, RuntimeAdapter } from "../runtimes/types.ts";
import { RunTokens, levelOfMode } from "./run-tokens.ts";
import { RunRegistry } from "./runs.ts";

/** A conversation's run token (docs/orders.md#who-may-call) over a runtime whose turns the test ends itself. */
function setup() {
  const runs = new RunRegistry(new Database(":memory:"));
  const turns: ChatCallbacks[] = [];
  const runtime = { name: "claude", chat: (_: unknown, cb: ChatCallbacks): ChatHandle => (turns.push(cb), { kill: () => cb.onFinish(null) }) } as unknown as RuntimeAdapter;
  const tokens = new RunTokens(runs);
  const turn = (agent: string, opts: { session?: string; level?: "ask" | "edit" } = {}) => {
    const minted = tokens.mint(agent, { ...(opts.session ? { session: opts.session } : {}), level: opts.level ?? "ask" });
    const run = runs.start({ agent, runtime, turn: { message: "m", cwd: "/", ...(opts.session ? { sessionId: opts.session } : {}) }, onSession: minted.session });
    minted.bind(run.id);
    return { token: minted.token, run, cb: turns.at(-1)! };
  };
  return { runs, tokens, turn };
}

describe("the run token of a conversation", () => {
  test("is the same for each turn, under every id its runtime gives it, and another conversation has another", () => {
    const { tokens, turn } = setup();
    const first = turn("notes/assistant");
    first.cb.onSession?.("s-1");
    first.cb.onFinish(null);
    expect(tokens.callerOf(first.token)).toBe("stale");
    expect(tokens.known(first.token)).toBe(false);
    const second = turn("notes/assistant", { session: "s-1", level: "edit" });
    expect(second.token).toBe(first.token);
    expect(tokens.resolve(first.token)).toEqual({ agent: "notes/assistant", runId: second.run.id, level: "edit" });
    // The runtime renames the conversation as it resumes it.
    second.cb.onSession?.("s-2");
    second.cb.onFinish(null);
    expect(turn("notes/assistant", { session: "s-2" }).token).toBe(first.token);
    // The same id under another agent, and a new conversation.
    expect(turn("todo/assistant", { session: "s-2" }).token).not.toBe(first.token);
    expect(turn("notes/assistant").token).not.toBe(first.token);
  });

  test("works in a turn the runtime starts by itself, with the last turn's level", () => {
    const { runs, tokens, turn } = setup();
    const t = turn("notes/assistant", { level: "edit" });
    t.cb.onSession?.("s-1");
    t.cb.onFinish(null);
    const cb = t.cb.onWake!({ kill: () => {} })!;
    const own = runs.running()[0]!;
    expect(own.trigger).toBe("background");
    expect(tokens.resolve(t.token)).toEqual({ agent: "notes/assistant", runId: own.id, level: "edit" });
    cb.onFinish(null);
    expect(tokens.callerOf(t.token)).toBe("stale");
  });

  test("made ahead of a turn opens nothing, and is the next conversation's with that turn's own level", () => {
    const { tokens, turn } = setup();
    const { token } = tokens.warm("notes/assistant");
    expect(tokens.warm("notes/assistant").token).toBe(token);
    expect(tokens.callerOf(token)).toBe("stale");
    expect(turn("todo/assistant").token).not.toBe(token);
    const first = turn("notes/assistant", { level: "edit" });
    expect(first.token).toBe(token);
    expect(tokens.resolve(token)).toEqual({ agent: "notes/assistant", runId: first.run.id, level: "edit" });
    expect(turn("notes/assistant").token).not.toBe(token);
    // A conversation this process has no token of yet (the Space started again).
    const kept = tokens.warm("notes/assistant", "s-9").token;
    expect(turn("notes/assistant", { session: "s-9" }).token).toBe(kept);
  });

  test("of a turn that did not start is gone", () => {
    const { tokens } = setup();
    const minted = tokens.mint("notes/assistant", { level: "ask" });
    minted.drop();
    minted.session("s-1");
    expect(tokens.callerOf(minted.token)).toBe("stale");
  });
});

test("the level of a permission mode; no mode, and one nobody knows, is ask", () => {
  expect([undefined, "plan", "acceptEdits", "bypassPermissions", "constructor"].map(levelOfMode)).toEqual(["ask", "plan", "edit", "full", "ask"]);
});
