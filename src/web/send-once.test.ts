import { afterEach, expect, test } from "bun:test";
import { startChat } from "./develop/develop-api.ts";
import { postAnswer, steerRun } from "./run-follow.ts";
import { AnswerLost, SameAgain, postOf, sendOnce, taken } from "./send-once.ts";

// A person's message is asked about until the Space answers, always as the same request (docs/panel.md#a-message-is-taken-once).

const real = globalThis.fetch;
afterEach(() => void (globalThis.fetch = real));
type Answer = Response | Error | "never";
/** Answers in this order; what each request was. */
function space(...answers: Answer[]) {
  const asked: { url: string; body: string }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    asked.push({ url, body: String(init.body) });
    const a = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (a instanceof Error) throw a;
    if (a === "never") return new Promise((_, no) => init.signal!.addEventListener("abort", () => no(init.signal!.reason)));
    return a.clone();
  }) as unknown as typeof fetch;
  return asked;
}
const cut = () => new TypeError("Load failed");
const run = (status = 200) => new Response("", { status, headers: { "x-run-id": "r1" } });
const post = postOf("/api/chat", { message: "hi" });
const quick = { waitsMs: [1] };

test("a lost answer is asked for again with the same request, until the Space speaks", async () => {
  const asked = space(cut(), new Response("bad gateway", { status: 502 }), new Response("", { status: 530 }), run());
  const lost: number[] = [];
  expect((await sendOnce(post, { ...quick, onLost: (n) => lost.push(n) })).headers.get("x-run-id")).toBe("r1");
  expect(new Set(asked.map((a) => a.body)).size).toBe(1);
  expect(JSON.parse(asked[0]!.body)).toEqual({ requestId: post.id, message: "hi" });
  expect(lost).toEqual([1, 2, 3]);
});

test("what the Space refuses is refused at once", async () => {
  const asked = space(Response.json({ ok: false, error: "busy" }, { status: 409 }));
  expect((await sendOnce(post, quick)).status).toBe(409);
  expect(asked).toHaveLength(1);
});

test("without an answer in time nobody knows, and the caller is told so", async () => {
  space(cut());
  const e = await sendOnce(post, { ...quick, forMs: 20 }).catch((x: unknown) => x);
  expect(e).toBeInstanceOf(AnswerLost);
});

test("a hub that cannot learn it from an older peer is not asked again", async () => {
  const asked = space(Response.json({ ok: false, error: "no answer", code: "unsure" }, { status: 502 }));
  expect(await sendOnce(post, quick).catch((x: unknown) => x)).toBeInstanceOf(AnswerLost);
  expect(asked).toHaveLength(1);
});

test("the person takes it back: while it is asked and while it waits", async () => {
  for (const answer of ["never", cut()] as Answer[]) {
    space(answer);
    const ctrl = new AbortController();
    const done = sendOnce(post, { signal: ctrl.signal, forMs: Infinity }).catch((x: unknown) => x);
    await Bun.sleep(5);
    ctrl.abort(new AnswerLost());
    expect(await done).toBeInstanceOf(AnswerLost);
  }
});

test("an id another body has was taken all the same: the answer names its run", async () => {
  expect([taken(run()), taken(run(409)), taken(run(500)), taken(new Response("", { status: 409 }))]).toEqual([true, true, false, false]);
  space(run(409));
  const s = { model: null, permission: "ask" as const, effort: null };
  expect(await startChat("/api/x", {}, s, { message: "hi", images: [] })).toEqual({ runId: "r1", conversation: null });
  expect(await steerRun("/api/x", "r1", "hi")).toBeNull();
});

test("words for a running turn whose answer was lost are asked about, not given up as refused", async () => {
  const asked = space(cut(), Response.json({ ok: true }));
  expect(await steerRun("/api/x", "r1", "also this")).toBeNull();
  expect(asked).toHaveLength(2);
  expect(asked[0]!.body).toBe(asked[1]!.body);
});

test("an answer to a question is given again when its receipt was lost", async () => {
  const asked = space(cut(), Response.json({ ok: true }));
  expect(await postAnswer("/api/x", "r1", "q1", "allow")).toBeNull();
  expect(asked).toHaveLength(2);
});

test("an order sent again after a lost answer is the same order, until something in it changes", async () => {
  const box = new SameAgain();
  const bodies: Record<string, unknown>[] = [];
  const press = (fields: Record<string, unknown>, answer: Response | null) =>
    box.send("/api/orders", fields, async (post) => {
      expect(JSON.parse(post.body).id).toBe(post.id);
      bodies.push(JSON.parse(post.body));
      if (!answer) throw new AnswerLost();
      return answer;
    });
  const ids = () => bodies.map((b) => b.id);
  await expect(press({ text: "deploy" }, null)).rejects.toBeInstanceOf(AnswerLost);
  await press({ text: "deploy" }, Response.json({ ok: true }));
  expect(bodies[1]).toEqual(bodies[0]!);
  // Answered: the same words are now another order.
  await expect(press({ text: "deploy" }, null)).rejects.toBeInstanceOf(AnswerLost);
  expect(ids()[2]).not.toBe(ids()[0]);
  await press({ text: "deploy it" }, Response.json({ ok: false, error: "no" }, { status: 400 }));
  expect(ids()[3]).not.toBe(ids()[2]);
});
