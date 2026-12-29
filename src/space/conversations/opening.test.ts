import { expect, test } from "bun:test";
import type { RouteRequest } from "../http.ts";
import { type TranscriptReads, openingResponse } from "./opening.ts";
import type { ConversationView } from "./types.ts";

const view = (over: Partial<ConversationView>): ConversationView => ({ id: "one", machine: null, source: "chat", agent: "media/helper", sid: "s1", ref: null, app: "media", title: "", state: "idle", runId: "r1", unread: false, pinned: false, archived: false, parentId: null, createdAt: 1, lastActiveAt: 9, ...over });
const CODEX = { ok: true, events: null, marks: { t1: {} } };

/** Opens `id` over a list of `views`, its reads answered by `answers`; which reads were made, by which route. */
async function open(id: string, views: ConversationView[], answers: Partial<Record<keyof TranscriptReads, unknown>> = {}, part = "") {
  const made: unknown[] = [];
  const by = (kind: keyof TranscriptReads) => (req: RouteRequest) => {
    made.push([kind, req.url.slice("http://space.test".length), req.params, req.headers.get("cookie")]);
    return answers[kind] ? Response.json(answers[kind]) : Response.json({ ok: false }, { status: 404 });
  };
  const req = Object.assign(new Request(`http://space.test/api/conversations/${encodeURIComponent(id)}/transcript${part}`, { headers: { cookie: "session=1" } }), { params: { id } });
  const res = await openingResponse({ list: () => ({ ok: true, conversations: views, machines: [] }) }, { chat: by("chat"), peer: by("peer"), develop: by("develop") }, req, undefined);
  return { status: res.status, body: await res.json(), made };
}

const seen = { runId: "r1", state: "idle", lastActiveAt: 9 };

test("a chat's transcript comes under the address its page would ask for", async () => {
  const chat = { ok: true, messages: [{ role: "user", text: "hello" }] };
  const { body, made } = await open("one", [view({})], { chat });
  expect(body).toEqual({ ok: true, seen, reads: [{ path: "/api/agents/media/helper/sessions/s1", answer: chat }] });
  expect(made).toEqual([["chat", "/api/agents/media/helper/sessions/s1", { app: "media", agent: "helper", sid: "s1" }, "session=1"]]);
});

test("a peer's conversation is read through the hub's own route, also a Develop session there", async () => {
  const peer = { ok: true, messages: [] };
  const { body } = await open("box/one", [view({ id: "box/one", machine: "box", source: "develop", ref: 4 })], { peer }, "?turns=20");
  expect(body).toEqual({ ok: true, seen, reads: [{ path: "/api/peers/box/agents/media/helper/sessions/s1?turns=20", answer: peer }] });
});

test("a Develop session's own lines are enough; one without them is read from its agent too", async () => {
  const lines = { ok: true, events: [{ type: "user" }] };
  expect((await open("one", [view({ source: "develop", ref: 4 })], { develop: lines })).body).toEqual({ ok: true, seen, reads: [{ path: "/api/develop/sessions/4/transcript", answer: lines }] });
  const codex = await open("one", [view({ source: "develop", ref: 4 })], { develop: CODEX, chat: { ok: true, messages: [] } });
  expect(codex.body.reads.map((r: { path: string }) => r.path)).toEqual(["/api/develop/sessions/4/transcript", "/api/agents/media/helper/sessions/s1"]);
});

test("what cannot be read is left to the page; an unknown conversation is a 404", async () => {
  expect((await open("one", [view({})])).body).toEqual({ ok: true, seen, reads: [] });
  expect((await open("one", [view({ sid: null })])).made).toEqual([]);
  expect((await open("two", [view({})])).status).toBe(404);
});
