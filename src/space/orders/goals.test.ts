import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunBusyError, RunRegistry } from "../agents/runs.ts";
import type { ChatCallbacks, ChatTurn, RuntimeAdapter, SteerInput } from "../runtimes/types.ts";
import { TeamStore } from "../team/store.ts";
import { removeTemp } from "../testing.ts";
import { createOrdersRoutes } from "./api.ts";
import { DEFAULT_GOAL_ROUNDS, GOAL_SYSTEM, type GoalAnswer, goalPrompt, parseGoalInput, parseVerdict, roundClientId, roundHeader, roundMessage } from "./goals.ts";
import { OrdersService } from "./service.ts";
import { statusLine } from "./status.ts";
import { OrdersStore } from "./store.ts";
import { OrdersError } from "./types.ts";

/**
 * Goals (docs/orders.md#goals): the check at a `done` end, a round when not met, the cap, the cases
 * that never start a round, the person winning, and a restart, over a real run registry with the chat
 * route stood in by scripted turns and the check's model call stood in by a function (as the sorting
 * call is in the other orders tests).
 */

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "orders-goals-"));
  dirs.push(d);
  return d;
};
afterAll(() => Promise.all(dirs.map(removeTemp)));

const uuid = () => crypto.randomUUID();
const text = (t: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
type Turn = { turn: ChatTurn; cb: ChatCallbacks; steered: SteerInput[]; end: (reply?: string, sid?: string) => void };

function scripted(turns: Turn[]) {
  return {
    name: "fake",
    kind: "claude-code",
    capabilities: { chat: true },
    chat(turn: ChatTurn, cb: ChatCallbacks) {
      const t: Turn = { turn, cb, steered: [], end: (reply, sid = "sid-1") => { cb.onSession?.(sid); if (reply) cb.onEvent(text(reply)); cb.onFinish(null); } };
      turns.push(t);
      return { kill: () => queueMicrotask(() => cb.onFinish("aborted")), steer: async (input: SteerInput) => { t.steered.push(input); } };
    },
  } as unknown as RuntimeAdapter;
}

type Verdict = GoalAnswer | Promise<GoalAnswer>;
const met = (reason = "the tests pass, as the reply shows"): GoalAnswer => ({ ok: true, text: JSON.stringify({ met: true, reason }) });
const notMet = (reason = "the tests were not run"): GoalAnswer => ({ ok: true, text: JSON.stringify({ met: false, reason }) });

function harness(opts: { evaluate?: (prompt: string) => Verdict; db?: Database; data?: string; activity?: { running: boolean; waiting: boolean }; goalTimeoutMs?: number; noEvaluate?: boolean } = {}) {
  const db = opts.db ?? new Database(":memory:");
  const data = opts.data ?? tempDir();
  const store = new OrdersStore(db, { dataDir: data });
  const team = new TeamStore(db);
  const runs = new RunRegistry(db);
  const turns: Turn[] = [];
  const runtime = scripted(turns);
  const bodies: Record<string, unknown>[] = [];
  const prompts: { prompt: string; system: string }[] = [];
  const notes: { title: string; text: string }[] = [];
  const logs: string[] = [];
  const activity = opts.activity ?? { running: false, waiting: false };
  const chat = async (req: Request & { params: Record<string, string> }) => {
    const body = (await req.json()) as Record<string, unknown>;
    bodies.push(body);
    try {
      const run = runs.start({ agent: `${req.params.app}/${req.params.agent}`, runtime, turn: { message: String(body.message), images: [], sessionId: body.sessionId as string | undefined, permissionMode: body.permissionMode as string | undefined, interactive: true, cwd: "/" } });
      return new Response("data: {}\n\n", { headers: { "x-run-id": run.id } });
    } catch (e) {
      if (e instanceof RunBusyError) return Response.json({ ok: false, error: e.message }, { status: 409 });
      throw e;
    }
  };
  const service = new OrdersService({
    store,
    team,
    runs,
    chat,
    decide: async () => '{"new": "A topic"}',
    messages: async () => [{ role: "user", text: "make the tests pass" }, { role: "ai", text: "Working on it." }],
    notify: async (n) => { notes.push(n); },
    delegations: { activity: () => ({ ...activity, asking: [], full: false }), onChange: () => () => {}, onHeld: () => () => {} },
    ...(opts.noEvaluate ? {} : {
      evaluateGoal: async (prompt: string, system: string) => {
        prompts.push({ prompt, system });
        return opts.evaluate ? await opts.evaluate(prompt) : met();
      },
    }),
    ...(opts.goalTimeoutMs ? { goalTimeoutMs: opts.goalTimeoutMs } : {}),
    scheduleTicker: false,
    log: (l) => logs.push(l),
  });
  service.start();
  const routes = createOrdersRoutes({ service, store, team });
  const call = async (path: string, method = "GET", body?: unknown) => {
    const key = Object.keys(routes).sort((a, b) => (a.includes(":") ? 1 : 0) - (b.includes(":") ? 1 : 0)).find((k) => new RegExp(`^${k.replace(/:[a-z]+/g, "([^/]+)")}$`).test(path))!;
    const m = new RegExp(`^${key.replace(/:[a-z]+/g, "([^/]+)")}$`).exec(path)!;
    const params = Object.fromEntries([...key.matchAll(/:([a-z]+)/g)].map((x, i) => [x[1]!, m[i + 1]!]));
    const res = await routes[key]![method as "GET"]!(Object.assign(new Request(`http://space.local${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }), { params }));
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await service.idle();
      await service.goals.idle();
    }
  };
  return { db, data, store, team, runs, turns, bodies, prompts, notes, logs, service, call, settle, activity };
}

const GOAL = { text: "Make the notes app's tests pass", doneWhen: "bun test passes in app-src/notes" };

/** An order to the Engineer with a goal: a topic of its own, its first turn started. */
async function withGoal(h: ReturnType<typeof harness>, goal: Record<string, unknown> = GOAL) {
  const r = await h.call("/api/orders", "POST", { text: "make the tests pass", id: uuid(), to: "engineer", goal });
  expect(r.status).toBe(201);
  await h.settle();
  return r.body.order.topic as number;
}

describe("the goal's words", () => {
  test("a goal needs its sentence and done-when; rounds 1 to 10, 3 when not named", () => {
    expect(parseGoalInput({ text: " ship it ", doneWhen: "it is live" })).toEqual({ text: "ship it", doneWhen: "it is live", maxRounds: DEFAULT_GOAL_ROUNDS });
    expect(parseGoalInput({ text: "a", doneWhen: "b", maxRounds: 10 }).maxRounds).toBe(10);
    for (const bad of [null, "x", { text: "a" }, { text: "", doneWhen: "b" }, { text: "a", doneWhen: "b", maxRounds: 0 }, { text: "a", doneWhen: "b", maxRounds: 11 }, { text: "a", doneWhen: "b", maxRounds: 2.5 }, { text: "a".repeat(501), doneWhen: "b" }]) {
      expect(() => parseGoalInput(bad)).toThrow(OrdersError);
    }
  });

  test("the verdict is strictly { met, reason }", () => {
    expect(parseVerdict('Here: {"met": true, "reason": "all green"}')).toEqual({ met: true, reason: "all green" });
    expect(parseVerdict('{"met": false, "reason": "  two\\n tests fail "}')).toEqual({ met: false, reason: "two tests fail" });
    for (const bad of ["yes", '{"met": "yes", "reason": "x"}', '{"met": true}', '{"met": true, "reason": ""}', "{met: true}"]) expect("error" in parseVerdict(bad)).toBe(true);
  });

  test("the prompt holds the goal, a capped tail and the last reply; the round's message has its header", () => {
    const earlier = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "ai" : "user", text: `message ${i} ${"x".repeat(900)}` }));
    const p = goalPrompt(GOAL, `All done.\n${statusLine("done")}`, earlier);
    expect(p).toStartWith(`<goal>\n${GOAL.text}\n</goal>\n<done_when>\n${GOAL.doneWhen}\n</done_when>\n<conversation>\n`);
    expect(p).toContain("<last_reply>\nAll done.\n</last_reply>");
    expect(p).not.toContain("message 0 ");
    expect(p).toContain("agent: message 39 ");
    expect(p.length).toBeLessThan(8_000);
    expect(goalPrompt(GOAL, "y".repeat(20_000), []).length).toBeLessThan(7_000);
    expect(GOAL_SYSTEM).toContain('{"met": true or false, "reason"');
    expect(roundMessage(GOAL, 2, 3, "lint fails")).toStartWith(`${roundHeader(2, 3)}\nThe goal is not met yet: lint fails\nGoal: ${GOAL.text}`);
    expect(roundClientId(4, "run-a")).toBe(roundClientId(4, "run-a"));
    expect(roundClientId(4, "run-a")).not.toBe(roundClientId(4, "run-b"));
  });
});

describe("the loop", () => {
  test("not met starts one more turn through the topic's own path; met ends it and the topic stays done", async () => {
    const answers = [notMet("the tests were not run"), met()];
    const h = harness({ evaluate: () => answers.shift()! });
    const topic = await withGoal(h);
    h.store.patchTopic(topic, { mode: "plan" });
    h.turns[0]!.end("I changed the parser.", "sid-eng");
    await h.settle();
    // The check read the goal and the reply, said not met; round 1 went to the Engineer in plan mode.
    expect(h.prompts[0]!.prompt).toContain("<last_reply>\nI changed the parser.\n</last_reply>");
    expect(h.turns).toHaveLength(2);
    expect(h.bodies[1]).toMatchObject({ sessionId: "sid-eng", permissionMode: "plan" });
    expect(String(h.bodies[1]!.message)).toStartWith(`${roundHeader(1, 3)}\nThe goal is not met yet: the tests were not run`);
    expect(h.store.ofTopic(topic).at(-1)).toMatchObject({ via: "goal", routedBy: "goal" });
    expect(h.service.goals.view(topic)).toMatchObject({ rounds: 1, maxRounds: 3, status: "active", checks: [{ round: 0, verdict: "not-met", reason: "the tests were not run" }] });
    h.turns[1]!.end("bun test: 42 pass, 0 fail.", "sid-eng");
    await h.settle();
    expect(h.turns).toHaveLength(2);
    expect(h.store.topic(topic)!.state).toBe("done");
    expect(h.service.goals.view(topic)).toMatchObject({ status: "met", rounds: 1, checks: [{ verdict: "not-met" }, { round: 1, verdict: "met" }] });
    expect(h.notes).toEqual([]);
    // Met stays met: a later order's turn is not checked again.
    await h.service.submit({ clientId: uuid(), text: "thanks", topicId: topic });
    await h.settle();
    h.turns[2]!.end("You're welcome.", "sid-eng");
    await h.settle();
    expect(h.prompts).toHaveLength(2);
  });

  test("the cap: not met after the last round waits for the person, notified with the reason", async () => {
    const h = harness({ evaluate: () => notMet("lint still fails") });
    const topic = await withGoal(h, { ...GOAL, maxRounds: 2 });
    h.turns[0]!.end("Tried.");
    await h.settle();
    h.turns[1]!.end("Tried again.");
    await h.settle();
    expect(String(h.bodies[2]!.message)).toStartWith(roundHeader(2, 2));
    h.turns[2]!.end("And again.");
    await h.settle();
    expect(h.turns).toHaveLength(3);
    expect(h.store.topic(topic)!.state).toBe("needs-you");
    expect(h.service.goals.view(topic)).toMatchObject({ status: "stalled", rounds: 2 });
    expect(h.notes.at(-1)).toMatchObject({ title: "Waiting for you: make the tests pass", text: "Goal not met after 2 rounds: lint still fails" });
    // The person's next order counts from 0 again.
    await h.service.submit({ clientId: uuid(), text: "try the other linter", topicId: topic });
    await h.settle();
    expect(h.service.goals.view(topic)).toMatchObject({ status: "active", rounds: 0 });
  });

  for (const [name, answer, words] of [
    ["an error", { ok: false, error: "the runtime is down" } as GoalAnswer, "The goal check could not run: the runtime is down."],
    ["a budget's refusal", { ok: false, error: "budget exceeded: the daily budget of the Space is used up", budget: true } as GoalAnswer, "The goal check could not run: a daily budget refused it (budget exceeded"],
    ["an unparsable answer", { ok: true, text: "Looks good to me!" } as GoalAnswer, "The goal check could not run: the answer held no JSON object."],
  ] as const) {
    test(`${name} never starts a round: the topic waits for the person`, async () => {
      const h = harness({ evaluate: () => answer });
      const topic = await withGoal(h);
      h.turns[0]!.end("Done, I think.");
      await h.settle();
      expect(h.turns).toHaveLength(1);
      expect(h.store.topic(topic)!.state).toBe("needs-you");
      expect(h.service.goals.view(topic)).toMatchObject({ status: "unchecked", rounds: 0, checks: [{ verdict: "error" }] });
      expect(h.notes.at(-1)!.text).toStartWith(words);
    });
  }

  test("a timeout, or no model at all, never starts a round either", async () => {
    const slow = harness({ evaluate: () => new Promise<GoalAnswer>(() => {}), goalTimeoutMs: 30 });
    const t1 = await withGoal(slow);
    slow.turns[0]!.end("Done.");
    await slow.settle();
    expect(slow.turns).toHaveLength(1);
    expect(slow.notes.at(-1)!.text).toStartWith("The goal check could not run: no answer within 0 s");
    expect(slow.store.topic(t1)!.state).toBe("needs-you");
    const none = harness({ noEvaluate: true });
    await withGoal(none);
    none.turns[0]!.end("Done.");
    await none.settle();
    expect(none.turns).toHaveLength(1);
    expect(none.notes.at(-1)!.text).toStartWith("The goal check could not run: no model for the goal check");
  });

  test("only a done end is checked: not a question, a failure, a stop, or while a delegation is out", async () => {
    const h = harness({ evaluate: () => notMet() });
    const topic = await withGoal(h);
    h.turns[0]!.end("Which test runner should I use?");
    await h.settle();
    expect(h.store.topic(topic)!.state).toBe("needs-you");
    await h.service.submit({ clientId: uuid(), text: "bun", topicId: topic });
    await h.settle();
    h.turns[1]!.cb.onFinish("the CLI crashed");
    await h.settle();
    expect(h.store.topic(topic)!.state).toBe("failed");
    await h.service.submit({ clientId: uuid(), text: "again", topicId: topic });
    await h.settle();
    h.activity.running = true;
    h.turns[2]!.end("Delegated the fix.");
    await h.settle();
    expect(h.store.topic(topic)!.state).toBe("working");
    h.activity.running = false;
    expect(h.prompts).toHaveLength(0);
    // A stop by the person pauses the goal until their next order.
    await h.service.submit({ clientId: uuid(), text: "go", topicId: topic });
    await h.settle();
    h.runs.stop(h.store.topic(topic)!.runId!);
    await h.settle();
    expect(h.prompts).toHaveLength(0);
    expect(h.service.goals.view(topic)!.status).toBe("paused");
    await h.service.submit({ clientId: uuid(), text: "go on", topicId: topic });
    await h.settle();
    expect(h.service.goals.view(topic)!.status).toBe("active");
    h.turns.at(-1)!.end("Finished.");
    await h.settle();
    expect(h.prompts).toHaveLength(1);
  });

  test("the person's order while the check runs wins: its verdict starts nothing", async () => {
    let answer!: (a: GoalAnswer) => void;
    const h = harness({ evaluate: () => new Promise<GoalAnswer>((r) => { answer = r; }) });
    const topic = await withGoal(h);
    h.turns[0]!.end("Half of it.");
    await h.service.idle();
    expect(h.service.goals.view(topic)!.status).toBe("checking");
    await h.service.submit({ clientId: uuid(), text: "also update the README", topicId: topic });
    await h.service.idle();
    answer(notMet());
    await h.settle();
    // One turn for the person's order, none for the goal.
    expect(h.turns).toHaveLength(2);
    expect(h.bodies[1]!.message).toBe("also update the README");
    expect(h.service.goals.view(topic)).toMatchObject({ status: "active", rounds: 0, checks: [] });
  });

  test("after the person's order the rounds count from 0 again, and the next not met starts one", async () => {
    const h = harness({ evaluate: () => notMet() });
    const topic = await withGoal(h);
    h.turns[0]!.end("Done.", "sid-eng");
    await h.settle();
    expect(h.turns).toHaveLength(2);
    // Round 1 ends in a question; the person answers, and that turn's end is not met either.
    h.turns[1]!.end(`Which linter?\n${statusLine("needs-you")}`, "sid-eng");
    await h.settle();
    await h.service.submit({ clientId: uuid(), text: "Biome", topicId: topic });
    await h.settle();
    expect(h.turns).toHaveLength(3);
    h.turns[2]!.end("Linted.", "sid-eng");
    await h.settle();
    expect(h.turns).toHaveLength(4);
    expect(String(h.turns[3]!.turn.message)).toStartWith(roundHeader(1, 3));
    expect(h.store.ofTopic(topic).filter((o) => o.via === "goal")).toHaveLength(2);
    expect(h.service.goals.view(topic)).toMatchObject({ status: "active", rounds: 1 });
  });

  test("a message the person writes in the topic's conversation takes a stopped goal up as an order does; no other turn does", async () => {
    const h = harness({ evaluate: () => notMet() });
    const topic = await withGoal(h, { ...GOAL, maxRounds: 1 });
    h.turns[0]!.end("Tried.", "sid-eng");
    await h.settle();
    h.turns[1]!.end("Tried again.", "sid-eng");
    await h.settle();
    expect(h.service.goals.view(topic)).toMatchObject({ status: "stalled", rounds: 1 });
    // A delegation's result, a job of its own, an app's: the goal stays where it stopped.
    const inChat = async (words: string, spec: { trigger?: "delegation" | "background"; unattended?: boolean } = {}) => {
      h.runs.start({ agent: "space/engineer", runtime: scripted(h.turns), turn: { message: words, sessionId: "sid-eng", cwd: "/" }, ...spec });
      const status = h.service.goals.view(topic)!.status;
      h.turns.at(-1)!.end("Done.", "sid-eng");
      await h.settle();
      return status;
    };
    expect(await inChat("Delegation #1: done", { trigger: "delegation" })).toBe("stalled");
    expect(await inChat("", { trigger: "background" })).toBe("stalled");
    expect(await inChat("from a script", { unattended: true })).toBe("stalled");
    const before = h.prompts.length;
    expect(await inChat("try the other linter")).toBe("active");
    // Its end is checked, and gives a round.
    expect(h.prompts).toHaveLength(before + 1);
    expect(String(h.bodies.at(-1)!.message)).toStartWith(roundHeader(1, 1));
  });

  test("a round still waiting gives way to the person's order", async () => {
    const h = harness();
    const topic = await withGoal(h);
    h.turns[0]!.end("Done.");
    await h.settle();
    const { order: round } = await h.store.add({ clientId: roundClientId(1, "run-a"), text: roundMessage(GOAL, 1, 3, "x"), via: "goal" });
    h.store.sort(round.id, topic, "goal");
    const { order: person } = await h.store.add({ clientId: uuid(), text: "stop, do this instead", via: "type" });
    h.store.sort(person.id, topic, "person");
    const waiting = await h.service.goals.yieldToPerson(topic, h.store.waiting(topic));
    expect(waiting.map((o) => o.id)).toEqual([person.id]);
    expect(h.store.get(round.id)).toBeUndefined();
    // Alone, a round goes.
    const alone = await h.store.add({ clientId: roundClientId(1, "run-b"), text: "r", via: "goal" });
    expect((await h.service.goals.yieldToPerson(topic, [alone.order])).length).toBe(1);
  });

  test("a goal set later on a done topic is checked at once; cleared, a check in flight is dropped", async () => {
    let answer!: (a: GoalAnswer) => void;
    const h = harness({ evaluate: () => new Promise<GoalAnswer>((r) => { answer = r; }) });
    await h.service.submit({ clientId: uuid(), text: "make the tests pass", to: "engineer" });
    await h.settle();
    h.turns[0]!.end("Done: 3 tests pass.", "sid-eng");
    await h.settle();
    const set = await h.call("/api/orders/topics/1/goal", "PUT", { ...GOAL, maxRounds: 4 });
    expect(set.status).toBe(200);
    expect(set.body.topic.goal).toMatchObject({ text: GOAL.text, doneWhen: GOAL.doneWhen, maxRounds: 4, rounds: 0, status: "checking" });
    // No reply of this turn in hand: the conversation's last message is the reply.
    expect(h.prompts[0]!.prompt).toContain("<last_reply>\nWorking on it.\n</last_reply>");
    expect((await h.call("/api/orders/topics/1/goal", "DELETE")).body).toEqual({ ok: true, removed: true });
    answer(notMet());
    await h.settle();
    expect(h.turns).toHaveLength(1);
    expect((await h.call("/api/orders/topics/1")).body.topic.goal).toBeUndefined();
    expect((await h.call("/api/orders/topics/1/goal", "PUT", { text: "x" })).status).toBe(400);
    expect((await h.call("/api/orders/topics/9/goal", "PUT", GOAL)).status).toBe(404);
    const group = h.store.addGroup("Launch", "director");
    expect((await h.call(`/api/orders/topics/${group.id}/goal`, "PUT", GOAL)).status).toBe(400);
    expect((await h.call("/api/orders", "POST", { text: "x", id: uuid(), goal: { text: "only words" } })).status).toBe(400);
  });

  test("a restart checks a cut check once and never starts its round twice", async () => {
    const db = new Database(":memory:");
    const data = tempDir();
    const first = harness({ db, data, evaluate: () => new Promise<GoalAnswer>(() => {}) });
    const topic = await withGoal(first);
    first.turns[0]!.end("Done.", "sid-eng");
    await first.service.idle();
    expect(first.service.goals.view(topic)!.status).toBe("checking");
    const { checkedRun } = first.store.goals.get(topic)!;
    first.service.stop();
    // The next start checks it again: not met, round 1.
    const second = harness({ db, data, evaluate: () => notMet("no proof") });
    await second.settle();
    expect(second.prompts).toHaveLength(1);
    expect(second.turns).toHaveLength(1);
    expect(String(second.turns[0]!.turn.message)).toStartWith(roundHeader(1, 3));
    expect(second.store.ofTopic(topic).filter((o) => o.via === "goal")).toHaveLength(1);
    second.service.stop();
    // Cut again after its round's order was made: the round is counted, not made or checked again.
    const goal = second.store.goals.get(topic)!;
    second.store.goals.patch(goal.id, { status: "checking", rounds: 0, checkedRun });
    const third = harness({ db, data, evaluate: () => notMet() });
    await third.settle();
    expect(third.prompts).toHaveLength(0);
    expect(third.store.ofTopic(topic).filter((o) => o.via === "goal")).toHaveLength(1);
    expect(third.service.goals.view(topic)).toMatchObject({ status: "active", rounds: 1 });
  });
});
