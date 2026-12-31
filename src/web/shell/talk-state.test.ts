import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeEdit, editItem } from "../develop/develop-composer-rules.ts";
import type { KV } from "../storage.ts";
import { ONE_PICTURE, adopt, askAside, begun, childLevel, closeAside, conversationId, deliver, drain, handQueue, holdQueue, knownOf, reachOf, readChoice, requeue, runOf, sawEnd, setQueue, settingsOf, setSaying, sidIn, startOn, started, warmUp, watchQueue, writeChoice } from "./talk-state.ts";

type Call = { method: string; path: string; body: Record<string, unknown> };
let calls: Call[] = [];
let answer: (path: string) => Response = () => Response.json({ ok: true });
const real = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", path: String(input), body: typeof init?.body === "string" ? JSON.parse(init.body) : {} });
    return answer(String(input));
  }, { preconnect: real.preconnect });
});
afterEach(() => void (globalThis.fetch = real));

const runAnswer = (run: string, conversation?: string) => new Response("", { headers: { "x-run-id": run, ...(conversation ? { "x-conversation-id": conversation } : {}) } });
const row = { id: "c1", source: "chat" as const, agent: "space/assistant", machine: null, sid: "s1", ref: null };
const settings = { model: null, permission: "ask" as const, effort: null };
const say = (message: string) => ({ message, images: [] });

describe("which run a conversation is on", () => {
  test("one begun here is followed before the list has it, and to its end when the list already calls it over", () => {
    const k = { started: { runId: "r2", over: "r1" }, over: new Set<string>() };
    expect(runOf({ runId: "r1", state: "idle" }, k)).toEqual({ runId: "r2", running: true });
    expect(runOf({ runId: "r2", state: "idle" }, k)).toEqual({ runId: "r2", running: true });
    expect(runOf({ runId: "r2", state: "working" }, { ...k, over: new Set(["r2"]) })).toEqual({ runId: "r2", running: false });
    expect(runOf({ runId: "r3", state: "needs-you" }, k)).toEqual({ runId: "r3", running: true });
  });
});

test("a child begins at the level its newest delegation gave it, whatever the Space sets", () => {
  const d = (permission: "ask" | "edit", session: string | null, runId: string | null, machine = "") => ({ permission, to: { machine, session, runId } });
  const all = [d("edit", "s1", "r1"), d("ask", "s1", "r2"), d("edit", null, "r3"), d("edit", "s4", null, "david")];
  expect(childLevel(all, { sid: "s1", runId: "r9" })).toBe("ask");
  expect(childLevel(all, { sid: null, runId: "r3" })).toBe("edit");
  expect(childLevel(all, { sid: "s4", runId: null })).toBeNull();
  expect(childLevel(all, { sid: null, runId: null })).toBeNull();
});

describe("a message goes", () => {
  test("to a chat with its session and its id, asking first said out loud", async () => {
    answer = () => runAnswer("r1", "c1");
    expect(await startOn(reachOf(row), settings, say("hi"))).toEqual({ run: "r1", conversation: "c1" });
    expect(calls[0]).toMatchObject({ method: "POST", path: "/api/agents/space/assistant/chat", body: { message: "hi", sessionId: "s1", conversationId: "c1", permissionMode: "default" } });
  });

  test("to a peer's agent through the peer, and its conversation is the peer's", async () => {
    answer = () => runAnswer("r1", "u1");
    const r = await startOn(reachOf({ ...row, id: "", machine: "david", sid: null }), { ...settings, permission: "full" }, say("hi"));
    expect(r.conversation).toBe("david/u1");
    expect(calls[0]!.path).toBe("/api/peers/david/agents/space/assistant/chat");
    expect(calls[0]!.body.permissionMode).toBe("bypassPermissions");
    expect(calls[0]!.body.conversationId).toBeUndefined();
    expect(conversationId("david", "david/u1")).toBe("david/u1");
  });

  test("to a peer's topic or Develop session by its id, never to this Space's own of the same number", async () => {
    answer = () => runAnswer("r1");
    for (const [source, agent] of [["develop", "space/developer"], ["topic", "space/director"]] as const) {
      calls = [];
      await startOn(reachOf({ ...row, id: "david/u7", machine: "david", source, agent, sid: null, ref: 7 }), settings, say("hi"));
      expect(calls).toMatchObject([{ path: `/api/peers/david/agents/${agent}/chat`, body: { conversationId: "david/u7" } }]);
      expect(calls[0]!.body.develop).toBeUndefined();
    }
  });

  test("to a Develop session just made on a peer, by the number that peer gave it", async () => {
    answer = () => runAnswer("r1", "u9");
    const r = await startOn(reachOf({ ...row, id: "", machine: "lab", source: "develop", agent: "space/developer", sid: null, ref: 7 }), { ...settings, permission: "edit" }, say("hi"));
    expect(calls).toMatchObject([{ path: "/api/peers/lab/agents/space/developer/chat", body: { develop: 7, permissionMode: "acceptEdits" } }]);
    expect(r).toEqual({ run: "r1", conversation: "lab/u9" });
  });

  test("to a listed chat whose first turn named no session", async () => {
    answer = () => runAnswer("r1", "c1");
    await startOn(reachOf({ ...row, sid: null }), settings, say("again"));
    expect(calls[0]!.body).toMatchObject({ conversationId: "c1" });
  });

  test("as a copy's first turn", async () => {
    answer = () => runAnswer("r1");
    await startOn(reachOf({ ...row, id: "", sid: null }, "s0"), settings, say("hi"));
    expect(calls[0]!.body).toMatchObject({ sessionId: "s0", fork: true });
  });

  test("to a topic nobody answered yet as an order", async () => {
    answer = () => Response.json({ ok: true });
    const r = await startOn(reachOf({ ...row, source: "topic", agent: "space/director", sid: null, ref: 7 }), { ...settings, permission: "plan" }, say("tidy up"));
    expect(r.run).toBeNull();
    expect(calls[0]).toMatchObject({ path: "/api/orders", body: { text: "tidy up", topic: 7, mode: "plan" } });
  });

  test("a topic's first order with more pictures than it can take is refused before it leaves", async () => {
    answer = () => Response.json({ ok: true });
    const topic = reachOf({ ...row, source: "topic", agent: "space/director", sid: null, ref: 7 });
    const image = (name: string) => ({ name, mediaType: "image/png", data: "iVBORw0KGgo=" });
    await expect(startOn(topic, settings, { message: "look", images: [image("a"), image("b")] })).rejects.toThrow(ONE_PICTURE);
    expect(calls).toHaveLength(0);
    await startOn(topic, settings, { message: "look", images: [image("a")] });
    expect(calls[0]!.body).toMatchObject({ text: "look", image: { mediaType: "image/png" } });
  });
});

describe("the process of a message being written is asked for", () => {
  const at = (n: number) => calls.map((c) => c.path)[n];
  const quiet = { interactive: true, permissionMode: "default" };
  test("once for what it will go with, again when that changes and after a message took it", async () => {
    warmUp(reachOf(row), settings);
    warmUp(reachOf(row), settings);
    expect(calls).toEqual([{ method: "POST", path: "/api/agents/space/assistant/warm", body: { ...quiet, sessionId: "s1", conversationId: "c1" } }]);
    warmUp(reachOf(row), { ...settings, model: "agy/basic" });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.model).toBe("agy/basic");
    answer = () => runAnswer("r1");
    await startOn(reachOf(row), { ...settings, model: "agy/basic" }, say("hi"));
    warmUp(reachOf(row), { ...settings, model: "agy/basic" });
    expect(calls).toHaveLength(4);
    // Taken back by its Space after a while.
    warmUp(reachOf(row), { ...settings, model: "agy/basic" }, null, Date.now() + 3 * 60_000);
    expect(calls).toHaveLength(5);
  });

  test("where the message will go: a project here or on a peer, a session here; a copy has none", () => {
    const fresh = { ...row, id: "", source: "develop" as const, agent: "space/developer", sid: null };
    warmUp(reachOf(fresh), settings, 3);
    expect(at(0)).toBe("/api/agents/space/developer/warm");
    expect(calls[0]!.body).toEqual({ interactive: true, project: 3 });
    warmUp(reachOf({ ...fresh, machine: "lab" }), settings, 3);
    expect(at(1)).toBe("/api/peers/lab/agents/space/developer/warm");
    expect(calls[1]!.body).toEqual({ ...quiet, project: 3 });
    warmUp(reachOf({ ...row, source: "develop", agent: "space/developer", ref: 7 }), settings);
    expect(calls[2]!.body).toEqual({ interactive: true, develop: 7 });
    warmUp(reachOf({ ...row, id: "", sid: null }, "s0"), settings);
    warmUp(reachOf({ ...row, source: "topic", agent: "space/director", sid: null, ref: 7 }), settings);
    expect(calls).toHaveLength(3);
  });
});

test("what the person just sent is kept until its turn is over", () => {
  setSaying("s9", say("hi"));
  started("s9", "r1", null);
  expect(knownOf("s9").saying?.message).toBe("hi");
  sawEnd("s9", "r1", null);
  expect(knownOf("s9").saying).toBeUndefined();
});

describe("messages that wait for a turn to end", () => {
  test("go as one; refused, they come back and wait for the person", async () => {
    const c = reachOf({ ...row, id: "q1" });
    setQueue("q1", [say("a"), say("b")]);
    answer = () => runAnswer("r9");
    await drain(c, settings, "r8");
    expect(calls[0]!.body.message).toBe("a\n\nb");
    expect(knownOf("q1")).toMatchObject({ queue: [], started: { runId: "r9", over: "r8" } });
    setQueue("q1", [say("c")]);
    answer = () => Response.json({ ok: false, error: "busy" }, { status: 409 });
    await drain(c, settings, "r9");
    expect(knownOf("q1")).toMatchObject({ queue: [say("c")], refused: "busy" });
    await drain(c, settings, "r9");
    expect(calls).toHaveLength(2);
  });

  test("a command between them goes alone; what is behind it waits for its end, however often the queue is looked at", async () => {
    const c = reachOf({ ...row, id: "q3" });
    setQueue("q3", [say("a"), say("/compact keep a"), say("b")]);
    answer = () => runAnswer("r1");
    await Promise.all([drain(c, settings, "r0"), drain(c, settings, "r0")]);
    expect(calls.map((x) => x.body.message)).toEqual(["a"]);
    await drain(c, settings, "r1");
    expect(calls[1]!.body).toMatchObject({ message: "/compact keep a", command: "compact" });
    expect(knownOf("q3").queue).toEqual([say("b")]);
    answer = () => Response.json({ ok: false, error: "busy" }, { status: 409 });
    await drain(c, settings, "r2");
    expect(knownOf("q3")).toMatchObject({ queue: [say("b")], refused: "busy" });
  });

  test("wait for an edit, also when the turn has ended, and go with its words; opening one sends nothing that was refused", async () => {
    const c = reachOf({ ...row, id: "q4" });
    setQueue("q4", [say("a"), say("b")]);
    setQueue("q4", (q) => editItem(q, 1, "b, but better"));
    answer = () => Response.json({ ok: false, error: "busy" }, { status: 409 });
    await drain(c, settings, "r8");
    expect(calls).toHaveLength(0);
    setQueue("q4", (q) => closeEdit(q, true));
    await drain(c, settings, "r8");
    expect(calls[0]!.body.message).toBe("a\n\nb, but better");
    setQueue("q4", (q) => editItem(q, 0, "x"));
    expect(knownOf("q4").refused).toBe("busy");
    setQueue("q4", (q) => closeEdit(q, false));
    expect(knownOf("q4").refused).toBe("busy");
    // Changed, or handed back as it is: again.
    setQueue("q4", (q) => q);
    expect(knownOf("q4").refused).toBeUndefined();
  });

  test("go also when the conversation was left", async () => {
    const c = reachOf({ ...row, id: "q2" });
    setQueue("q2", [say("later")]);
    answer = () => runAnswer("r2");
    let end = () => {};
    watchQueue(c, settings, "r1", () => new Promise<null>((r) => (end = () => r(null))));
    expect(calls).toHaveLength(0);
    end();
    await Bun.sleep(5);
    expect(calls[0]!.body.message).toBe("later");
  });
});

test("a side question names its conversation and is nothing the conversation knows; a newer one takes its place", async () => {
  const c = reachOf({ ...row, id: "a1" });
  answer = (path) => (path.endsWith("/chat") ? runAnswer(`side${calls.length}`) : Response.json({ ok: true }));
  await askAside(c, settings, "why?");
  expect(calls[0]).toMatchObject({ body: { message: "why?", aside: true, sessionId: "s1", conversationId: "a1" } });
  expect(knownOf("a1")).toMatchObject({ aside: { question: "why?", runId: "side1" }, queue: [] });
  expect(knownOf("a1").started).toBeUndefined();
  await askAside(c, settings, "/compact is what?");
  expect(calls[1]!.path).toEndWith("/runs/side1/stop");
  expect(calls[2]!.body.command).toBeUndefined();
  closeAside("a1");
  expect(knownOf("a1").aside).toBeUndefined();
  answer = () => Response.json({ ok: false, error: "cannot" }, { status: 501 });
  await askAside(c, settings, "and now?");
  expect(knownOf("a1").aside).toEqual({ question: "and now?", runId: null, error: "cannot" });
});

test("a conversation that got its id keeps what is known of it, and an end is taken once", () => {
  started("new:1", "r1", null);
  adopt("new:1", "c9");
  expect(knownOf("new:1").started).toBeUndefined();
  expect(knownOf("c9").started?.runId).toBe("r1");
  const turn = { id: "t", person: "hi", steps: [], end: "done" as const };
  sawEnd("c9", "r1", turn);
  sawEnd("c9", "r1", turn);
  sawEnd("c9", "r2", null);
  expect(knownOf("c9").ended).toHaveLength(1);
  expect([...knownOf("c9").over]).toEqual(["r1", "r2"]);
});

test("the session id is read off the events that name it", () => {
  expect(sidIn({ type: "system", subtype: "init", session_id: "s" })).toBe("s");
  expect(sidIn({ type: "assistant", session_id: "s" })).toBeNull();
});

test("a choice stays with its conversation; without one the Space's level holds, and a Develop session has its own", () => {
  const map = new Map<string, string>();
  const kv = (): KV => ({ getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) });
  writeChoice("c1", { permission: "edit" }, kv);
  expect(readChoice("c1", kv)).toEqual({ permission: "edit" });
  expect(readChoice("c2", kv)).toEqual({});
  map.set("shell.talk.c3", '{"permission":"root","model":3}');
  expect(readChoice("c3", kv)).toEqual({});
  expect(settingsOf(null, {}, "edit").permission).toBe("edit");
  expect(settingsOf(null, { permission: "plan" }, "edit").permission).toBe("plan");
  expect(settingsOf({ model: "claude/opus", permission: "full", effort: "high" }, { permission: "plan" }, "ask")).toEqual({ model: "claude/opus", permission: "full", effort: "high" });
});

describe("a message on its way", () => {
  const quick = { waitsMs: [1] };
  const cut = () => { throw new TypeError("Load failed"); };

  test("is known from the press until the Space has it; after two lost answers the page says so, and the request stays the same", async () => {
    let n = 0;
    const seen: boolean[][] = [];
    answer = () => {
      seen.push(knownOf("w1").going.map((g) => g.asking));
      return ++n < 4 ? cut() : runAnswer("r1");
    };
    const r = await deliver("w1", say("hi"), (send) => startOn(reachOf({ ...row, id: "w1" }), settings, say("hi"), {}, send), quick);
    expect(r.run).toBe("r1");
    expect(seen).toEqual([[false], [false], [true], [true]]);
    expect(new Set(calls.map((c) => c.body.requestId)).size).toBe(1);
    expect(knownOf("w1").going).toEqual([]);
  });

  test("taken back, the words are the person's again", async () => {
    answer = cut;
    const turn = say("hi");
    const done = deliver("w2", turn, (send) => startOn(reachOf({ ...row, id: "w2" }), settings, turn, {}, send), quick).catch((e: Error) => e.name);
    while (!knownOf("w2").going[0]?.asking) await Bun.sleep(1);
    expect(knownOf("w2").going[0]!.turn).toBe(turn);
    knownOf("w2").going[0]!.stop();
    expect(await done).toBe("AnswerLost");
    expect(knownOf("w2").going).toEqual([]);
  });

  test("holds the queue behind it, and moves with its conversation", async () => {
    let open = () => {};
    const gate = new Promise<void>((r) => (open = r));
    const first = deliver("new:r1", say("first"), () => gate);
    setQueue("new:r1", [say("second")]);
    adopt("new:r1", "w3");
    await drain(reachOf({ ...row, id: "w3" }), settings, null);
    expect(calls).toEqual([]);
    expect(knownOf("w3").queue).toHaveLength(1);
    open();
    await first;
    expect(knownOf("w3").going).toEqual([]);
    answer = () => runAnswer("r2");
    await drain(reachOf({ ...row, id: "w3" }), settings, null);
    expect(calls).toHaveLength(1);
  });

  test("a topic's first order carries an id too", async () => {
    answer = () => Response.json({ ok: true });
    await startOn(reachOf({ ...row, id: "t9", source: "topic", sid: null, ref: 9 }), settings, say("begin"));
    expect(calls[0]).toMatchObject({ path: "/api/orders", body: { text: "begin", topic: 9, id: expect.stringMatching(/^[0-9a-f-]{36}$/) } });
  });
});

test("what is written while a message is on its way goes after it, in its order", async () => {
  const behind = (message: string) => ({ ...say(message), behind: true as const });
  const c = reachOf({ ...row, id: "b1" });
  let answered!: () => void;
  const late = new Promise<void>((r) => (answered = r));
  const real = answer;
  const first = deliver("b1", say("first"), async (send) => (await late, begun(c, settings, say("first"), null, send)));
  setQueue("b1", (q) => [...q, behind("second")]);
  // Nothing overtakes it, and the run is known before it stops counting as on its way.
  let ran: string | undefined | null = null;
  await drain(c, settings, null);
  expect(calls).toEqual([]);
  answer = () => runAnswer("r1");
  const gone = (async () => {
    while (knownOf("b1").going.length) (ran = knownOf("b1").started?.runId), await Promise.resolve();
  })();
  answered();
  await first;
  await gone;
  answer = real;
  expect(ran!).toBe("r1");
  expect(knownOf("b1").queue).toEqual([behind("second")]);

  // One the running turn no longer took goes before those that were written after it, and after what waited already.
  setQueue("b1", [say("/compact"), behind("third")]);
  requeue("b1", say("second"));
  expect(knownOf("b1").queue.map((x) => x.message)).toEqual(["/compact", "second", "third"]);

  // It did not go at all: what follows it waits for the person.
  holdQueue("b1", "busy");
  expect(knownOf("b1")).toMatchObject({ refused: "busy", queue: [say("/compact"), say("second"), say("third")] });
  await drain(c, settings, "r1");
  expect(knownOf("b1").queue).toHaveLength(3);
  holdQueue("b2", "busy");
  expect(knownOf("b2").refused).toBeUndefined();

  // The start's go with the conversation its message began.
  setQueue("new", [behind("more")]);
  handQueue("new", "b3");
  expect([knownOf("new").queue, knownOf("b3").queue]).toEqual([[], [behind("more")]]);
});
