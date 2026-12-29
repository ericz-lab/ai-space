import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "../client.ts";
import { AnswerLost, type Follower, type Line, MAY_HAVE, TIMING, follow, once, post, said } from "./wire.ts";
import { ApiError, Unreachable } from "../types.ts";

/** Requests over a line that drops, against a server that plays the faults. */

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(async () => {
  await server?.stop(true);
  server = undefined;
});
function line(answer: (req: Request, n: number) => Response | Promise<Response>, timing: Partial<Line["timing"]> = {}, signal?: AbortSignal): Line {
  let n = 0;
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: (req) => answer(req, ++n) });
  return { client: new Client({ url: server.url.origin, token: "", appToken: "" }, fetch), timing: { ...TIMING, firstWaitMs: 2, maxWaitMs: 10, sendForMs: 100, ...timing }, ...(signal ? { signal } : {}) };
}
const sse = (text: string, end = true) =>
  new Response(new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode(text)), end && c.close()) }), { headers: { "content-type": "text/event-stream" } });
const event = (seq: number) => `id: ${seq}\ndata: {"n":${seq}}\n\n`;
const DONE = 'data: {"type":"done"}\n\n';

/** What was read, until the last event. */
function reader() {
  const got: (number | null)[] = [];
  const line: string[] = [];
  const on: Follower = { event: (ev, seq) => (ev.type === "done" ? true : (got.push(seq), false)), up: (gap) => line.push(gap === null ? "up" : "up again"), down: () => line.push("down") };
  return { got, line, on };
}

describe("a stream", () => {
  test("that ends early, breaks or falls silent is opened again from where it was", async () => {
    const r = reader();
    const asked: string[] = [];
    const l = line((req, n) => {
      asked.push(new URL(req.url).search);
      if (n === 1) return sse(`: hi\n\n${event(1)}${event(2)}`);
      if (n === 2) return new Response("bad gateway", { status: 502 });
      if (n === 3) return sse(event(3), false); // and then nothing
      return sse(`${event(4)}${DONE}`, false);
    }, { silentMs: 60 });
    await follow(l, () => `/events?after=${r.got.at(-1) ?? 0}`, r.on);
    expect(r.got).toEqual([1, 2, 3, 4]);
    expect(asked).toEqual(["?after=0", "?after=2", "?after=2", "?after=3"]);
    expect(r.line).toEqual(["up", "down", "down", "up again", "down", "up again"]);
  });

  test("comments keep it", async () => {
    const r = reader();
    const l = line(() => new Response(new ReadableStream({
      async start(c) {
        for (let i = 0; i < 8; i++) {
          c.enqueue(new TextEncoder().encode(": keepalive\n\n"));
          await Bun.sleep(25);
        }
        c.enqueue(new TextEncoder().encode(DONE));
      },
    }), { headers: { "content-type": "text/event-stream" } }), { silentMs: 100 });
    await follow(l, () => "/events", r.on);
    expect(r.line).toEqual(["up"]);
  });

  test("the Space refuses, or does not know, is not asked for again", async () => {
    const l = line((req, n) => (expect(n).toBeLessThan(3), new URL(req.url).pathname === "/page" ? new Response("<html>", { headers: { "content-type": "text/html" } }) : Response.json({ error: "unknown run" }, { status: 404 })));
    await expect(follow(l, () => "/events", reader().on)).rejects.toThrow(/^unknown run$/);
    await expect(follow(l, () => "/page", reader().on)).rejects.toThrow("not a stream");
  });

  test("is let go at once when the conversation is left, also between two tries", async () => {
    for (const answer of [() => sse(": hi\n\n", false), () => new Response("", { status: 503 })]) {
      const ctrl = new AbortController();
      const l = line(answer, { firstWaitMs: 60_000, maxWaitMs: 60_000 }, ctrl.signal);
      const r = reader();
      const over = follow(l, () => "/events", r.on);
      while (!r.line.length) await Bun.sleep(1);
      ctrl.abort(new Error("left"));
      await expect(over).rejects.toThrow("left");
      await server!.stop(true);
    }
  });
});

describe("a post", () => {
  test("is repeated to the letter until it is answered; a refusal is an answer", async () => {
    const bodies: string[] = [];
    const l = line(async (req, n) => (bodies.push(await req.text()), n < 3 ? new Response("", { status: 504 }) : Response.json({ error: "no" }, { status: 409 })));
    const res = await post(l, "/chat", once({ message: "hi" }));
    expect(res.status).toBe(409);
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!)).toMatchObject({ message: "hi", requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  });

  test("without any answer may have arrived; where nothing listens it did not", async () => {
    const l = line(() => new Response("", { status: 504 }));
    await expect(post(l, "/chat", "{}")).rejects.toThrow(MAY_HAVE);
    await server!.stop(true);
    // Another port, as a kept connection to the first may still take the request before it breaks.
    const nobody = line(() => new Response());
    await server!.stop(true);
    const e = await post(nobody, "/chat", "{}").catch((e: unknown) => e);
    expect(e).toBeInstanceOf(Unreachable);
  });

  test("a hub that cannot say is not asked again", async () => {
    let n = 0;
    const l = line(() => (n++, Response.json({ error: "?", code: "unsure" }, { status: 502 })));
    const e = await post(l, "/chat", "{}").catch((e: unknown) => e);
    expect(e).toBeInstanceOf(AnswerLost);
    expect([n, (e as AnswerLost).unsure]).toEqual([1, true]);
  });
});

test("an error is the Space's words, without the status", () => {
  expect(said(new ApiError(409, "409: open in a terminal")).message).toBe("open in a terminal");
  expect(said(new ApiError(500, "500")).message).toBe("the Space answered HTTP 500");
});
