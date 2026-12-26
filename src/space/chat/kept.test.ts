import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../testing.ts";
import { createKeptChatRoutes } from "./kept.ts";
import { ChatStore } from "./store.ts";

let dir: string;
let store: ChatStore;
let server: ReturnType<typeof Bun.serve>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "space-chat-kept-"));
  store = new ChatStore(join(dir, "space.db"));
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createKeptChatRoutes({ store, callerApp: async (req) => req.headers.get("x-app") }), fetch: () => new Response("nf", { status: 404 }) });
});
afterEach(async () => {
  server.stop(true);
  store.close();
  await removeTemp(dir);
});

const get = (path: string, headers = {}) => fetch(new URL(path, server.url), { headers });

test("an app's chats of every scope, newest first, without the empty ones or another app's", async () => {
  const a = store.createThread("notes", "note:1", "Budget", 100);
  store.addMessage(a.id, { role: "user", content: "q" }, 100);
  const b = store.createThread("notes", "note:2", "", 200);
  store.addMessage(b.id, { role: "user", content: "An untitled one" }, 200);
  store.createThread("notes", "note:3", "Nothing said", 300);
  store.addMessage(store.createThread("cal", "calendar", "Else", 400).id, { role: "user", content: "x" }, 400);
  expect(await (await get("/api/panel/chats?app=notes")).json()).toEqual({ ok: true, chats: [{ id: b.id, title: "An untitled one", at: 200 }, { id: a.id, title: "Budget", at: 100 }] });
});

test("one chat with its messages and pictures; not under another app's name", async () => {
  const t = store.createThread("notes", "note:1", "Budget", 100);
  const u = store.addMessage(t.id, { role: "user", content: "what is this" }, 100);
  store.addMessage(t.id, { role: "assistant", content: "half", error: "timed out" }, 110);
  const img = store.addAttachment({ app: "notes", threadId: t.id, name: "p.png", type: "image/png", size: 3 });
  await Bun.write(join(dir, "p.png"), "png");
  store.setAttachmentPath(img.id, join(dir, "p.png"));
  store.bindAttachments([img.id], t.id, u.id);
  const url = `/api/panel/chats/images/${img.id}?app=notes`;
  const read = await (await get(`/api/panel/chats/${t.id}?app=notes`)).json();
  expect(read.messages).toMatchObject([{ role: "user", text: "what is this", error: null, images: [{ name: "p.png", url }] }, { role: "assistant", text: "half", error: "timed out", images: [] }]);
  const picture = await get(url);
  expect([picture.headers.get("content-type"), await picture.text()]).toEqual(["image/png", "png"]);
  expect((await get(`/api/panel/chats/${t.id}?app=cal`)).status).toBe(404);
  expect((await get(url.replace("notes", "cal"))).status).toBe(404);
});

test("an app is refused, even its own, and the app has to be named", async () => {
  expect((await get("/api/panel/chats?app=notes", { "x-app": "notes" })).status).toBe(403);
  expect((await get("/api/panel/chats")).status).toBe(400);
});
