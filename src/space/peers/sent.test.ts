import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRoutes } from "../agents/api.ts";
import { RunRegistry } from "../agents/runs.ts";
import { SentMessages } from "../agents/sent.ts";
import { SESSIONS, sessionMade } from "../develop/api.ts";
import { SessionStore } from "../agents/sessions.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { claudeOnly } from "../runtimes/registry.ts";
import { fakeLiveBin } from "../runtimes/testing-live.ts";
import { terminalWebSocket } from "../terminal/api.ts";
import { workspacePaths } from "../workspace.ts";
import { createPeerRoutes } from "./api.ts";
import { PeerHub } from "./hub.ts";
import { UNSURE } from "./sent.ts";

// A message for an agent on a peer is taken once, whether or not the peer knows ids, and whatever became of the first answer.

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });

/** What becomes of the next requests to the peer: `lost`, the peer does the work and its answer never comes; `tunnel`, a 530 instead of it. */
type Fate = "lost" | "tunnel";

/** A hub and its peer `box`. An `old` one is from before the ids: its snapshot does not name them and its routes ignore them. */
async function pair(old: boolean) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "space-peer-sent-")));
  const runs = new RunRegistry(new Database(":memory:"));
  const runtimes = claudeOnly(fakeLiveBin("claude"));
  const agents = createAgentRoutes({ ws: workspacePaths(home), registry: new AppRegistry(), layout: new LayoutStore(new Database(":memory:")), sessions: new SessionStore(new Database(":memory:")), runtimes, home, runs, heartbeatMs: 50 });
  // The peer's Develop route, as far as the hub knows it: an old one makes a session with every request.
  const sessions: unknown[] = [];
  const kept = new SentMessages(new Database(":memory:"));
  const make = () => Response.json({ ok: true, session: { id: sessions.push({}) } }, { status: 201 });
  const makeSession = async (req: Request) => {
    const { requestId, ...asks } = await req.json() as Record<string, unknown>;
    if (asks.project === 0) return Response.json({ ok: false, error: "no project" }, { status: 404 });
    return requestId ? kept.once({ agent: SESSIONS, id: String(requestId), asks }, async () => make(), sessionMade, ({ session }) => Response.json({ ok: true, session: { id: session } }, { status: 201 })) : make();
  };
  const peer = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    routes: {
      ...Object.fromEntries(Object.entries(agents).map(([path, handler]) => [path.replace("/api/agents", "/api/peer/agents"), handler])),
      "/api/peer/develop/sessions": { POST: makeSession },
      "/api/peer/snapshot": () => Response.json({ ok: true, name: "box", apps: [], services: [], widgets: [], agents: [], capabilities: [], ...(old ? {} : { requestIds: true }), asOf: "2026-01-01T00:00:00Z" }),
    },
  });
  const fates: Fate[] = [];
  const posts: string[] = [];
  const toPeer = (async (url: string, init?: RequestInit) => {
    if (init?.method !== "POST") return fetch(old ? url.replace(/sent=[^&]*/, "") : url, init);
    posts.push(new URL(url).pathname);
    let sent = init;
    if (old) {
      const { requestId: _, ...body } = JSON.parse(await new Response(init.body).text());
      sent = { ...init, body: JSON.stringify(body) };
    }
    const fate = fates.shift();
    if (!fate) return fetch(url, sent);
    void (await fetch(url, { ...sent, signal: null })).body?.cancel();
    if (fate === "lost") throw new Error("The operation timed out.");
    return new Response("error code: 530", { status: 530 });
  }) as typeof fetch;
  const db = new Database(":memory:");
  const hub = new PeerHub([{ name: "box", url: `http://127.0.0.1:${peer.port}`, token: "t", headers: {}, refreshMs: 60_000 }], { fetch: toPeer });
  await hub.get("box")!.refresh();
  const serve = () => Bun.serve({ port: 0, hostname: "127.0.0.1", websocket: terminalWebSocket, routes: createPeerRoutes({ hub, layout: new LayoutStore(new Database(":memory:")), registry: new AppRegistry(), sent: new SentMessages(db) }) });
  let front = serve();
  cleanups.push(async () => {
    front.stop(true);
    peer.stop(true);
    hub.stop();
    await runs.shutdown();
    await runtimes.closeLive();
    await rm(home, { recursive: true, force: true });
  });
  const at = (path: string) => `http://127.0.0.1:${front.port}/api/peers/box/agents/space/assistant${path}`;
  return {
    runs, fates, posts, at, sessions,
    session: async (body: object, signal?: AbortSignal) => {
      const r = await fetch(`http://127.0.0.1:${front.port}/api/peers/box/develop/sessions`, { method: "POST", body: JSON.stringify(body), signal });
      const d = await r.json() as { session?: { id: number }; code?: string };
      return [r.status, d.session?.id ?? d.code];
    },
    restartHub: () => { front.stop(true); front = serve(); },
    post: (path: string, body: unknown, signal?: AbortSignal) => fetch(at(path), { method: "POST", body: JSON.stringify(body), signal }),
    sent: async (id: string) => (await (await fetch(at(`/runs?sent=${id}`))).json() as { sent?: unknown }).sent,
  };
}

const ID = "22222222-2222-4222-8222-222222222222";
const turn = (message: string) => ({ message, interactive: true, requestId: ID });
const until = async (cond: () => boolean | Promise<boolean>) => { while (!(await cond())) await Bun.sleep(5); };

test("a peer that keeps the ids: a repeat reaches it and starts nothing, also after the hub gave up on the first", async () => {
  const p = await pair(false);
  p.fates.push("lost", "tunnel");
  expect((await p.post("/chat", turn("hello"))).status).toBe(502);
  expect((await p.post("/chat", turn("hello"))).status).toBe(530);
  const r = await p.post("/chat", turn("hello"));
  expect(r.headers.get("x-run-id")).toBe(p.runs.list()[0]!.id);
  expect(await r.text()).toContain("echo: hello");
  expect(p.runs.list()).toHaveLength(1);
  expect(p.posts).toHaveLength(3);
  expect(await p.sent(ID)).toMatchObject({ runId: p.runs.list()[0]!.id });
  expect((await p.post("/chat", turn("other"))).status).toBe(409);
});

test("a message for a turn running on such a peer is read once", async () => {
  const p = await pair(false);
  const run = (await p.post("/chat", { message: "wait", interactive: true })).headers.get("x-run-id")!;
  await until(() => p.runs.steerable(run));
  p.fates.push("lost");
  expect((await p.post(`/runs/${run}/steer`, turn("keep:one"))).status).toBe(502);
  expect((await p.post(`/runs/${run}/steer`, turn("keep:one"))).status).toBe(200);
  await p.post(`/runs/${run}/steer`, { message: "end" });
  await until(() => p.runs.get(run)!.status !== "running");
  expect((await (await fetch(p.at(`/runs/${run}/events`))).text()).split('"type":"steer"')).toHaveLength(3);
});

test("an older peer works as before, and the hub answers a repeat itself, after a restart too", async () => {
  const p = await pair(true);
  const both = await Promise.all([p.post("/chat", turn("hello")), p.post("/chat", turn("hello"))]);
  const run = p.runs.list()[0]!.id;
  expect(both.map((r) => r.headers.get("x-run-id"))).toEqual([run, run]);
  expect((await Promise.all(both.map((r) => r.text()))).join("")).toContain("echo: hello");
  p.restartHub();
  expect((await p.post("/chat", turn("hello"))).headers.get("x-run-id")).toBe(run);
  expect((await p.post("/chat", turn("other"))).status).toBe(409);
  expect(p.posts).toHaveLength(1);
  expect(p.runs.list()).toHaveLength(1);
  expect(await p.sent(ID)).toEqual({ runId: run, conversation: null });
  // A refusal is the peer's own, and the hub keeps nothing of it.
  expect((await p.post(`/runs/${run}/steer`, { ...turn("late"), requestId: `${ID}-s` })).status).toBe(409);
  expect((await p.post(`/runs/${run}/steer`, { ...turn("late"), requestId: `${ID}-s` })).status).toBe(409);
  expect(p.posts).toHaveLength(3);
});

test("an older peer whose answer never came: the hub says so, and does not send the message again", async () => {
  const p = await pair(true);
  p.fates.push("lost");
  for (let i = 0; i < 3; i++) {
    const r = await p.post("/chat", turn("hello"));
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ ok: false, code: UNSURE });
    if (i === 1) p.restartHub();
  }
  expect(p.runs.list()).toHaveLength(1);
  expect(p.posts).toHaveLength(1);
  // Nobody here can say which run has it.
  expect(await p.sent(ID)).toBeUndefined();
});

test("the phone leaves while an older peer is being asked: what the peer said is kept for its next question", async () => {
  const p = await pair(true);
  const gone = new AbortController();
  void p.post("/chat", turn("hello"), gone.signal).catch(() => {});
  await until(() => p.posts.length === 1);
  gone.abort();
  const r = await p.post("/chat", turn("hello"));
  expect(r.headers.get("x-run-id")).toBe(p.runs.list()[0]!.id);
  expect(p.runs.list()).toHaveLength(1);
  expect(p.posts).toHaveLength(1);
});

test("a project's session is made once on a peer that keeps the ids", async () => {
  const p = await pair(false), ask = { project: 1, mode: "checkout", requestId: ID };
  p.fates.push("lost", "tunnel");
  expect((await p.session(ask))[0]).toBe(502);
  await p.session(ask).catch(() => {});
  expect(await p.session(ask)).toEqual([201, 1]);
  expect(await p.session({ ...ask, project: 2 })).toEqual([409, "request-id-used"]);
  expect(p.sessions).toHaveLength(1);
});

test("and on an older one, for which the hub counts, after its restart too", async () => {
  const p = await pair(true), ask = { project: 1, mode: "checkout", requestId: ID };
  expect(await Promise.all([p.session(ask), p.session(ask)])).toEqual([[201, 1], [201, 1]]);
  p.restartHub();
  expect(await p.session(ask)).toEqual([201, 1]);
  expect(await p.session({ ...ask, project: 2 })).toEqual([409, "request-id-used"]);
  expect((await p.session({ ...ask, project: 0, requestId: `${ID}-r` }))[0]).toBe(404);
  p.fates.push("lost");
  const lost = { ...ask, requestId: `${ID}-l` };
  expect(await p.session(lost)).toEqual([502, UNSURE]);
  expect(await p.session(lost)).toEqual([502, UNSURE]);
  expect(p.sessions).toHaveLength(2);
  // Without an id it is as it was: each request makes one.
  await p.session({ project: 1, mode: "checkout" });
  expect(p.sessions).toHaveLength(3);
});
