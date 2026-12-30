import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunBusyError, RunRegistry } from "../agents/runs.ts";
import type { ChatCallbacks, ChatTurn, RuntimeAdapter } from "../runtimes/types.ts";
import { TeamStore } from "../team/store.ts";
import { removeTemp } from "../testing.ts";
import { createOrdersRoutes } from "./api.ts";
import { GroupService, MAX_AGENT_TURNS, addressed, groupTurnMessage, handovers, mentioned } from "./groups.ts";
import { OrdersService } from "./service.ts";
import { OrdersStore } from "./store.ts";

/**
 * Groups in Orders (docs/orders.md#groups): who answers the person's message, turns one after another,
 * what a turn is given, hand-over between members and its bound, stop, members and lead, the routes;
 * over a real run registry with the chat route stood in by scripted turns (as desk.test.ts does).
 */

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "orders-groups-"));
  dirs.push(d);
  return d;
};
afterAll(() => Promise.all(dirs.map(removeTemp)));

const text = (t: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
type Turn = { agent: string; turn: ChatTurn; cb: ChatCallbacks; end: (reply?: string, sid?: string) => void; ask: (id: string, title: string) => void; answered: (id: string) => void };

function scripted(turns: Turn[], agent: () => string) {
  return {
    name: "fake",
    kind: "claude-code",
    capabilities: { chat: true },
    chat(turn: ChatTurn, cb: ChatCallbacks) {
      const t: Turn = {
        agent: agent(),
        turn,
        cb,
        end: (reply, sid = `sid-${turns.indexOf(t)}`) => { cb.onSession?.(sid); if (reply) cb.onEvent(text(reply)); cb.onFinish(null); },
        ask: (id, title) => cb.onEvent(JSON.stringify({ type: "approval_request", id, tool: "Bash", title })),
        answered: (id) => cb.onEvent(JSON.stringify({ type: "approval_resolved", id })),
      };
      turns.push(t);
      return { kill: () => queueMicrotask(() => cb.onFinish("aborted")) };
    },
  } as unknown as RuntimeAdapter;
}

const DESIGNER = "ai-design/designer";

function harness(opts: { db?: Database; data?: string; runs?: RunRegistry; busy?: boolean; anotherWaitsMs?: number } = {}) {
  const db = opts.db ?? new Database(":memory:");
  const data = opts.data ?? tempDir();
  const store = new OrdersStore(db, { dataDir: data });
  const team = new TeamStore(db);
  if (!team.get("designer")) team.add({ role: "designer", title: "Designer", i18n: { zh: { title: "设计师" } }, agent: DESIGNER, summary: "Draws pages.", model: "claude/advanced", permission: "full", enabled: true });
  const runs = opts.runs ?? new RunRegistry(db);
  const turns: Turn[] = [];
  let starting = "";
  const runtime = scripted(turns, () => starting);
  const bodies: (Record<string, unknown> & { path: string; noToken: boolean })[] = [];
  const events: { name: string; data: Record<string, unknown> }[] = [];
  const notes: { title: string; text: string; url: string }[] = [];
  /** The keys the inbox still has to handle. */
  const toHandle = new Set<string>();
  const chat = async (req: Request & { params: Record<string, string> }) => {
    const body = (await req.json()) as Record<string, unknown>;
    const agent = `${req.params.app}/${req.params.agent}`;
    bodies.push({ ...body, path: new URL(req.url).pathname, noToken: (req as { spaceNoRunToken?: boolean }).spaceNoRunToken === true });
    if (opts.busy) return Response.json({ ok: false, error: "busy" }, { status: 409 });
    starting = agent;
    try {
      const run = runs.start({ agent, runtime, turn: { message: String(body.message), images: [], sessionId: body.sessionId as string | undefined, permissionMode: body.permissionMode as string | undefined, interactive: true, cwd: "/" } });
      return new Response("data: {}\n\n", { headers: { "x-run-id": run.id } });
    } catch (e) {
      if (e instanceof RunBusyError) return Response.json({ ok: false, error: e.message }, { status: 409 });
      throw e;
    }
  };
  const groups = new GroupService({ store, team, runs, chat, publish: (name, d) => events.push({ name, data: d }), notify: async (n) => { notes.push(n); toHandle.add(n.key); }, settled: (key) => void toHandle.delete(key), anotherWaitsMs: opts.anotherWaitsMs, log: () => {} });
  const service = new OrdersService({ store, team, runs, chat, decide: async () => '{"new": "A topic"}', scheduleTicker: false, log: () => {} });
  service.start();
  groups.start();
  const routes = createOrdersRoutes({ service, store, team, groups });
  const call = async (path: string, method = "GET", body?: unknown) => {
    const pathname = path.split("?")[0]!;
    const keys = Object.keys(routes).sort((a, b) => (a.includes(":") ? 1 : 0) - (b.includes(":") ? 1 : 0));
    const key = keys.find((k) => new RegExp(`^${k.replace(/:[a-z]+/g, "([^/]+)")}$`).test(pathname))!;
    const m = new RegExp(`^${key.replace(/:[a-z]+/g, "([^/]+)")}$`).exec(pathname)!;
    const names = [...key.matchAll(/:([a-z]+)/g)].map((x) => x[1]!);
    const params = Object.fromEntries(names.map((n, i) => [n, m[i + 1]!]));
    const res = await routes[key]![method as "GET"]!(Object.assign(new Request(`http://space.local${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }), { params }));
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  /** Let the queue settle after a turn ended (its end kicks the next turn). */
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await groups.idle();
      await Bun.sleep(1);
    }
  };
  return { db, data, store, team, runs, turns, bodies, events, notes, toHandle, groups, service, call, settle };
}

const names = [
  { role: "director", names: ["director", "Director", "总管"] },
  { role: "engineer", names: ["engineer", "Engineer", "工程师"] },
  { role: "designer", names: ["designer", "Designer", "设计师"] },
];

describe("mentions", () => {
  test("a whole name after @, any case; not a longer word, not an address", () => {
    const roles = (text: string, members = names) => mentioned(text, members).roles;
    expect(roles("hi @Engineer, look")).toEqual(["engineer"]);
    expect(roles("@engineering team")).toEqual([]);
    expect(roles("mail me at eric@engineer.dev")).toEqual([]);
    expect(roles("请@工程师看看")).toEqual(["engineer"]);
    // One name inside another: the longest that stands there, and each by itself.
    const alike = [{ role: "code", names: ["code", "Code", "设计师"] }, { role: "code-review", names: ["code-review", "Code Review", "设计师助理"] }];
    expect(roles("@Code Review look at this", alike)).toEqual(["code-review"]);
    expect(roles("@设计师助理 帮我改一下", alike)).toEqual(["code-review"]);
    expect(roles("@Code Review, then @code", alike)).toEqual(["code-review", "code"]);
  });

  test("the person's message goes to the members it names in that order, else to the lead; @all to everyone, the lead first", () => {
    expect(addressed("@designer draw it, then @engineer build it", names, "director")).toEqual(["designer", "engineer"]);
    expect(addressed("@工程师 和 @总管 看一下", names, "director")).toEqual(["engineer", "director"]);
    expect(addressed("what do we do next?", names, "director")).toEqual(["director"]);
    expect(addressed("@all status please", names, "engineer")).toEqual(["engineer", "director", "designer"]);
    expect(addressed("@所有人 汇报一下", names, "director")).toEqual(["director", "engineer", "designer"]);
    expect(mentioned("nobody here", names)).toEqual({ roles: [], all: false });
  });

  test("a reply hands over only by @member at the start of a line, never to itself, never @all", () => {
    expect(handovers("Done.\n@engineer please build it\n- @designer check the colours", names, "director")).toEqual(["engineer", "designer"]);
    expect(handovers("I asked @engineer earlier; nothing else.", names, "director")).toEqual([]);
    expect(handovers("@director @engineer both of you, look", names, "designer")).toEqual(["director", "engineer"]);
    expect(handovers("@designer note to self", names, "designer")).toEqual([]);
    expect(handovers("@all please look", names, "director")).toEqual([]);
    expect(handovers("**@工程师** 请构建", names, "director")).toEqual(["engineer"]);
  });

  test("a turn's message: the preface, what was said with the addressed message marked, and what to do", () => {
    const m = groupTurnMessage({
      title: "Launch",
      me: { role: "engineer", name: "Engineer" },
      members: [{ role: "director", name: "Director", lead: true }, { role: "engineer", name: "Engineer", lead: false }],
      lines: [{ who: "Person", text: "hello all" }, { who: "Director", text: "@engineer build it", mark: true }],
      by: "Director",
      handedOver: true,
    });
    expect(m).toStartWith('〔Group "Launch" · you are Engineer (@engineer)〕');
    expect(m).toContain("- Director (@director), the lead");
    expect(m).not.toContain("- Engineer (@engineer)");
    expect(m).toContain("start a line with @ and its role");
    expect(m).toContain("[Person] hello all\n\n▶ [Director] @engineer build it");
    expect(m).toEndWith("Director handed over to you (the message marked ▶). Do what was asked, then reply.");
  });
});

describe("a group", () => {
  test("is made from team members; the lead is the Director when it is one, else the first; refusals name why", async () => {
    const h = harness();
    const a = await h.call("/api/orders/groups", "POST", { title: "Launch", members: ["engineer", "director"] });
    expect(a.status).toBe(201);
    expect(a.body.group).toMatchObject({ kind: "group", title: "Launch", lead: "director", state: "done", members: [{ role: "engineer", status: "idle", lead: false, permission: "edit" }, { role: "director", lead: true }] });
    const b = await h.call("/api/orders/groups", "POST", { title: "Pages", members: ["designer", "engineer"] });
    expect(b.body.group.lead).toBe("designer");
    expect(b.body.group.members[0]).toMatchObject({ title: "Designer", i18n: { zh: { title: "设计师" } }, permission: "full" });
    const c = await h.call("/api/orders/groups", "POST", { title: "x", members: ["engineer", "designer"], lead: "engineer" });
    expect(c.body.group.lead).toBe("engineer");
    expect((await h.call("/api/orders/groups", "POST", { title: "x", members: ["engineer"] })).body.error).toContain("at least 2 members");
    expect((await h.call("/api/orders/groups", "POST", { title: "x", members: ["engineer", "ghost"] })).body.error).toContain("ghost is not a role of the team");
    expect((await h.call("/api/orders/groups", "POST", { title: "x", members: ["engineer", "engineer"] })).body.error).toContain("listed twice");
    expect((await h.call("/api/orders/groups", "POST", { title: "x", members: ["engineer", "director"], lead: "designer" })).body.error).toContain("lead must be one");
    h.team.update("designer", { enabled: false });
    expect((await h.call("/api/orders/groups", "POST", { title: "x", members: ["engineer", "designer"] })).body.error).toContain("disabled");
    h.team.add({ role: "remote", title: "Remote", i18n: {}, agent: "david/space/engineer", summary: "", model: null, permission: "ask", enabled: true });
    expect((await h.call("/api/orders/groups", "POST", { title: "x", members: ["engineer", "remote"] })).body.error).toContain("runs on david");
    // Groups are listed apart from topics; a topic route does not take a group.
    const list = await h.call("/api/orders");
    expect(list.body.topics).toEqual([]);
    expect(list.body.groups.map((g: { title: string }) => g.title)).toEqual(["x", "Pages", "Launch"]);
    expect((await h.call("/api/orders/topics/1")).status).toBe(404);
    expect((await h.call("/api/orders", "POST", { text: "hi", topic: 1 })).body.error).toContain("is a group");
  });

  test("the person's message goes to the lead with no mention; the addressed members answer one after another, each given what was said", async () => {
    const h = harness();
    const g = (await h.call("/api/orders/groups", "POST", { title: "Launch", members: ["director", "engineer", "designer"] })).body.group;
    // No mention: the lead.
    const first = await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "what should the landing page say?" });
    expect(first.status).toBe(201);
    expect(first.body.turns).toEqual(["director"]);
    await h.settle();
    expect(h.turns.map((t) => t.agent)).toEqual(["space/director"]);
    expect(h.bodies[0]).toMatchObject({ path: "/api/agents/space/director/chat", interactive: true, noToken: true });
    expect(h.bodies[0]!.sessionId).toBeUndefined();
    expect(String(h.bodies[0]!.message)).toContain("▶ [Person] what should the landing page say?");
    expect((await h.call(`/api/orders/groups/${g.id}`)).body.group.state).toBe("working");
    h.turns[0]!.end("A short headline and one sentence.\n〔状态: done〕", "dir-sid");
    await h.settle();
    // Two names: in the order the message gives them, the second only once the first ended.
    const two = await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "@designer draw it, @engineer then build it" });
    expect(two.body.turns).toEqual(["designer", "engineer"]);
    await h.settle();
    expect(h.turns.map((t) => t.agent)).toEqual(["space/director", DESIGNER]);
    const show = await h.call(`/api/orders/groups/${g.id}`);
    expect(show.body.group.members.map((m: { role: string; status: string }) => `${m.role}:${m.status}`)).toEqual(["director:idle", "engineer:queued", "designer:working"]);
    // The designer is given the whole conversation so far (its first turn), with the Director's words and no status line; its team model and Full.
    const dm = String(h.bodies[1]!.message);
    expect(dm).toContain("[Person] what should the landing page say?");
    expect(dm).toContain("[Director] A short headline and one sentence.");
    expect(dm).not.toContain("状态");
    expect(dm).toContain("▶ [Person] @designer draw it");
    expect(h.bodies[1]).toMatchObject({ model: "claude/advanced", permissionMode: "bypassPermissions" });
    h.turns[1]!.end("Drawn: a blue hero.");
    await h.settle();
    // The engineer comes next, given only what it has not seen: here everything, its first turn; Edit sends acceptEdits.
    expect(h.turns.map((t) => t.agent)).toEqual(["space/director", DESIGNER, "space/engineer"]);
    expect(h.bodies[2]).toMatchObject({ permissionMode: "acceptEdits" });
    expect(String(h.bodies[2]!.message)).toContain("[Designer] Drawn: a blue hero.");
    h.turns[2]!.end("Built.");
    await h.settle();
    // The Director's second turn goes on its session and is given only what was said since its last turn.
    await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "@director wrap up" });
    await h.settle();
    expect(h.bodies[3]!.sessionId).toBe("dir-sid");
    const again = String(h.bodies[3]!.message);
    expect(again).not.toContain("what should the landing page say?");
    expect(again).toContain("[Designer] Drawn: a blue hero.");
    expect(again).toContain("[App Engineer] Built.");
    expect(again).toContain("▶ [Person] @director wrap up");
    h.turns[3]!.end("All done.");
    await h.settle();
    const end = await h.call(`/api/orders/groups/${g.id}`);
    expect(end.body.messages.map((m: { speaker: string; text: string; status: string }) => `${m.speaker}:${m.status}:${m.text}`)).toEqual([
      "person:said:what should the landing page say?",
      "director:done:A short headline and one sentence.",
      "person:said:@designer draw it, @engineer then build it",
      "designer:done:Drawn: a blue hero.",
      "engineer:done:Built.",
      "person:said:@director wrap up",
      "director:done:All done.",
    ]);
    expect(end.body.group).toMatchObject({ state: "done", summary: "Director: All done.", messages: 7 });
    expect(h.events.filter((e) => e.name === "order.state").every((e) => e.data.kind === "group")).toBe(true);
  });

  test("in a Space from before its new name, @工程师 still finds the Engineer, unless another member has that name", async () => {
    const db = new Database(":memory:");
    new TeamStore(db);
    db.exec("ALTER TABLE team_members DROP COLUMN former");
    db.exec(`UPDATE team_members SET title = 'Engineer', i18n = '{"zh":{"title":"工程师"}}' WHERE role = 'engineer'`);
    const h = harness({ db });
    const g = (await h.call("/api/orders/groups", "POST", { title: "Fix", members: ["director", "engineer", "designer"] })).body.group;
    await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "@工程师 看一下" });
    await h.settle();
    expect(h.turns.map((t) => t.agent)).toEqual(["space/engineer"]);
    h.turns[0]!.end("好了");
    await h.settle();
    h.team.update("designer", { i18n: { zh: { title: "工程师" } } });
    await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "@工程师 再看一下" });
    await h.settle();
    expect(h.turns.map((t) => t.agent)).toEqual(["space/engineer", DESIGNER]);
  });

  test("a reply that starts a line with @member hands over; a mention mid-sentence does not", async () => {
    const h = harness();
    const g = (await h.call("/api/orders/groups", "POST", { title: "Fix", members: ["director", "engineer"] })).body.group;
    await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "the build is red" });
    await h.settle();
    h.turns[0]!.end("I will ask the engineer.\n@engineer please look at the build log");
    await h.settle();
    expect(h.turns.map((t) => t.agent)).toEqual(["space/director", "space/engineer"]);
    expect(String(h.bodies[1]!.message)).toContain("▶ [Director] I will ask the engineer.");
    expect(String(h.bodies[1]!.message)).toContain("Director handed over to you");
    h.turns[1]!.end("Fixed it; told @director about it in passing.");
    await h.settle();
    expect(h.turns).toHaveLength(2);
    expect((await h.call(`/api/orders/groups/${g.id}`)).body.group.state).toBe("done");
  });

  test(`at most ${MAX_AGENT_TURNS} hand-overs in a row without the person: the next is held, the group waits for the person, and the person's words go on`, async () => {
    const h = harness();
    const g = (await h.call("/api/orders/groups", "POST", { title: "Ping", members: ["director", "engineer"] })).body.group;
    await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "@director start" });
    await h.settle();
    for (let i = 0; i <= MAX_AGENT_TURNS; i++) {
      const last = h.turns.at(-1)!;
      last.end(last.agent === "space/director" ? "@engineer your turn" : "@director your turn");
      await h.settle();
    }
    // The person's turn, then four handed over; the fifth hand-over is held.
    expect(h.turns).toHaveLength(1 + MAX_AGENT_TURNS);
    const show = await h.call(`/api/orders/groups/${g.id}`);
    expect(show.body.group.state).toBe("needs-you");
    expect(show.body.messages.at(-1)).toMatchObject({ speaker: "space", status: "held", text: "engineer" });
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0]).toMatchObject({ title: "Waiting for you: Ping", url: `/#group=${g.id}` });
    expect(h.notes[0]!.text).toContain("Director handed over to App Engineer");
    expect([...h.toHandle]).toEqual([`orders:group:${g.id}`]);
    // The person writes: the count starts again, and the inbox has nothing to handle any more.
    await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "go on" });
    await h.settle();
    expect(h.turns).toHaveLength(2 + MAX_AGENT_TURNS);
    expect([...h.toHandle]).toEqual([]);
    h.turns.at(-1)!.end("@engineer one more");
    await h.settle();
    expect(h.turns).toHaveLength(3 + MAX_AGENT_TURNS);
  });

  test("an approval makes the member wait and the group need the person; stop stops the running turn and drops the queued ones", async () => {
    const h = harness();
    const g = (await h.call("/api/orders/groups", "POST", { title: "Ops", members: ["director", "engineer"] })).body.group;
    await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "@engineer clean up, @director then report" });
    await h.settle();
    h.turns[0]!.ask("ap1", "rm -rf build");
    await h.settle();
    let show = await h.call(`/api/orders/groups/${g.id}`);
    expect(show.body.group).toMatchObject({ state: "needs-you", asking: ["App Engineer: rm -rf build"] });
    expect(show.body.group.members.find((m: { role: string }) => m.role === "engineer")).toMatchObject({ status: "waiting", runId: expect.any(String) });
    expect(h.notes[0]!.text).toBe("App Engineer: rm -rf build");
    h.turns[0]!.answered("ap1");
    await h.settle();
    expect((await h.call(`/api/orders/groups/${g.id}`)).body.group.state).toBe("working");
    const stop = await h.call(`/api/orders/groups/${g.id}/stop`, "POST");
    expect(stop.body).toMatchObject({ ok: true, stopped: true, cancelled: 1 });
    await h.settle();
    expect(h.turns).toHaveLength(1);
    show = await h.call(`/api/orders/groups/${g.id}`);
    expect(show.body.messages.map((m: { speaker: string; status: string }) => `${m.speaker}:${m.status}`)).toEqual(["person:said", "engineer:stopped"]);
    expect(show.body.group.state).toBe("done");
  });

  test("a request that came while another waited is announced once that one is answered, unless it is answered soon too", async () => {
    const h = harness({ anotherWaitsMs: 20 });
    const g = (await h.call("/api/orders/groups", "POST", { title: "Ops", members: ["director", "engineer"] })).body.group;
    await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "@engineer clean up" });
    await h.settle();
    const [turn] = h.turns;
    const told = () => h.notes.map((n) => n.text);
    turn!.ask("one", "rm -rf build");
    turn!.ask("two", "git push");
    turn!.ask("three", "npm publish");
    await Bun.sleep(40);
    expect(told()).toEqual(["App Engineer: rm -rf build"]);
    turn!.answered("one");
    await Bun.sleep(40);
    expect(told()).toEqual(["App Engineer: rm -rf build", "App Engineer: git push"]);
    // Both in a row: nothing more to tell.
    turn!.answered("two");
    turn!.answered("three");
    await Bun.sleep(40);
    expect(told()).toHaveLength(2);
    expect(h.toHandle.size).toBe(0);
  });

  test("a topic's routes do not change a group", async () => {
    const h = harness();
    const g = (await h.call("/api/orders/groups", "POST", { title: "Launch", members: ["director", "engineer"] })).body.group;
    expect((await h.call(`/api/orders/topics/${g.id}`, "PATCH", { title: "Renamed", archived: true })).status).toBe(404);
    expect(h.store.topic(g.id)).toMatchObject({ title: "Launch", archived: false });
  });

  test("members and lead change; never fewer than two; a member taking its turn is not removed; archived takes no message", async () => {
    const h = harness();
    const g = (await h.call("/api/orders/groups", "POST", { title: "Team", members: ["director", "engineer"] })).body.group;
    let r = await h.call(`/api/orders/groups/${g.id}`, "PATCH", { add: ["designer"], lead: "designer", title: "Team two" });
    expect(r.body.group).toMatchObject({ title: "Team two", lead: "designer" });
    expect(r.body.group.members.map((m: { role: string }) => m.role)).toEqual(["director", "engineer", "designer"]);
    r = await h.call(`/api/orders/groups/${g.id}`, "PATCH", { remove: ["designer"] });
    // The lead left: the Director leads again.
    expect(r.body.group.lead).toBe("director");
    expect((await h.call(`/api/orders/groups/${g.id}`, "PATCH", { remove: ["engineer"] })).body.error).toContain("at least 2");
    expect((await h.call(`/api/orders/groups/${g.id}`, "PATCH", { add: ["engineer"] })).body.error).toContain("already");
    expect((await h.call(`/api/orders/groups/${g.id}`, "PATCH", { colour: "red" })).body.error).toContain("unknown field colour");
    await h.call(`/api/orders/groups/${g.id}`, "PATCH", { add: ["designer"] });
    await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "@engineer go, @designer after" });
    await h.settle();
    const busy = await h.call(`/api/orders/groups/${g.id}`, "PATCH", { remove: ["engineer"] });
    expect(busy.status).toBe(409);
    // A queued member removed: its turn is dropped.
    await h.call(`/api/orders/groups/${g.id}`, "PATCH", { remove: ["designer"] });
    h.turns[0]!.end("done");
    await h.settle();
    expect(h.turns).toHaveLength(1);
    await h.call(`/api/orders/groups/${g.id}`, "PATCH", { archived: true });
    expect((await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "hello" })).status).toBe(409);
    expect((await h.call("/api/orders/groups?archived=1")).body.groups.map((x: { id: number }) => x.id)).toEqual([g.id]);
  });

  test("what a member was not given comes with its next turn: said while it answered, or before a turn that did not start", async () => {
    const opts: Parameters<typeof harness>[0] = {};
    const h = harness(opts);
    const g = (await h.call("/api/orders/groups", "POST", { title: "Launch", members: ["director", "engineer", "designer"] })).body.group;
    const say = async (text: string) => {
      await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text });
      await h.settle();
    };
    await say("plan the launch");
    await say("@engineer keep it under 100 KB");
    h.turns[0]!.end("Planned.", "dir-sid");
    await h.settle();
    h.turns[1]!.end("Noted.");
    await h.settle();
    opts.busy = true;
    await say("@designer draw a red hero");
    opts.busy = false;
    await say("@designer try again");
    expect(String(h.bodies.at(-1)!.message)).toContain("[Person] @designer draw a red hero");
    h.turns.at(-1)!.end("Drawn.");
    await h.settle();
    await say("@director wrap up");
    const wrap = String(h.bodies.at(-1)!.message);
    expect(wrap).toContain("[Person] @engineer keep it under 100 KB");
    expect(wrap).not.toContain("plan the launch");
    expect(wrap).not.toContain("Planned.");
  });

  test("a repeated id answers the first message; a turn that cannot start is recorded and the next one is taken", async () => {
    const h = harness({ busy: true });
    const g = (await h.call("/api/orders/groups", "POST", { title: "Busy", members: ["director", "engineer"] })).body.group;
    const id = crypto.randomUUID();
    const a = await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "@all hi", id });
    const b = await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "@all hi", id });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.message.id).toBe(a.body.message.id);
    await h.settle();
    const show = await h.call(`/api/orders/groups/${g.id}`);
    expect(show.body.messages.map((m: { speaker: string; status: string }) => `${m.speaker}:${m.status}`)).toEqual(["person:said", "director:error", "engineer:error"]);
    expect(show.body.messages[1].error).toContain("has a turn running elsewhere");
    expect(show.body.group.state).toBe("failed");
  });

  test("after a restart a turn whose run did not live to its end is settled as failed; members' sessions stay pinned", async () => {
    const db = new Database(":memory:");
    const data = tempDir();
    const h = harness({ db, data });
    const g = (await h.call("/api/orders/groups", "POST", { title: "Restart", members: ["director", "engineer"] })).body.group;
    await h.call(`/api/orders/groups/${g.id}/messages`, "POST", { text: "@engineer long job" });
    await h.settle();
    h.turns[0]!.cb.onSession?.("eng-sid");
    // A new process: the registry marks the running row interrupted.
    const again = harness({ db, data, runs: new RunRegistry(db) });
    await again.settle();
    const show = await again.call(`/api/orders/groups/${g.id}`);
    expect(show.body.messages.at(-1)).toMatchObject({ speaker: "engineer", status: "error", error: "ai-space restarted during the turn" });
    expect(show.body.group.state).toBe("failed");
    // The session the turn reported before it died is kept, and pinned.
    expect(again.store.pinnedSessions("space/engineer")).toEqual(["eng-sid"]);
    expect(again.store.pinnedSessions()).toContain("eng-sid");
  });
});
