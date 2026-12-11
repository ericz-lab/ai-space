import { describe, expect, test } from "bun:test";
import type { RouteRequest } from "../http.ts";
import { agentParts, startTurn, turnAnswer, turnOptions } from "./turn.ts";

/** A chat route stand-in: records what it was called with and answers `answer`. */
function fakeChat(answer: () => Response) {
  const calls: { url: string; method: string; type: string | null; params: Record<string, string>; body: unknown; options: ReturnType<typeof turnOptions>; req: RouteRequest }[] = [];
  const chat = async (req: RouteRequest) => {
    calls.push({ url: req.url, method: req.method, type: req.headers.get("content-type"), params: req.params, body: await req.json(), options: turnOptions(req), req });
    return answer();
  };
  return { chat, calls };
}

/** A started run's answer: an event stream the caller lets go. */
function streamAnswer(runId: string) {
  let cancelled = false;
  const body = new ReadableStream({ pull: () => new Promise(() => {}), cancel: () => void (cancelled = true) });
  return { res: new Response(body, { headers: { "content-type": "text/event-stream", "x-run-id": runId } }), cancelled: () => cancelled };
}

describe("agentParts", () => {
  test("splits at the first slash", () => {
    expect(agentParts("space/director")).toEqual({ app: "space", name: "director" });
    expect(agentParts("my-app/helper")).toEqual({ app: "my-app", name: "helper" });
    expect(agentParts("peer/my-app/helper")).toEqual({ app: "peer", name: "my-app/helper" });
    expect(agentParts("lonely")).toEqual({ app: "lonely", name: "" });
  });
});

describe("startTurn", () => {
  test("a started turn: its run id, the request the route reads, the stream let go", async () => {
    const answer = streamAnswer("run-1");
    const { chat, calls } = fakeChat(() => answer.res);
    const turn = await startTurn(chat, "my-app/helper", { message: "hi", sessionId: "s-1", interactive: true });
    expect(turn).toEqual({ started: true, runId: "run-1" });
    expect(answer.cancelled()).toBe(true);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(new URL(call.url).pathname).toBe("/api/agents/my-app/helper/chat");
    expect(call.method).toBe("POST");
    expect(call.type).toBe("application/json");
    expect(call.params).toEqual({ app: "my-app", agent: "helper" });
    expect(call.body).toEqual({ message: "hi", sessionId: "s-1", interactive: true });
    expect(call.options).toEqual({});
  });

  test("busy: 409 with the route's reason", async () => {
    const { chat } = fakeChat(() => Response.json({ ok: false, error: "a turn is running" }, { status: 409 }));
    expect(await startTurn(chat, "space/director", { message: "m" })).toEqual({ started: false, status: 409, busy: true, reason: "a turn is running", text: '{"ok":false,"error":"a turn is running"}' });
  });

  test("a refusal's reason: a JSON error, else the text as it came", async () => {
    const cases: [Response, string, string][] = [
      [Response.json({ ok: false, error: "runtime x is not configured" }, { status: 501 }), "runtime x is not configured", '{"ok":false,"error":"runtime x is not configured"}'],
      [new Response("upstream broke", { status: 502 }), "upstream broke", "upstream broke"],
      [new Response(null, { status: 500 }), "", ""],
      [Response.json({ ok: false }, { status: 400 }), '{"ok":false}', '{"ok":false}'],
      [Response.json({ error: 5 }, { status: 400 }), '{"error":5}', '{"error":5}'],
      [Response.json(["error"], { status: 400 }), '["error"]', '["error"]'],
      [Response.json({ error: "" }, { status: 400 }), "", '{"error":""}'],
    ];
    for (const [res, reason, text] of cases) {
      const { chat } = fakeChat(() => res);
      expect(await startTurn(chat, "space/director", { message: "m" })).toEqual({ started: false, status: res.status, busy: false, reason, text });
    }
  });

  test("an answer without a run id is not a start", async () => {
    const { chat } = fakeChat(() => new Response("{}", { status: 200 }));
    expect(await startTurn(chat, "space/director", { message: "m" })).toEqual({ started: false, status: 200, busy: false, reason: "{}", text: "{}" });
  });

  test("a throw of the route is the caller's", async () => {
    const chat = async () => {
      throw new Error("gone");
    };
    await expect(startTurn(chat, "space/director", { message: "m" })).rejects.toThrow("gone");
  });

  test("the in-process options reach the route, on the request properties it reads", async () => {
    const { chat, calls } = fakeChat(() => streamAnswer("r").res);
    await startTurn(chat, "space/engineer", { message: "m" }, { delegation: 7 });
    await startTurn(chat, "space/engineer", { message: "m" }, { noRunToken: true });
    await startTurn(chat, "space/director", { message: "m" }, { trigger: "delegation" });
    await startTurn(chat, "space/director", { message: "m" }, { delegation: 3, noRunToken: false });
    expect(calls.map((c) => c.options)).toEqual([{ delegation: 7 }, { noRunToken: true }, { trigger: "delegation" }, { delegation: 3 }]);
    // Where the tests of the callers look for them.
    expect(Reflect.get(calls[0]!.req, "spaceDelegation")).toBe(7);
    expect(Reflect.get(calls[1]!.req, "spaceNoRunToken")).toBe(true);
    expect(Reflect.get(calls[2]!.req, "spaceTrigger")).toBe("delegation");
    expect(Reflect.has(calls[3]!.req, "spaceNoRunToken")).toBe(false);
  });
});

describe("turnOptions", () => {
  test("a request from outside carries none; a property of another type reads as none", () => {
    expect(turnOptions(new Request("http://x/"))).toEqual({});
    const odd = Object.assign(new Request("http://x/"), { spaceDelegation: "7", spaceNoRunToken: "yes", spaceTrigger: "cron" });
    expect(turnOptions(odd)).toEqual({});
  });
});

describe("turnAnswer", () => {
  test("reads a peer's answer the same way", async () => {
    const answer = streamAnswer("peer-run");
    expect(await turnAnswer(answer.res)).toEqual({ started: true, runId: "peer-run" });
    expect(answer.cancelled()).toBe(true);
    expect(await turnAnswer(Response.json({ ok: false, error: "no" }, { status: 403 }))).toEqual({ started: false, status: 403, busy: false, reason: "no", text: '{"ok":false,"error":"no"}' });
  });
});
