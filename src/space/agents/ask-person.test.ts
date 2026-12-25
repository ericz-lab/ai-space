import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { ChatCallbacks, RuntimeAdapter } from "../runtimes/types.ts";
import { RunRegistry } from "./runs.ts";

/** `RunRegistry.askPerson`: a question of ai-space's own in a running turn (docs/permissions.md#asking). */

function running() {
  const turns: ChatCallbacks[] = [];
  const answered: string[] = [];
  const runtime = {
    name: "fake",
    kind: "claude-code",
    capabilities: { chat: true },
    chat(_turn: unknown, cb: ChatCallbacks) {
      turns.push(cb);
      return { kill: () => queueMicrotask(() => cb.onFinish("aborted")), respond: (id: string) => (answered.push(id), true) };
    },
  } as unknown as RuntimeAdapter;
  const runs = new RunRegistry(new Database(":memory:"));
  const run = runs.start({ agent: "notes/librarian", runtime, turn: { message: "hi", cwd: "/" } });
  const events: Record<string, unknown>[] = [];
  runs.subscribe(run.id, 0, { onEvent: (e) => events.push(JSON.parse(e.line)), onEnd: () => {} });
  return { runs, id: run.id, end: () => turns[0]!.onFinish(null), events, answered };
}

test("the question is an approval of the turn: it waits on the person, and the approvals' answer settles it", async () => {
  const { runs, id, events, answered } = running();
  const asked = runs.askPerson(id, { title: "Install Notes", detail: "0.2.0" });
  expect(events[0]).toMatchObject({ type: "approval_request", title: "Install Notes", detail: "0.2.0" });
  expect(events[0]).not.toHaveProperty("scopes");
  expect(runs.waiting().map((r) => r.id)).toEqual([id]);
  const rid = runs.askingOf(id)[0]!;
  expect(runs.openRequests(id)).toHaveLength(1);
  // It offers no scope, so an answer with one is refused and it goes on waiting.
  expect(runs.respond(id, rid, "allow", undefined, "always")).toBe(false);
  expect(runs.respond(id, rid, "allow", undefined, "session")).toBe(false);
  expect(runs.respond(id, rid, "allow")).toBe(true);
  expect(await asked).toBe("allow");
  expect(events[1]).toEqual({ type: "approval_resolved", id: rid, decision: "allow" });
  expect(runs.waiting()).toEqual([]);
  expect(runs.respond(id, rid, "allow")).toBe(true); // no longer ours: the runtime's to judge
  expect(answered).toEqual([rid]);
});

test("\"always\" is told to the asker before the turn goes on, and never reaches a runtime's own request", async () => {
  const { runs, id, events, answered } = running();
  let always = 0;
  const asked = runs.askPerson(id, { title: "Install Notes", always: () => always++ });
  expect(events[0]).toMatchObject({ scopes: ["always"] });
  expect(runs.respond(id, runs.askingOf(id)[0]!, "allow", undefined, "always")).toBe(true);
  expect(always).toBe(1);
  expect(await asked).toBe("allow");
  expect(runs.respond(id, "the-runtimes", "allow", undefined, "always")).toBe(false);
  expect(answered).toEqual([]);
});

test("a turn that ends or is stopped denies what it still asks, and one that is over is denied at once", async () => {
  const ended = running();
  const first = ended.runs.askPerson(ended.id, { title: "Install Notes" });
  ended.end();
  expect(await first).toBe("deny");
  expect(ended.events.at(-1)).toMatchObject({ type: "approval_resolved", decision: "cancelled" });
  expect(await ended.runs.askPerson(ended.id, { title: "Again" })).toBe("deny");

  const stopped = running();
  const second = stopped.runs.askPerson(stopped.id, { title: "Install Notes" });
  stopped.runs.stop(stopped.id);
  expect(await second).toBe("deny");
  expect(await stopped.runs.askPerson("no-such-run", { title: "x" })).toBe("deny");
});
