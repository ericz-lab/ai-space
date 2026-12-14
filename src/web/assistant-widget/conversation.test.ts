import { afterEach, expect, test } from "bun:test";
import { Conversation, fromTranscript } from "./conversation.ts";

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
  expect(bodies[0]!.body).toEqual({ message: "hello", context: { summary: "S" }, model: "claude/basic", interactive: true });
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
  expect(bodies[1]!.body).toEqual({ message: "again", sessionId: "s1", model: "claude/basic", interactive: true });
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
  expect(steered).toEqual([{ message: "keep going" }]);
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
  for (let i = 0; i < 100 && (c.state.msgs.length < 2 || c.state.busy); i++) await Bun.sleep(5);
  expect(c.state.msgs[0]).toMatchObject({ role: "user", text: "wait", carried: ["context"] });
  expect(c.state.msgs).toHaveLength(2);
});
