import { describe, expect, test } from "bun:test";
import { createPeerReadinessRoutes, type Readiness, readinessOfPeer } from "../model/readiness.ts";
import { parseSnapshot } from "./client.ts";
import { mergeAgents, mergeImplicitAgents } from "./merge.ts";
import { createPeerServeHandlers, type PeerRoutes } from "./serve.ts";

type Call = (req: Request & { params: Record<string, string> }, server: unknown) => Promise<Response>;

describe("a hub's feedback writes stay with the apps the peer shares", () => {
  function peer() {
    const fixed: unknown[] = [];
    const saved: unknown[] = [];
    const items = [
      { id: 1, app: "notes", status: "later" },
      { id: 2, app: "packaged", status: "later" },
      { id: 3, app: "notes", status: "failed" },
      { id: 4, app: "tasks", status: "later" },
    ];
    const feedback: PeerRoutes = {
      "/api/peer/feedback": { GET: () => Response.json({ ok: true, items }) },
      "/api/peer/feedback/settings": { GET: () => Response.json({ ok: true, apps: [] }), PUT: async (req) => (saved.push(await req.json()), Response.json({ ok: true, apps: [] })) },
      "/api/peer/feedback/fix": { POST: async (req) => (fixed.push(await req.json()), Response.json({ ok: true, queued: 1 })) },
    };
    // Every other mirrored route only has to exist here.
    const any = new Proxy({}, { get: () => () => new Response() }) as PeerRoutes;
    const routes = createPeerServeHandlers({ name: "box", panel: any, agents: any, feedback, allowApp: (a) => a !== "packaged" });
    const call = async (method: "PUT" | "POST", path: string, body: unknown) => {
      const h = (routes[path] as unknown as Record<string, Call>)[method]!;
      const r = await h(Object.assign(new Request(`http://box.test${path}`, { method, body: JSON.stringify(body) }), { params: {} }), undefined);
      return { status: r.status, json: await r.json() };
    };
    return { fixed, saved, call };
  }

  test("fix: a package app is refused by name, by row, and in \"everything that waits\"", async () => {
    const p = peer();
    expect((await p.call("POST", "/api/peer/feedback/fix", { app: "packaged" })).status).toBe(403);
    expect(await p.call("POST", "/api/peer/feedback/fix", { ids: [2] })).toEqual({ status: 200, json: { ok: true, queued: 0 } });
    expect(p.fixed).toEqual([]);

    await p.call("POST", "/api/peer/feedback/fix", { app: "notes" });
    await p.call("POST", "/api/peer/feedback/fix", { ids: [2, 3] });
    expect(p.fixed.splice(0)).toEqual([{ app: "notes" }, { ids: [3] }]);

    expect((await p.call("POST", "/api/peer/feedback/fix", {})).json).toEqual({ ok: true, queued: 2 });
    expect(p.fixed).toEqual([{ app: "notes" }, { app: "tasks" }]);
  });

  test("settings: a package app's switch is not saved, the rest is", async () => {
    const p = peer();
    await p.call("PUT", "/api/peer/feedback/settings", { enabled: true, apps: { notes: "on", packaged: "on" } });
    await p.call("PUT", "/api/peer/feedback/settings", { mode: "later" });
    expect(p.saved).toEqual([{ enabled: true, apps: { notes: "on" } }, { mode: "later" }]);
  });
});

test("a conversation of an app removed here is not read by a hub: it may have been a package", async () => {
  const any = new Proxy({}, { get: () => () => Response.json({ ok: true, messages: [] }) }) as PeerRoutes;
  const routes = createPeerServeHandlers({ name: "box", panel: any, agents: any, allowApp: (a) => a !== "packaged", hasApp: (a) => a !== "removed" });
  const h = (routes["/api/peer/agents/:app/:agent/sessions/:sid"] as unknown as Record<string, Call>).GET!;
  const status = async (app: string) => (await h(Object.assign(new Request("http://box.test/"), { params: { app, agent: "bot", sid: "s" } }), undefined)).status;
  expect([await status("notes"), await status("packaged"), await status("removed")]).toEqual([200, 403, 404]);
});

test("the assistants of apps without an agent travel beside the agents, so an older hub's list stays as it was", async () => {
  const agent = (app: string, name: string, extra = {}) => ({ id: `${app}/${name}`, app, name, title: app, avatar: `/api/apps/${app}/icon`, appIcon: "x", ...extra });
  const list = [agent("notes", "librarian"), agent("gems", "assistant", { implicit: true }), agent("packaged", "assistant", { implicit: true }), agent("far", "assistant", { implicit: true, peer: "other" })];
  const agents: PeerRoutes = new Proxy({ "/api/agents": { GET: (req: Request) => Response.json({ ok: true, agents: new URL(req.url).searchParams.get("implicit") === "1" ? list : list.slice(0, 1) }) } }, { get: (t, k) => Reflect.get(t, k) ?? (() => new Response()) });
  const panel: PeerRoutes = new Proxy({}, { get: () => () => Response.json({ ok: true, apps: [], services: [], widgets: [] }) });
  const routes = createPeerServeHandlers({ name: "box", panel, agents, allowApp: (a) => a !== "packaged" });
  const get = (routes["/api/peer/snapshot"] as unknown as { GET: Call }).GET;
  const snap = parseSnapshot(await (await get(Object.assign(new Request("http://box.test/api/peer/snapshot"), { params: {} }), undefined)).json());
  expect(mergeAgents("box", snap, new Set()).map((a) => a.id)).toEqual(["box/notes/librarian"]);
  expect(mergeImplicitAgents("box", snap, new Set())).toMatchObject([{ id: "box/gems/assistant", peer: "box", implicit: true, avatar: "/api/peers/box/apps/gems/icon" }]);
  expect(mergeImplicitAgents("box", snap, new Set(["box/gems"]))).toEqual([]);
  // An older peer sends no such list.
  const { implicitAgents: _, ...older } = snap;
  expect(mergeImplicitAgents("box", older, new Set())).toEqual([]);
});

test("the machine's own word on whether it answers reaches the hub", async () => {
  const none: PeerRoutes = new Proxy({}, { get: () => () => Response.json({ ok: true, apps: [], services: [], widgets: [], agents: [] }) });
  const own: Readiness = { machine: "", state: "signed-out", canSend: false, clis: [{ cli: "claude", kind: "claude-code", installed: true, signedIn: false, configured: true }], refused: [], limited: { name: "codex", kind: "quota", until: "2026-12-30T12:00:00.000Z" } };
  const read = async (readiness: Readiness) => {
    const routes = createPeerServeHandlers({ name: "box", panel: none, agents: none, readiness: { here: () => readiness, routes: createPeerReadinessRoutes({ here: () => readiness, recheck: async () => {} }) } });
    const get = (routes["/api/peer/snapshot"] as unknown as { GET: Call }).GET;
    const snap = parseSnapshot(await (await get(Object.assign(new Request("http://box.test/api/peer/snapshot"), { params: {} }), undefined)).json());
    return readinessOfPeer({ machine: "box", stale: false, readiness: snap.readiness });
  };
  expect(await read(own)).toEqual({ ...own, machine: "box" });
  // A newer machine's state this version has no word for holds nobody up.
  expect(await read({ ...own, state: "resting" as never })).toMatchObject({ state: "unknown", canSend: true });
});
