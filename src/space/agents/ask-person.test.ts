import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { ChatCallbacks, RuntimeAdapter } from "../runtimes/types.ts";
import { RunRegistry } from "./runs.ts";
import { NO_RUNTIME } from "./turn.ts";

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
  // The same answer again (its receipt was lost) is taken as given, another one is not; the runtime hears of neither.
  expect(runs.respond(id, rid, "allow")).toBe(true);
  expect(runs.respond(id, rid, "deny")).toBe(false);
  expect(answered).toEqual([]);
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

test("a question before a turn has no runtime behind it, waits past the turn's timeout, and is counted by nobody", async () => {
  const counted: string[] = [];
  const runs = new RunRegistry(new Database(":memory:"), { timeoutMs: 5, onRunStart: () => counted.push("start"), onRunEnd: () => counted.push("end") });
  const ended: string[] = [];
  let always = 0;
  const ask = () => runs.ask({ agent: "space/assistant", message: "Plan it", ask: { title: "Let Notes start?", always: () => always++ }, onEnd: (r) => ended.push(`${r.status}: ${r.error ?? ""}`) });
  const run = ask();
  await Bun.sleep(20);
  expect(runs.waiting()).toEqual([expect.objectContaining({ id: run.id, message: "Plan it", runtime: NO_RUNTIME, status: "running" })]);
  runs.respond(run.id, runs.askingOf(run.id)[0]!, "allow", undefined, "always");
  await Bun.sleep(1);
  expect([ended, always]).toEqual([["done: "], 1]);

  const no = ask();
  runs.respond(no.id, runs.askingOf(no.id)[0]!, "deny");
  await Bun.sleep(1);
  expect(ended[1]).toBe("stopped: the person said no");
  const stopped = ask();
  runs.stop(stopped.id);
  await Bun.sleep(1);
  expect(ended[2]).toBe("stopped: stopped");

  // Going down does not wait for an answer, and is not one.
  ask();
  const at = Date.now();
  expect(await runs.shutdown(5_000)).toEqual({ finished: 0, interrupted: 0 });
  await Bun.sleep(1);
  expect(Date.now() - at).toBeLessThan(1_000);
  expect(ended[3]).toStartWith("interrupted: ");
  expect(counted).toEqual([]);
});

test("a turn that could not start is kept as a run that says why", () => {
  const runs = new RunRegistry(new Database(":memory:"));
  const run = runs.refuse({ agent: "space/assistant", message: "Plan it", error: "the budget is used up" });
  expect(runs.get(run.id)).toMatchObject({ status: "error", error: "the budget is used up", runtime: NO_RUNTIME });
  expect(runs.running()).toEqual([]);
});
