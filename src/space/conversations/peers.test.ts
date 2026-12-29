import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import type { PeerConfig } from "../peers/config.ts";
import { PeerHub } from "../peers/hub.ts";
import { PeerConversations } from "./peers.ts";
import { ConversationStore } from "./store.ts";
import type { ConversationView } from "./types.ts";

/** The hub's side of the list, against a peer that answers over HTTP as this version, an older one, or not at all. */

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanups.splice(0).reverse()) f();
});

const row = (id: string, over: Partial<ConversationView> = {}): ConversationView => ({ id, machine: null, source: "chat", agent: "space/assistant", sid: `s-${id}`, ref: null, app: null, title: id, state: "done", runId: null, unread: true, pinned: false, archived: false, parentId: null, createdAt: 1, lastActiveAt: 2, ...over });

type Answer = (req: Request, path: string) => Response | Promise<Response>;

function setup(answer: Answer, name = "david") {
  const peer = { answer, asked: [] as string[] };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const url = new URL(req.url);
      peer.asked.push(`${req.method} ${url.pathname}${url.search}`);
      return peer.answer(req, url.pathname);
    },
  });
  cleanups.push(() => server.stop(true));
  const db = new Database(":memory:");
  const config: PeerConfig = { name, url: server.url.origin, token: "t", headers: {}, refreshMs: 3_600_000, spaceId: "david-space" };
  const hubs: PeerHub[] = [];
  const open = (as = name, shown: string[] = []) => {
    hubs.push(new PeerHub([{ ...config, name: as }]));
    return new PeerConversations(hubs.at(-1)!, new ConversationStore(db), { timeoutMs: 300, open: () => shown });
  };
  return { peer, open, hubs };
}
const refused = (error: string, status: number) => Response.json({ ok: false, error }, { status });

test("a peer's conversations are listed under its name; an unchanged list is not sent again", async () => {
  const list = [row("a"), row("b", { parentId: "a" })];
  const { peer, open } = setup((req) => (new URL(req.url).searchParams.get("known") === "d1" ? Response.json({ ok: true, digest: "d1", unchanged: true }) : Response.json({ ok: true, digest: "d1", conversations: [...list, { id: "from a newer version", source: "dream" }] })));
  const p = open();
  expect(p.read()).toMatchObject({ conversations: [], machines: [{ name: "david", online: false, heardAt: null }] });
  await p.refresh("david");
  await p.refresh("david");
  expect(peer.asked).toEqual(["GET /api/peer/conversations", "GET /api/peer/conversations?known=d1"]);
  const { conversations, machines } = p.read();
  expect(conversations).toEqual([{ ...list[0]!, id: "david/a", machine: "david" }, { ...list[1]!, id: "david/b", machine: "david", parentId: "david/a" }]);
  expect(machines).toEqual([{ name: "david", online: true, heardAt: expect.any(Number) }]);
});

test("the peer hears which of its conversations a page here shows, and of no other", async () => {
  const { peer, open } = setup(() => Response.json({ ok: true, digest: "d", conversations: [row("a")] }));
  const p = open("david", ["david/a&b", "mine", "box/c"]);
  await p.refresh("david");
  await p.refresh("david");
  expect(peer.asked).toEqual(["GET /api/peer/conversations?open=a%26b", "GET /api/peer/conversations?known=d&open=a%26b"]);
});

test("a peer that is away keeps its last rows, after a restart here and under another name too", async () => {
  const { peer, open } = setup(() => Response.json({ ok: true, digest: "d", conversations: [row("a")] }));
  const p = open();
  await p.refresh("david");
  peer.answer = () => new Promise(() => {});
  await p.refresh("david");
  expect(p.read()).toMatchObject({ conversations: [{ id: "david/a" }], machines: [{ online: false, heardAt: expect.any(Number), error: "no answer in time" }] });
  expect(open("box").read()).toMatchObject({ conversations: [{ id: "box/a", machine: "box" }], machines: [{ name: "box", online: false, heardAt: expect.any(Number) }] });
});

test("a peer that no longer shares its agents loses its rows, and says why", async () => {
  const { peer, open } = setup(() => Response.json({ ok: true, digest: "d", conversations: [row("a")] }));
  const p = open();
  await p.refresh("david");
  peer.answer = () => refused("this connection does not grant the agents scope", 403);
  await p.refresh("david");
  expect(p.read()).toMatchObject({ conversations: [], machines: [{ online: true, error: "this connection does not grant the agents scope" }] });
  // Nor do they come back from the disk after a restart here.
  expect(open().read().conversations).toEqual([]);
});

for (const [over, error, status] of [["HTTPS", "not found", 404], ["a connection", "/api/peer/conversations is not available over a connection", 403]] as const) {
  test(`an older peer over ${over} is read through its agents' sessions, and changes nothing there`, async () => {
    const { peer, open, hubs } = setup((_req, path) => {
      if (path === "/api/peer/snapshot") return Response.json({ ok: true, name: "david", apps: [], services: [], widgets: [], agents: [{ id: "notes/helper" }, { id: "space/assistant" }], capabilities: [] });
      if (path === "/api/peer/agents/runs") return Response.json({ ok: true, runs: [{ id: "r1", agent: "notes/helper", sessionId: null, sid: "one", status: "running" }] });
      if (path === "/api/peer/agents/notes/helper/sessions") return Response.json({ ok: true, sessions: [{ sid: "one", title: "First", ts: 5 }] });
      if (path === "/api/peer/agents/space/assistant/sessions") return Response.json({ ok: true, sessions: [{ sid: "two", title: "Second", ts: 6 }] });
      return refused(error, status);
    });
    const p = open();
    // Its agents are those of its snapshot, which a hub just told of the peer has not read yet.
    expect(hubs.at(-1)!.get("david")!.snapshot).toBeUndefined();
    await p.refresh("david");
    const { conversations, machines } = p.read();
    expect(conversations.map((c) => [c.id, c.sid, c.app, c.state, c.runId, c.lastActiveAt])).toEqual([
      ["david/notes.helper.one", "one", "notes", "working", "r1", 5],
      ["david/space.assistant.two", "two", null, "idle", null, 6],
    ]);
    expect(machines).toMatchObject([{ online: true }]);
    await expect(p.patch("david/notes.helper.one", { pinned: true })).rejects.toMatchObject({ status: 501, message: expect.stringContaining("update it") });
    expect(peer.asked.some((a) => a.startsWith("PATCH"))).toBe(false);
  });
}

test("a change goes to the machine the conversation is on and shows at once", async () => {
  let there = row("a");
  const bodies: unknown[] = [];
  const { peer, open } = setup(async (req) => {
    if (req.method !== "PATCH") return Response.json({ ok: true, digest: String(there.pinned), conversations: [there] });
    bodies.push(await req.json());
    if (there.pinned) return refused("title must not be empty", 400);
    there = { ...there, pinned: true };
    return Response.json({ ok: true, conversation: there });
  });
  const p = open();
  await p.refresh("david");
  let told = 0;
  p.onChange(() => told++);
  expect(await p.patch("david/a", { pinned: true })).toMatchObject({ id: "david/a", machine: "david", pinned: true });
  expect(told).toBe(1);
  expect(p.read().conversations[0]!.pinned).toBe(true);
  expect(bodies).toEqual([{ pinned: true }]);
  expect(peer.asked).toContain("PATCH /api/peer/conversations/a");
  await expect(p.patch("david/a", { title: "" })).rejects.toMatchObject({ status: 400, message: "title must not be empty" });
  await expect(p.patch("nobody/a", { pinned: true })).rejects.toMatchObject({ status: 404 });
});
