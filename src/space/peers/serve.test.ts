import { describe, expect, test } from "bun:test";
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
