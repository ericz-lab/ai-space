import { describe, expect, test } from "bun:test";
import { COMPACTED, beforeRun, transcript, turnsOf } from "./history.ts";

const read = (messages: unknown[]) => transcript({ messages }, "sessions/x").messages;
const ai = (...steps: unknown[]) => ({ role: "ai", text: "", tools: [], steps });
const text = (t: string) => ({ kind: "text", text: t });

describe("a transcript", () => {
  test("as turns: what was added to one stands in it, a stop and a compaction are told", () => {
    const turns = turnsOf(read([
      { role: "user", text: "fix it", turnId: "a" },
      ai(text("Looking."), { kind: "tool", name: "Bash", input: "ls", output: "a.ts", failed: false }),
      { role: "user", text: "faster", added: true },
      { role: "user", text: "please", turnId: "a" },
      ai(text("Done."), { kind: "compact" }, { kind: "of a newer Space" }),
      { role: "user", text: "and now?", turnId: "b" },
      { role: "ai", text: "Old", tools: [] },
      { role: "user", text: "[Request interrupted by user for tool use]" },
      { role: "someone" },
    ]));
    expect(turns.map((t) => [t.person, t.end, t.steps.map((s) => [s.kind, s.text || s.output])])).toEqual([
      ["fix it", "done", [["text", "Looking."], ["tool", expect.any(String)], ["steer", "faster"], ["steer", "please"], ["text", "Done."], ["notice", COMPACTED]]],
      ["and now?", "stopped", [["text", "Old"]]],
    ]);
    expect(new Set(turns.flatMap((t) => t.steps.map((s) => s.id))).size).toBe(6);
  });

  test("up to the turn that still runs: from the last message that holds its words", () => {
    const all = read([{ role: "user", text: "go on" }, ai(text("1")), { role: "user", text: "context\n\ngo on" }, { role: "user", text: "go on", added: true }, ai(text("2"))]);
    expect(beforeRun(all, "go on")).toHaveLength(2);
    expect(beforeRun(all, "")).toHaveLength(5);
    expect(beforeRun(all, "something else")).toHaveLength(5);
  });
});
