import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { claudeOnly } from "../runtimes/registry.ts";
import { fakeLiveBin } from "../runtimes/testing-live.ts";
import { workspacePaths } from "../workspace.ts";
import { createAgentRoutes } from "./api.ts";
import { RunRegistry } from "./runs.ts";
import { ID_USED, SentMessages } from "./sent.ts";
import { SessionStore } from "./sessions.ts";

// A message is taken once, however often its request arrives (docs/panel.md#a-message-is-taken-once).

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });

/** A Space whose assistant is the stand-in for Claude's live chat; `db` survives it, as `space.db` does a restart. */
async function space(db = new Database(":memory:")) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "space-sent-")));
  const runs = new RunRegistry(db);
  const runtimes = claudeOnly(fakeLiveBin("claude"));
  const routes = createAgentRoutes({ ws: workspacePaths(home), registry: new AppRegistry(), layout: new LayoutStore(new Database(":memory:")), sessions: new SessionStore(db), runtimes, home, runs, sent: new SentMessages(db), heartbeatMs: 50 });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
  const base = `http://127.0.0.1:${server.port}/api/agents/space/assistant`;
  const down = async () => {
    server.stop(true);
    await runs.shutdown();
    await runtimes.closeLive();
    await rm(home, { recursive: true, force: true });
  };
  cleanups.push(down);
  return { db, base, down, runs, post: (path: string, body: unknown) => fetch(base + path, { method: "POST", body: JSON.stringify(body) }) };
}

const ID = "11111111-1111-4111-8111-111111111111";
const runOf = (r: Response) => (void r.body?.cancel().catch(() => {}), r.headers.get("x-run-id"));
const turn = (message: string, requestId = ID) => ({ message, interactive: true, requestId });
const waiting = async (s: Awaited<ReturnType<typeof space>>) => {
  const id = runOf(await s.post("/chat", { message: "wait", interactive: true }))!;
  while (!(await s.runs.steerable(id)) || s.runs.get(id)!.lastSeq < 2) await Bun.sleep(5);
  return id;
};
const steersOf = async (s: Awaited<ReturnType<typeof space>>, run: string) => (await (await fetch(`${s.base}/runs/${run}/events`)).text()).split('"type":"steer"').length - 1;

describe("a turn", () => {
  test("is started once for the same id, one after the other and at the same time, and each asker is given its stream", async () => {
    const s = await space();
    const both = await Promise.all([s.post("/chat", turn("hello")), s.post("/chat", turn("hello"))]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    const [a, b] = await Promise.all(both.map((r) => r.text()));
    expect(a).toContain("echo: hello");
    expect(b).toContain("echo: hello");
    const late = await s.post("/chat", turn("hello"));
    expect(await late.text()).toContain("echo: hello");
    expect(new Set([...both, late].map((r) => r.headers.get("x-run-id"))).size).toBe(1);
    expect(s.runs.list()).toHaveLength(1);
    // Another press of the same words is another message.
    await (await s.post("/chat", turn("hello", ID.replace("1", "2")))).text();
    expect(s.runs.list()).toHaveLength(2);
  });

  test("an answer nobody heard changes nothing: the same id is given the run it began", async () => {
    const s = await space();
    const gone = new AbortController();
    void fetch(`${s.base}/chat`, { method: "POST", body: JSON.stringify(turn("hello")), signal: gone.signal }).catch(() => {});
    while (!s.runs.list().length) await Bun.sleep(2);
    gone.abort();
    expect(runOf(await s.post("/chat", turn("hello")))).toBe(s.runs.list()[0]!.id);
    expect(s.runs.list()).toHaveLength(1);
  });

  test("another message under a used id is refused, with the run that has the id", async () => {
    const s = await space();
    const first = runOf(await s.post("/chat", turn("hello")));
    const r = await s.post("/chat", turn("something else"));
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ ok: false, code: ID_USED });
    expect(r.headers.get("x-run-id")).toBe(first);
    // Sent at the same time, either may arrive first: one is taken, the other refused.
    const both = await Promise.all(["one", "two"].map(async (said) => {
      const x = await s.post("/chat", turn(said, `${ID}x`));
      await x.text();
      return x.status;
    }));
    expect(both.toSorted()).toEqual([200, 409]);
    expect(s.runs.list()).toHaveLength(2);
    expect((await s.post("/chat", turn("hello", "short"))).status).toBe(400);
  });

  test("a refusal is not kept: the same message is taken when it can be", async () => {
    const s = await space();
    const run = await waiting(s);
    const sessionId = s.runs.get(run)!.sid!;
    const again = { ...turn("next"), sessionId };
    expect((await s.post("/chat", again)).status).toBe(409);
    s.runs.stop(run);
    while (s.runs.get(run)!.status === "running") await Bun.sleep(5);
    expect((await s.post("/chat", again)).status).toBe(200);
  });

  test("is known after a restart, also when that ended it", async () => {
    const one = await space();
    const run = runOf(await one.post("/chat", turn("wait")));
    await one.down();
    const two = await space(one.db);
    const r = await two.post("/chat", turn("wait"));
    expect(r.headers.get("x-run-id")).toBe(run);
    expect(await r.text()).toContain('"status":"interrupted"');
    expect(two.runs.list()).toHaveLength(1);
    // Its row pruned: the run is still named, and over.
    two.db.query("DELETE FROM agent_runs").run();
    const old = await two.post("/chat", turn("wait"));
    expect(old.headers.get("x-run-id")).toBe(run);
    expect(await old.text()).toContain('{"type":"done"}');
  });
});

describe("a message for a running turn", () => {
  test("is read once for the same id, one after the other and at the same time, also when the turn is over by then", async () => {
    const s = await space();
    const run = await waiting(s);
    const say = { message: "keep:look at the footer", requestId: ID };
    const both = await Promise.all([s.post(`/runs/${run}/steer`, say), s.post(`/runs/${run}/steer`, say)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect((await s.post(`/runs/${run}/steer`, { ...say, message: "keep:else" })).status).toBe(409);
    expect((await s.post(`/runs/${run}/steer`, { message: "done", requestId: `${ID}2` })).status).toBe(200);
    while (s.runs.get(run)!.status === "running") await Bun.sleep(5);
    expect((await s.post(`/runs/${run}/steer`, say)).status).toBe(200);
    expect(await steersOf(s, run)).toBe(2);
    // One that never arrived is refused as before, so the page may send it as the next turn.
    expect((await s.post(`/runs/${run}/steer`, { message: "late", requestId: `${ID}3` })).status).toBe(409);
  });
});

test("a page asks which run has a message, without sending it", async () => {
  const s = await space();
  const sent = async (id: string) => (await (await fetch(`${s.base}/runs?sent=${id}`)).json() as { sent?: unknown }).sent;
  expect(await sent(ID)).toBeNull();
  const run = runOf(await s.post("/chat", turn("hello")));
  expect(await sent(ID)).toEqual({ runId: run, conversation: null });
  expect(await (await fetch(`${s.base}/runs`)).json()).not.toHaveProperty("sent");
});

test("ids are forgotten after a month", async () => {
  let now = Date.parse("2026-01-01T00:00:00Z");
  const sent = new SentMessages(new Database(":memory:"), () => now);
  let taken = 0;
  const once = (id: string) => sent.once({ agent: "a/b", id, asks: "x" }, async () => new Response(String(++taken)), () => ({ runId: "r", conversation: null }), () => new Response("again")).then((r) => r.text());
  expect([await once("one"), await once("one")]).toEqual(["1", "again"]);
  now += 31 * 24 * 60 * 60_000;
  expect([await once("two"), await once("one")]).toEqual(["2", "3"]);
});

test("a failure is everyone's who asked meanwhile, and nobody's afterwards", async () => {
  const sent = new SentMessages(new Database(":memory:"));
  let tries = 0;
  const once = () => sent.once({ agent: "a/b", id: ID, asks: 1 }, async () => { tries++; await Bun.sleep(5); if (tries === 1) throw new Error("no"); return new Response("ok"); }, () => ({ runId: "r", conversation: null }), () => new Response("again"));
  const both = await Promise.allSettled([once(), once()]);
  expect(both.map((x) => x.status)).toEqual(["rejected", "rejected"]);
  expect(await (await once()).text()).toBe("ok");
  expect(tries).toBe(2);
});
