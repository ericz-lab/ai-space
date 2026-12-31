import { afterEach, expect, test } from "bun:test";
import { Conversation, fromTranscript } from "./conversation.ts";
import { eventually } from "../../space/testing.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test("a transcript: the stored context, what each message carried, folded steps", () => {
  const { msgs, anchor } = fromTranscript({
    ok: true,
    context: { summary: "Notes · Monthly", items: [{ kind: "note", id: 7, title: "Monthly" }] },
    messages: [
      { role: "user", text: "first" },
      { role: "ai", text: "", steps: [{ kind: "tool", name: "Bash", input: "ls", output: "x", failed: false }, { kind: "text", text: "done" }] },
      { role: "user", text: "second", attached: { selection: "three lines" } },
      { role: "ai", text: "plain" },
    ],
  });
  expect(anchor?.summary).toBe("Notes · Monthly");
  expect(msgs[0]).toMatchObject({ role: "user", carried: ["context"] });
  expect(msgs[2]).toMatchObject({ role: "user", carried: ["selection"] });
  expect(msgs[1]).toMatchObject({ role: "ai", historic: true });
  expect((msgs[1] as { steps: unknown[] }).steps).toHaveLength(2);
  expect((msgs[3] as { steps: { text: string }[] }).steps[0]!.text).toBe("plain");
  expect(fromTranscript({ context: null, messages: [{ role: "user", text: "x" }] }).msgs[0]).toMatchObject({ carried: [] });
});

test("a turn: POST chat on the machine's base, the stream to steps, the session kept; the next turn names it", async () => {
  const bodies: { url: string; body: Record<string, unknown> }[] = [];
  const events = [
    { type: "system", subtype: "init", session_id: "s1" },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "Hi there" }] } },
    { type: "done" },
  ];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    bodies.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
    const sse = events.map((e, i) => `id: ${i + 1}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    return new Response(sse, { headers: { "x-run-id": "r1" } });
  }) as typeof fetch;
  const c = new Conversation("/_space/assistant?machine=", () => "claude/basic", (k) => k);
  await c.send({ message: "hello", context: { summary: "S" } });
  expect(bodies[0]!.url).toBe("/_space/assistant/chat?machine=");
  expect(bodies[0]!.body).toEqual({ requestId: expect.any(String), message: "hello", context: { summary: "S" }, model: "claude/basic", interactive: true });
  expect(c.state.sid).toBe("s1");
  expect(c.state.anchor).toEqual({ summary: "S" });
  const ai = c.state.msgs[1]!;
  expect(ai.role).toBe("ai");
  if (ai.role === "ai") {
    expect(ai.live).toBe(false);
    expect(ai.steps.map((s) => s.kind)).toEqual(["tool", "text"]);
  }
  expect(c.state.msgs[0]).toMatchObject({ role: "user", carried: ["context"] });
  await c.send({ message: "again" });
  expect(bodies[1]!.body).toEqual({ requestId: expect.any(String), message: "again", sessionId: "s1", model: "claude/basic", interactive: true });
});

test("a failed turn keeps the turn to retry", async () => {
  globalThis.fetch = (async () => Response.json({ error: "runtime codex is not configured" }, { status: 501 })) as unknown as typeof fetch;
  const c = new Conversation("/_space/assistant?machine=", () => "", (k) => k);
  await c.send({ message: "x", context: { summary: "S" } });
  const ai = c.state.msgs[1]!;
  expect(ai.role === "ai" && ai.failed && ai.retry?.context).toEqual({ summary: "S" });
  expect(ai.role === "ai" && ai.note).toContain("not configured");
  expect(c.state.busy).toBe(false);
});

test("a message steered into the running turn shows in that reply only, not as a bubble of its own below it", async () => {
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  const steered: Record<string, unknown>[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url.includes("/steer")) { steered.push(JSON.parse(String(init?.body))); return Response.json({ ok: true }); }
    const enc = new TextEncoder();
    const body = new ReadableStream({
      async start(c) {
        c.enqueue(enc.encode(`id: 1\ndata: ${JSON.stringify({ type: "system", subtype: "init", session_id: "s1" })}\n\n`));
        await held;
        c.enqueue(enc.encode(`id: 2\ndata: ${JSON.stringify({ type: "steer", text: "keep going" })}\n\n`));
        c.enqueue(enc.encode(`id: 3\ndata: ${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "heard" }] } })}\n\ndata: {"type":"done"}\n\n`));
        c.close();
      },
    });
    return new Response(body, { headers: { "x-run-id": "r1" } });
  }) as typeof fetch;
  const c = new Conversation("/_space/assistant?machine=", () => "", (k) => k);
  const first = c.send({ message: "wait" });
  while (!c.state.sid) await Bun.sleep(5);
  await c.send({ message: "keep going" });
  expect(steered).toEqual([{ requestId: expect.any(String), message: "keep going" }]);
  expect(c.state.msgs.map((m) => m.role)).toEqual(["user", "ai"]);
  expect(c.state.msgs[1]).toMatchObject({ role: "ai", pending: ["keep going"] });
  release();
  await first;
  expect(c.state.msgs.map((m) => m.role)).toEqual(["user", "ai"]);
  expect(c.state.msgs[1]).toMatchObject({ role: "ai", pending: [] });
});

test("a restored conversation follows its running turn and keeps the marks of that turn's message", async () => {
  globalThis.fetch = (async (url: string) => {
    if (url.includes("/sessions/s1")) return Response.json({ ok: true, context: { summary: "S" }, messages: [{ role: "user", text: "wait" }] });
    if (url.includes("/runs?recent")) return Response.json({ ok: true, runs: [{ id: "r1", sessionId: "s1", status: "running", message: "wait" }] });
    return new Response(`data: ${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "late" }] } })}\n\ndata: {"type":"done"}\n\n`);
  }) as typeof fetch;
  const c = new Conversation("/_space/assistant?machine=", () => "", (k) => k);
  await c.restore("s1");
  await eventually(() => c.state.msgs.length >= 2 && !c.state.busy);
  expect(c.state.msgs[0]).toMatchObject({ role: "user", text: "wait", carried: ["context"] });
  expect(c.state.msgs).toHaveLength(2);
});

/** A Space whose session `s1` has a turn running until `end()`, and which takes no steer. */
function runningSession() {
  let end: () => void = () => {};
  const held = new Promise<void>((r) => { end = r; });
  const sent: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url.includes("/sessions/")) return Response.json({ ok: true, messages: [{ role: "user", text: "wait" }] });
    if (url.includes("/runs?recent")) return Response.json({ ok: true, runs: [{ id: "r1", sessionId: "s1", status: "running", message: "wait" }] });
    if (url.includes("/steer")) return Response.json({ error: "no steer" }, { status: 409 });
    if (url.includes("/stop")) return Response.json({ ok: true });
    if (url.includes("/chat")) {
      sent.push(JSON.parse(String(init?.body)).message);
      return new Response(`data: {"type":"done"}\n\n`, { headers: { "x-run-id": "r2" } });
    }
    return new Response(new ReadableStream({
      async start(c) {
        await held;
        c.enqueue(new TextEncoder().encode(`data: {"type":"done"}\n\n`));
        c.close();
      },
    }));
  }) as typeof fetch;
  return { end, sent };
}
const until = async (ok: () => boolean) => { await eventually(ok); };

test("a message that waited for a followed turn is sent when that turn ends", async () => {
  const space = runningSession();
  const c = new Conversation("/_space/assistant?machine=", () => "", (k) => k);
  await c.restore("s1");
  await until(() => c.state.busy);
  await c.send({ message: "then this" });
  expect(c.state.msgs.at(-1)).toMatchObject({ role: "user", text: "then this", queued: true });
  space.end();
  await until(() => !c.state.busy);
  expect(space.sent).toEqual(["then this"]);
  expect(c.state.msgs.find((m) => m.role === "user" && m.text === "then this")).toMatchObject({ queued: false });
});

test("a followed turn that was stopped leaves the next one stoppable", async () => {
  const space = runningSession();
  const c = new Conversation("/_space/assistant?machine=", () => "", (k) => k);
  await c.restore("s1");
  await until(() => c.state.busy);
  await c.stop();
  expect(c.state.stopping).toBe(true);
  space.end();
  await until(() => !c.state.busy);
  expect(c.state).toMatchObject({ busy: false, stopping: false });
});

test("a message refused by a turn that ended meanwhile is sent, not left waiting", async () => {
  const space = runningSession();
  const c = new Conversation("/_space/assistant?machine=", () => "", (k) => k);
  await c.restore("s1");
  await until(() => c.state.busy);
  const answer = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url.includes("/steer")) { space.end(); await until(() => !c.state.busy); }
    return answer(url, init);
  }) as typeof fetch;
  await c.send({ message: "late" });
  expect(space.sent).toEqual(["late"]);
  expect(c.state.msgs.filter((m) => m.role === "user" && m.text === "late")).toHaveLength(1);
});

test("a transcript that comes after a new conversation was started is left out", async () => {
  let answer: () => void = () => {};
  const held = new Promise<void>((r) => { answer = r; });
  globalThis.fetch = (async () => {
    await held;
    return Response.json({ ok: true, messages: [{ role: "user", text: "old" }] });
  }) as unknown as typeof fetch;
  const c = new Conversation("/_space/assistant?machine=", () => "", (k) => k);
  const restoring = c.restore("s1");
  c.reset();
  answer();
  await restoring;
  expect(c.state).toMatchObject({ sid: null, msgs: [], started: false });
});

test("a message nobody can tell the fate of: the reply says it may have arrived, and Retry is the same message", async () => {
  const ids: unknown[] = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    ids.push(JSON.parse(String(init?.body)).requestId);
    if (ids.length === 1) return Response.json({ ok: false, error: "no answer", code: "unsure" }, { status: 502 });
    return new Response('id: 1\ndata: {"type":"done"}\n\n', { headers: { "x-run-id": "r1" } });
  }) as unknown as typeof fetch;
  const c = new Conversation("/_space/assistant?machine=", () => "", (k) => k);
  await c.send({ message: "x" });
  expect(c.state.msgs[1]).toMatchObject({ failed: true, note: "⚠️ chat.mayHave" });
  await c.retry(1);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
  expect(c.state.msgs[1]).toMatchObject({ live: false });
});

/** A session with a turn running, whose stream the test feeds; `sessions`: what a session's transcript answers. */
function fedSession(sessions: (url: string) => Response) {
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  const sent: string[] = [];
  const send = (...events: Record<string, unknown>[]) => { for (const e of events) feed.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`)); };
  const stream = (id: string) => new Response(new ReadableStream<Uint8Array>({ start(c) { feed = c; } }), { headers: { "x-run-id": id } });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url.includes("/sessions/")) return sessions(url);
    if (url.includes("/runs?recent")) return Response.json({ ok: true, runs: [{ id: "r1", sessionId: "s1", status: "running", message: "wait" }] });
    if (url.includes("/steer")) return Response.json({ ok: !sent.includes("hold") }, { status: sent.includes("hold") ? 409 : 200 });
    if (url.includes("/stop")) return Response.json({ ok: true });
    if (url.includes("/chat")) sent.push(JSON.parse(String(init?.body)).message);
    return stream("r1");
  }) as typeof fetch;
  return { send, end: () => { send({ type: "done" }); feed.close(); }, sent, ready: () => !!feed };
}

test("a followed turn shows its cards and its error, and what waited in it is over with it", async () => {
  const space = fedSession(() => Response.json({ ok: true, messages: [{ role: "user", text: "wait" }] }));
  const c = new Conversation("/_space/assistant?machine=", () => "", (k) => k);
  await c.restore("s1");
  await until(() => c.state.busy && space.ready());
  await c.send({ message: "more" });
  expect(c.state.msgs[1]).toMatchObject({ pending: ["more"] });
  space.send({ type: "cards", cards: [{ kind: "x" }] }, { type: "error", error: "out of credit" });
  space.end();
  await until(() => !c.state.busy);
  expect(c.state.msgs[1]).toMatchObject({ cards: [{ index: 0 }], failed: true, note: "⚠️ out of credit", pending: [], live: false });
});

test("a conversation that cannot be loaded leaves the open one and its running turn as they are", async () => {
  const space = fedSession(() => Response.json({ error: "bad gateway" }, { status: 502 }));
  const c = new Conversation("/_space/assistant?machine=", () => "", (k) => k);
  const turn = c.send({ message: "wait" });
  await until(() => space.ready());
  await expect(c.restore("s2")).rejects.toThrow("bad gateway");
  space.send({ type: "assistant", message: { content: [{ type: "text", text: "still here" }] } });
  space.end();
  await turn;
  expect(c.state).toMatchObject({ busy: false, msgs: [{ role: "user" }, { live: false, steps: [{ text: "still here" }] }] });
});

test("a stop that drops an earlier queued message still ends the running answer", async () => {
  const space = fedSession(() => Response.json({}));
  const c = new Conversation("/_space/assistant?machine=", () => "", (k) => k);
  const turn = c.send({ message: "hold" });
  await until(() => space.ready());
  await c.send({ message: "next" });
  await c.send({ message: "last" });
  space.end();
  // The second turn runs now, its answer below the third message, which waits.
  await until(() => space.sent.length === 2);
  await Bun.sleep(5);
  await c.stop();
  space.end();
  await turn;
  expect(c.state.busy).toBe(false);
  expect(c.state.msgs.filter((m) => m.role === "ai" && m.live)).toEqual([]);
});
