import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { agentPath, followRun, historyBeforeRun, postAnswer, SseParser, stopRunAt } from "./run-follow.ts";

test("the parser joins split chunks, skips comments and drops events already seen", () => {
  const p = new SseParser();
  expect(p.push(": keepalive\n\nid: 1\ndata: {\"type\":\"a\"}\n\nid: 2\nda")).toEqual([{ type: "a" }]);
  expect(p.push("ta: {\"type\":\"b\"}\n\n")).toEqual([{ type: "b" }]);
  expect(p.lastSeq).toBe(2);
  // A reconnect replays from an older seq: what was seen is skipped, a broken line is ignored.
  p.reset();
  expect(p.push("id: 2\ndata: {\"type\":\"b\"}\n\nid: 3\ndata: {nope\n\nid: 4\ndata: {\"type\":\"done\"}\n\n")).toEqual([{ type: "done" }]);
  expect(p.lastSeq).toBe(4);
  // Lines without an id (the closing error and done) always pass.
  expect(p.push("data: {\"type\":\"done\"}\n\n")).toEqual([{ type: "done" }]);
});

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const sse = (text: string) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });

test("following a run reattaches after the last seq when the stream drops, until done", async () => {
  const urls: string[] = [];
  const answers = [sse("id: 1\ndata: {\"type\":\"a\"}\n\n"), sse("id: 1\ndata: {\"type\":\"a\"}\n\nid: 2\ndata: {\"type\":\"b\"}\n\ndata: {\"type\":\"done\"}\n\n")];
  globalThis.fetch = (async (url: string) => { urls.push(url); return answers.shift()!; }) as unknown as typeof fetch;
  const seen: unknown[] = [];
  await followRun("/api/agents/space/director", "r 1", (ev) => seen.push(ev));
  expect(urls).toEqual(["/api/agents/space/director/runs/r%201/events?after=0", "/api/agents/space/director/runs/r%201/events?after=1"]);
  expect(seen).toEqual([{ type: "a" }, { type: "b" }, { type: "done" }]);
});

test("an unknown run rejects with the Space's reason; an answer reports a refusal", async () => {
  globalThis.fetch = (async () => Response.json({ ok: false, error: "unknown run" }, { status: 404 })) as unknown as typeof fetch;
  await expect(followRun("/api/x", "r", () => {})).rejects.toThrow("unknown run");
  globalThis.fetch = (async () => Response.json({ ok: false, error: "this request is no longer waiting for an answer" }, { status: 409 })) as unknown as typeof fetch;
  expect(await postAnswer("/api/x", "r", "q1", "allow")).toBe("this request is no longer waiting for an answer");
  let body = "";
  globalThis.fetch = (async (_u: string, init: RequestInit) => { body = String(init.body); return Response.json({ ok: true }); }) as unknown as typeof fetch;
  expect(await postAnswer("/api/x", "r", "q1", "allow", { a: ["Yes"] })).toBeNull();
  expect(JSON.parse(body)).toEqual({ decision: "allow", answers: { a: ["Yes"] } });
});

test("an answer and a stop read their response to the end, so the request finishes", async () => {
  const sent: Response[] = [];
  globalThis.fetch = (async () => {
    const r = Response.json({ ok: true });
    sent.push(r);
    return r;
  }) as unknown as typeof fetch;
  expect(await postAnswer("/api/x", "r", "q1", "allow", undefined, "session")).toBeNull();
  await stopRunAt("/api/x", "r");
  expect(sent).toHaveLength(2);
  expect(sent.every((r) => r.bodyUsed)).toBe(true);
});

test("an agent's route base, here or on a peer", () => {
  expect(agentPath("space/engineer")).toBe("/api/agents/space/engineer");
  expect(agentPath("ai-design/designer", "hub")).toBe("/api/peers/hub/agents/ai-design/designer");
});

test("the transcript before a running turn is cut at the run's own message, wherever it stands", () => {
  const u = (text: string) => ({ role: "user", text });
  const ai = (text: string) => ({ role: "ai", text });
  const before = [u("〔Order #9〕 look"), ai("done #9"), u("〔Order #10〕 check"), ai("done #10")];
  // Not written yet: the whole history comes before the turn.
  expect(historyBeforeRun(before, "〔Order #11〕 fix")).toEqual(before);
  // Written with a first reply and a message steered in after it: cut at the run's message, not the last one.
  expect(historyBeforeRun([...before, u("〔Order #11〕 fix"), ai("on it"), u("〔Order #12〕 also")], "〔Order #11〕 fix")).toEqual(before);
  // The runtime was given a note before the message (chat cards' changes): still the run's message.
  expect(historyBeforeRun([...before, u("You changed: x\n\n〔Order #11〕 fix"), ai("on it")], " 〔Order #11〕 fix ")).toEqual(before);
  // A turn the agent started by itself has no message: nothing is cut.
  expect(historyBeforeRun(before, "")).toEqual(before);
  expect(historyBeforeRun(before, null)).toEqual(before);
});

// ------------------------------------------------------------------ a chat turn's stream (Chat.tsx)

/**
 * What the chat window needs of a followed turn: an optional first request (the `POST /chat` that
 * starts it; the run's id from its `x-run-id`), every event, each good response with the run's id
 * (to mark the run as its own and send a stop asked before the id was known), a status line before
 * each retry, and its own words when the stream is lost. Resolves with the run's id.
 */
type ChatFollow = (o: { base: string; runId: string | null; start?: (signal: AbortSignal) => Promise<Response>; onEvent: (ev: Record<string, unknown>) => void; onResponse: (runId: string | null) => void; onRetry: () => void; lost: string; signal: AbortSignal }) => Promise<string | null>;

/** Chat.tsx's own loop before followRun took it over, line for line; `handle` is `onEvent`. */
const chatLoopBefore: ChatFollow = async ({ base: chatBase, runId, start, onEvent, onResponse, onRetry, lost, signal }) => {
  const RECONNECT_TRIES = 5;
  const active = { runId };
  const parser = new SseParser();
  let finished = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handle = (ev: any) => {
    onEvent(ev);
    if (ev.type === "done") finished = true;
  };
  const open = async (): Promise<Response> => {
    if (!active.runId && start) return start(signal);
    return fetch(`${chatBase}/runs/${encodeURIComponent(active.runId!)}/events?after=${parser.lastSeq}`, { signal });
  };
  let retries = 0;
  while (!finished) {
    let r: Response;
    try {
      r = await open();
    } catch (e) {
      if ((e as Error).name === "AbortError" || !active.runId || retries >= RECONNECT_TRIES) throw e;
      retries++;
      onRetry();
      await new Promise((res) => setTimeout(res, 1000 * retries));
      continue;
    }
    if (!r.ok || !r.body) {
      const j = (await r.json().catch(() => ({}))) as { error?: string };
      throw new Error(j.error || `HTTP ${r.status}`);
    }
    active.runId ||= r.headers.get("x-run-id");
    onResponse(active.runId);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    parser.reset();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        retries = 0;
        for (const ev of parser.push(dec.decode(value, { stream: true }))) handle(ev);
      }
    } catch (e) {
      if ((e as Error).name === "AbortError" || !active.runId || retries >= RECONNECT_TRIES) throw e;
    }
    if (!finished) {
      if (!active.runId || retries >= RECONNECT_TRIES) throw new Error(lost);
      retries++;
      onRetry();
      await new Promise((res) => setTimeout(res, 500 * retries));
    }
  }
  return active.runId;
};

const abortError = () => Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
/** A stream that sends `text`, then stays open until the request is aborted. */
const hanging = (text: string, signal: AbortSignal, headers: Record<string, string> = {}) =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(text));
        signal.addEventListener("abort", () => c.error(abortError()));
      },
    }),
    { headers },
  );

function chatCases(name: string, follow: ChatFollow) {
  describe(`a chat turn's stream, ${name}`, () => {
    const realTimeout = globalThis.setTimeout;
    let waits: number[] = [];
    beforeEach(() => {
      waits = [];
      // The backoff is recorded, not waited for.
      globalThis.setTimeout = ((fn: () => void, ms: number) => { waits.push(ms); return realTimeout(fn, 0); }) as unknown as typeof setTimeout;
    });
    afterEach(() => { globalThis.setTimeout = realTimeout; });

    const run = (o: { runId?: string | null; start?: (signal: AbortSignal) => Promise<Response>; ctrl?: AbortController }) => {
      const seen: unknown[] = [];
      const responses: (string | null)[] = [];
      let retries = 0;
      const ctrl = o.ctrl ?? new AbortController();
      const done = follow({ base: "/api/agents/space/assistant", runId: o.runId ?? null, start: o.start, onEvent: (ev) => seen.push(ev), onResponse: (id) => responses.push(id), onRetry: () => retries++, lost: "stream lost", signal: ctrl.signal });
      return { done, seen, responses, retries: () => retries };
    };
    const urls: string[] = [];
    const answer = (list: (Response | Error)[]) => {
      urls.length = 0;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        urls.push(url);
        if (init?.signal?.aborted) throw abortError();
        const next = list.shift();
        if (!next) throw new Error("no more answers");
        if (next instanceof Error) throw next;
        return next;
      }) as unknown as typeof fetch;
    };
    const post = (r: Response) => async () => r;

    test("a new turn: the first request's run id is kept, its events read until done", async () => {
      answer([]);
      const t = run({ start: post(new Response(sse("id: 1\ndata: {\"type\":\"a\"}\n\nid: 2\ndata: {\"type\":\"done\"}\n\n").body, { headers: { "x-run-id": "r1" } })) });
      expect(await t.done).toBe("r1");
      expect(t.seen).toEqual([{ type: "a" }, { type: "done" }]);
      expect(t.responses).toEqual(["r1"]);
      expect(urls).toEqual([]);
      expect(t.retries()).toBe(0);
    });

    test("dropped mid-stream: reattached after the last seq, replayed events skipped, each good answer reported", async () => {
      answer([sse("id: 1\ndata: {\"type\":\"a\"}\n\nid: 2\ndata: {\"type\":\"b\"}\n\nid: 3\ndata: {\"type\":\"c\"}\n\ndata: {\"type\":\"done\"}\n\n")]);
      const t = run({ start: post(new Response(sse("id: 1\ndata: {\"type\":\"a\"}\n\nid: 2\ndata: {\"type\":\"b\"}\n\n").body, { headers: { "x-run-id": "r 1" } })) });
      expect(await t.done).toBe("r 1");
      expect(urls).toEqual(["/api/agents/space/assistant/runs/r%201/events?after=2"]);
      expect(t.seen).toEqual([{ type: "a" }, { type: "b" }, { type: "c" }, { type: "done" }]);
      expect(t.responses).toEqual(["r 1", "r 1"]);
      expect(t.retries()).toBe(1);
      expect(waits).toEqual([500]);
    });

    test("an attached run reads its events from the start; failures back off 1 s, 2 s, … and recover", async () => {
      answer([new TypeError("network"), new TypeError("network"), sse("id: 1\ndata: {\"type\":\"a\"}\n\n"), new TypeError("network"), sse("data: {\"type\":\"done\"}\n\n")]);
      const t = run({ runId: "r1" });
      expect(await t.done).toBe("r1");
      expect(urls).toEqual(["/api/agents/space/assistant/runs/r1/events?after=0", "/api/agents/space/assistant/runs/r1/events?after=0", "/api/agents/space/assistant/runs/r1/events?after=0", "/api/agents/space/assistant/runs/r1/events?after=1", "/api/agents/space/assistant/runs/r1/events?after=1"]);
      // Two failed opens, then a stream with data (the count starts again) that ends early, then one more failed open.
      expect(waits).toEqual([1000, 2000, 500, 2000]);
      expect(t.retries()).toBe(4);
      expect(t.seen).toEqual([{ type: "a" }, { type: "done" }]);
    });

    test("five failed opens in a row are retried, the sixth rejects with its own error", async () => {
      answer(Array.from({ length: 6 }, (_, i) => new TypeError(`network ${i + 1}`)));
      const t = run({ runId: "r1" });
      await expect(t.done).rejects.toThrow("network 6");
      expect(waits).toEqual([1000, 2000, 3000, 4000, 5000]);
      expect(t.retries()).toBe(5);
    });

    test("a stream that keeps ending with nothing new is lost after five reattaches", async () => {
      answer(Array.from({ length: 6 }, () => new Response(new ReadableStream({ start: (c) => c.close() }))));
      const t = run({ runId: "r1" });
      await expect(t.done).rejects.toThrow("stream lost");
      expect(urls).toHaveLength(6);
      expect(waits).toEqual([500, 1000, 1500, 2000, 2500]);
    });

    test("a refused first request (409 busy) rejects with the Space's reason, without a retry", async () => {
      answer([]);
      const t = run({ start: post(Response.json({ ok: false, error: "the agent is busy" }, { status: 409 })) });
      await expect(t.done).rejects.toThrow("the agent is busy");
      expect(t.responses).toEqual([]);
      expect(t.retries()).toBe(0);
      expect(urls).toEqual([]);
    });

    test("a refused reattach without a reason rejects with its status", async () => {
      answer([new Response("oops", { status: 502 })]);
      await expect(run({ runId: "r1" }).done).rejects.toThrow("HTTP 502");
    });

    test("before the run has an id nothing is retried: a failed first request or a dropped first stream rejects", async () => {
      answer([]);
      await expect(run({ start: async () => { throw new TypeError("offline"); } }).done).rejects.toThrow("offline");
      const t = run({ start: post(sse("data: {\"type\":\"a\"}\n\n")) });
      await expect(t.done).rejects.toThrow("stream lost");
      expect(t.responses).toEqual([null]);
      expect(t.seen).toEqual([{ type: "a" }]);
      expect(urls).toEqual([]);
      expect(waits).toEqual([]);
    });

    test("an abort while reading rejects with an AbortError and is not retried", async () => {
      const ctrl = new AbortController();
      answer([]);
      const t = run({ ctrl, start: async (signal) => hanging("id: 1\ndata: {\"type\":\"a\"}\n\n", signal, { "x-run-id": "r1" }) });
      await new Promise((res) => realTimeout(res, 10));
      ctrl.abort();
      const e = await t.done.catch((x: Error) => x);
      expect((e as Error).name).toBe("AbortError");
      expect(t.seen).toEqual([{ type: "a" }]);
      expect(t.retries()).toBe(0);
      expect(urls).toEqual([]);
    });

    test("an abort while waiting to reattach rejects with an AbortError at the next open", async () => {
      const ctrl = new AbortController();
      answer([new TypeError("network")]);
      const t = run({ ctrl, runId: "r1" });
      ctrl.abort();
      const e = await t.done.catch((x: Error) => x);
      expect((e as Error).name).toBe("AbortError");
      expect(urls).toHaveLength(2);
    });
  });
}

chatCases("Chat's loop before followRun", chatLoopBefore);
