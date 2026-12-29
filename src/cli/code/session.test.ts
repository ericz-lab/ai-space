import { expect, test } from "bun:test";
import { Client } from "../client.ts";
import { Conversation, type Run } from "./session.ts";
import { until } from "./testing-space.ts";
import { TIMING } from "./wire.ts";

/** What the stand-in runtime does not play; space.test.ts has the rest. */
test("a turn the agent began by itself is not shown twice where the transcript holds its beginning", async () => {
  const report = "<task-notification><task-id>j</task-id><status>completed</status><summary>Tests ended</summary></task-notification>";
  const events = [
    { type: "user", message: { content: report } },
    { type: "assistant", message: { content: [{ type: "text", text: "They pass." }] } },
  ];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) =>
      new URL(req.url).pathname.endsWith("/runs/r/events")
        ? new Response(`${events.map((e, i) => `id: ${i + 1}\ndata: ${JSON.stringify(e)}\n\n`).join("")}data: {"type":"done"}\n\n`, { headers: { "content-type": "text/event-stream" } })
        : Response.json({ error: "no" }, { status: 404 }),
  });
  const text = (id: string, t: string) => ({ id, kind: "text" as const, name: "", text: t, output: "", state: "completed" as const });
  const run: Run = { id: "r", sessionId: "s", sid: "s", message: "", runtime: "claude", model: null, status: "running", error: null, startedAt: 1 };
  const s = new Conversation({ client: new Client({ url: server.url.origin, token: "", appToken: "" }, fetch), timing: TIMING }, {
    place: { machine: null, path: "/w", project: "w" }, settings: { model: null, permission: "ask", effort: null }, offer: null, offers: () => Promise.reject(new Error("none")), project: null, session: 1, sid: "s", title: "t", run,
    turns: [{ id: "h", person: "run the tests", end: "done", steps: [text("a", "Started."), { ...text("b", "Tests ended"), kind: "notice" }, text("c", "They")] }],
  });
  const { turns } = await until(s, (v) => !v.running);
  expect(turns.map((t) => [t.person, t.steps.map((x) => x.text)])).toEqual([["run the tests", ["Started."]], [null, ["Tests ended", "They pass."]]]);
  s.close();
  await server.stop(true);
});

test("messages the runtime gives the agent as one text are each read; one that only shares words is not", async () => {
  let out: ReadableStreamDefaultController<Uint8Array> | undefined;
  let seq = 0;
  const say = (ev: object) => out!.enqueue(new TextEncoder().encode(`id: ${++seq}\ndata: ${JSON.stringify(ev)}\n\n`));
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const { pathname } = new URL(req.url);
      if (pathname.endsWith("/steer")) return Response.json({ ok: true });
      if (!pathname.endsWith("/runs/r/events")) return Response.json({ error: "no" }, { status: 404 });
      return new Response(new ReadableStream<Uint8Array>({ start: (c) => void (out = c) }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const run: Run = { id: "r", sessionId: "s", sid: "s", message: "go", runtime: "claude", model: null, status: "running", error: null, startedAt: 1 };
  const s = new Conversation({ client: new Client({ url: server.url.origin, token: "", appToken: "" }, fetch), timing: TIMING }, {
    place: { machine: null, path: "/w", project: "w" }, settings: { model: null, permission: "ask", effort: null }, offer: null, offers: () => Promise.reject(new Error("none")), project: null, session: 1, sid: "s", title: "t", run, turns: [],
  });
  for (const m of ["yes", "yes please", "a\nb", "b", "yes"]) await s.send(m);
  say({ type: "steer", text: "yes please" });
  await until(s, (v) => v.unread.length === 4);
  expect(s.view().unread).toEqual(["yes", "a\nb", "b", "yes"]);
  say({ type: "steer", text: "from the phone: yes" });
  say({ type: "steer", text: "yes\r\na\r\nb\n\nfrom the phone\nb " });
  await until(s, (v) => v.unread.length < 4);
  expect(s.view().unread).toEqual(["yes"]);
  s.close();
  await server.stop(true);
});
