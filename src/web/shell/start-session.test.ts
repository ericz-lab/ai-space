import { afterEach, beforeEach, expect, test } from "bun:test";
import { AnswerLost, sendOnce } from "../send-once.ts";
import { NOT_BEGUN, StartSession } from "./start-session.ts";
import { deliver, knownOf } from "./talk-state.ts";

// One press makes one session, whatever became of the answers (docs/unified-shell.md#a-message-on-a-bad-line).

type Call = { method: string; path: string; body: Record<string, unknown> };
let calls: Call[] = [];
let answers: (() => Response)[] = [];
const real = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", path: String(input), body: typeof init?.body === "string" ? JSON.parse(init.body) : {} });
    return (answers.shift() ?? made)();
  }, { preconnect: real.preconnect });
});
afterEach(() => void (globalThis.fetch = real));
const made = () => Response.json({ ok: true, session: { id: 7 } }, { status: 201 });
const cut = () => { throw new TypeError("Load failed"); };
const chosen = { model: null, permission: "ask" as const, effort: null };
const turn = { message: "hi", images: [] };

test("a lost answer is asked for with the same request, which is not taken for the message", async () => {
  answers = [cut, cut, cut, made];
  const session = new StartSession();
  const posts: unknown[] = [];
  expect(await deliver("s1", turn, async (ask) => {
    const id = await session.take(3, null, chosen, ask);
    posts.push(knownOf("s1").going[0]!.post);
    return id;
  }, { waitsMs: [1] })).toBe(7);
  expect(calls).toHaveLength(4);
  expect(new Set(calls.map((c) => JSON.stringify(c.body))).size).toBe(1);
  expect(calls[0]).toMatchObject({ path: "/api/develop/sessions", body: { project: 3, mode: "checkout", requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) } });
  // A page that ends now has a message that never left, and no request that could send something else.
  expect(posts).toEqual([undefined]);
});

test("taken back before it was made: the next try asks for the same one, with what is chosen by then", async () => {
  answers = [cut];
  const session = new StartSession();
  await expect(session.take(3, null, chosen, (post) => sendOnce(post, { forMs: 0 }))).rejects.toThrow(NOT_BEGUN);
  answers = [made, () => Response.json({ ok: true })];
  expect(await session.take(3, null, { ...chosen, model: "claude/opus" }, sendOnce)).toBe(7);
  expect(calls.map((c) => [c.method, c.path])).toEqual([["POST", "/api/develop/sessions"], ["POST", "/api/develop/sessions"], ["PATCH", "/api/develop/sessions/7"]]);
  expect(calls[1]!.body).toEqual(calls[0]!.body);
  // Made: a message that was refused leaves it for the next one, and another project has its own.
  expect(await session.take(3, null, { ...chosen, model: "claude/opus" }, sendOnce)).toBe(7);
  expect(calls).toHaveLength(3);
  await session.take(4, null, chosen, sendOnce);
  expect(calls[3]!.body.requestId).not.toBe(calls[0]!.body.requestId);
});

test("refused, or with a machine that can never say, the next try is a request of its own", async () => {
  const session = new StartSession();
  answers = [() => Response.json({ ok: false, error: "the project's directory is gone" }, { status: 409 })];
  await expect(session.take(3, "box", chosen, sendOnce)).rejects.toThrow("directory is gone");
  answers = [() => Response.json({ ok: false, code: "unsure" }, { status: 502 })];
  const lost = session.take(3, "box", chosen, sendOnce);
  await expect(lost).rejects.toThrow(NOT_BEGUN);
  await expect(lost).rejects.not.toBeInstanceOf(AnswerLost);
  expect(await session.take(3, "box", chosen, sendOnce)).toBe(7);
  expect(calls.map((c) => c.path)).toEqual(Array(3).fill("/api/peers/box/develop/sessions"));
  expect(new Set(calls.map((c) => c.body.requestId)).size).toBe(3);
});
