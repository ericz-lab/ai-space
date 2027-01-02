import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadManifest } from "../manifest/manifest.ts";
import { LayoutStore } from "../panel/layout.ts";
import { DEFAULT_POLICY, type Level, type ResolvedPolicy, type SwitchValue } from "../permissions/types.ts";
import { AppRegistry } from "../panel/registry.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import type { ChatCallbacks, ChatTurn } from "../runtimes/types.ts";
import { TeamStore } from "../team/store.ts";
import { removeTemp } from "../testing.ts";
import { workspacePaths } from "../workspace.ts";
import { createAgentRoutes } from "./api.ts";
import { type ChildPermissions, MAX_RUNNING, childLevel, DEFAULT_RESOLVED } from "./children.ts";
import { DelegationStore } from "./delegation-store.ts";
import type { DelegationView } from "./delegation-view.ts";
import { createDelegationRoutes } from "./delegations-api.ts";
import { DelegationService, MAX_RESULT_TURNS } from "./delegations.ts";
import { RaceService, RaceStore } from "./races.ts";
import { RunTokens } from "./run-tokens.ts";
import { RunRegistry } from "./runs.ts";
import { SessionStore } from "./sessions.ts";
import type { TurnBody } from "./turn.ts";

/**
 * Children of any conversation (docs/orders.md#delegation), over the real chat route with a runtime
 * whose turns the test plays itself: what each agent says, and when its turn ends.
 */

/** One turn of an agent: how it was started, and the test's hands on it. */
class Turn {
  steered: string[] = [];
  /** False: a message added is taken by the runtime and not read by the agent. */
  reads = true;
  ended = false;
  readonly token: string | undefined;
  readonly mode: string | undefined;
  readonly message: string;
  readonly prompt: string;
  readonly tools: string[];
  /** Not the turn itself: a failing test prints what it compares, and the turn holds this process's environment. */
  constructor(readonly agent: string, readonly session: string, turn: ChatTurn, private readonly cb: ChatCallbacks) {
    this.token = turn.env?.SPACE_RUN_TOKEN;
    this.mode = turn.permissionMode;
    this.message = turn.message;
    this.prompt = turn.systemPrompt ?? "";
    this.tools = turn.allowedTools ?? [];
  }
  begin() {
    this.cb.onSession?.(this.session);
    this.cb.onEvent(JSON.stringify({ type: "system", subtype: "init", session_id: this.session }));
  }
  event(line: Record<string, unknown>) { this.cb.onEvent(JSON.stringify(line)); }
  end(reply = "", error: string | null = null) {
    if (this.ended) return;
    this.ended = true;
    if (reply) this.event({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
    this.cb.onFinish(error);
  }
}

let home = "";
let db: Database;
let registry: AppRegistry;
let runs: RunRegistry;
let tokens: RunTokens;
let team: TeamStore;
let store: DelegationStore;
let service: DelegationService;
let races: RaceService;
let server: ReturnType<typeof Bun.serve>;
let base = "";
let turns: Turn[] = [];
/** What the owner set: per agent, or for the Space. */
let policy: { level?: Level; children?: SwitchValue; machines?: SwitchValue; machinesFor?: string; agents?: Record<string, Level> } = {};
let asked: { runId: string; title: string; detail?: string; answer: (a: "allow" | "deny") => void }[] = [];
let held: number[] = [];
/** The conversation each held result came up to. */
let heldRoots: (string | null | undefined)[] = [];
const far: { path: string; body: (TurnBody & { delegated?: boolean }) | undefined }[] = [];

const permissions: ChildPermissions = {
  resolve: ({ agent }): ResolvedPolicy => {
    const own = policy.agents?.[agent];
    return { ...DEFAULT_POLICY, ...(policy.level ? { level: policy.level } : {}), ...(own ? { level: own } : {}), ...(policy.children ? { children: policy.children } : {}), ...(policy.machines ? { machines: policy.machines } : {}), from: { ...DEFAULT_RESOLVED.from, ...(own ? { level: { kind: "agent" as const, ref: agent } } : {}), ...(policy.machinesFor === agent ? { machines: { kind: "agent" as const, ref: agent } } : {}) } };
  },
  askPerson: (runId, ask) => new Promise((answer) => asked.push({ runId, ...ask, answer })),
};

/** The machine `box`: lists `notes/assistant` and keeps every run going. */
const machines = {
  access: (name: string) => (name === "box" ? { ok: true as const } : { ok: false as const, reason: "unlisted" as const, error: `${name} is not a peer` }),
  hasAgent: (_: string, agent: string) => agent === "notes/assistant" || agent === "space/director",
  request: async (_: string, path: string, init?: RequestInit) => {
    far.push({ path, body: typeof init?.body === "string" ? (JSON.parse(init.body) as TurnBody) : undefined });
    if (path.endsWith("/chat")) return new Response("", { headers: { "x-run-id": "far-1" } });
    return new Response(new ReadableStream({ start() {} }));
  },
};

const runtimes = new RuntimeRegistry({ default: "claude", runtimes: [{ name: "claude", kind: "claude-code", bin: ["true"], chatArgs: [] }] });
runtimes.get("claude")!.chat = (turn, cb) => {
  const t = new Turn(String(turn.env?.SPACE_AGENT_ID), turn.sessionId ?? crypto.randomUUID(), turn, cb);
  turns.push(t);
  queueMicrotask(() => t.begin());
  return { kill: () => t.end("", null), steer: async ({ message }) => {
    t.steered.push(message);
    if (t.reads) t.event({ type: "steer", text: message });
  } };
};

function serve(withPermissions: boolean): void {
  db = new Database(":memory:");
  runs = new RunRegistry(db, { killGraceMs: 50 });
  tokens = new RunTokens(runs);
  team = new TeamStore(db);
  store = new DelegationStore(db);
  const routes = createAgentRoutes({ ws: workspacePaths(home), registry, layout: new LayoutStore(db), sessions: new SessionStore(db), runtimes, runs, runTokens: tokens, mayDelegate: (at) => service.mayStart(at), apiUrl: "http://127.0.0.1:1", teamRoster: () => team.list(), teamModel: (a) => team.byAgent(a)?.model });
  const chat = (routes["/api/agents/:app/:agent/chat"] as { POST: (r: Request & { params: Record<string, string> }) => Promise<Response> }).POST;
  service = new DelegationService({
    store, team, runs, chat, machines,
    agentExists: (id) => id.startsWith("space/") || ["notes/assistant", "todo/assistant"].includes(id),
    agentTitle: (id) => (id === "notes/assistant" ? "Notes" : undefined),
    ...(withPermissions ? { permissions } : {}),
    log: () => {},
  });
  races = new RaceService({ store: new RaceStore(db), delegations: service, delegationStore: store, modelOptions: () => [{ value: "claude/advanced" }, { value: "claude/intermediate" }, { value: "claude/basic" }], log: () => {} });
  service.onHeld((d) => (held.push(d.id), heldRoots.push(d.root?.session)));
  service.start();
  races.start();
  server?.stop(true);
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 1, routes: { ...routes, ...createDelegationRoutes({ service, races, tokens, owner: async () => undefined }) } as never });
  base = `http://127.0.0.1:${server.port}`;
}

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "space-children-")));
  registry = new AppRegistry();
  for (const app of ["notes", "todo"]) {
    const dir = join(workspacePaths(home).apps, app);
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "space.yaml"), `name: ${app}\ntitle: ${app}\ndescription: An app.\nagents:\n  - { name: assistant, tools: [Read] }\n`);
    await registry.set(await loadManifest(dir));
  }
});
beforeEach(() => {
  turns = [];
  policy = {};
  asked = [];
  held = [];
  heldRoots = [];
  far.length = 0;
  serve(true);
});
afterAll(async () => {
  service.stop();
  server.stop(true);
  await removeTemp(home);
});

const until = async (cond: () => boolean) => {
  const end = Date.now() + 4000;
  while (!cond() && Date.now() < end) await Bun.sleep(2);
  expect(cond()).toBe(true);
};
/** The person's message to an agent. */
const says = async (agent: string, body: Partial<TurnBody> = {}): Promise<Turn> => {
  const before = turns.length;
  const r = await fetch(`${base}/api/agents/${agent}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "go", interactive: true, ...body }) });
  expect(r.status).toBe(200);
  void r.body?.cancel();
  await until(() => turns.length > before);
  await Bun.sleep(2);
  return turns[before]!;
};
type Answer = { status: number; ok: boolean; delegation: DelegationView; error?: string; reason?: string; children?: number };
const api = async (t: Turn | null, method: string, path: string, body?: unknown): Promise<Answer> => {
  const r = await fetch(`${base}/api/delegations${path}`, { method, headers: { "content-type": "application/json", ...(t ? { authorization: `Bearer ${t.token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, ...((await r.json()) as Omit<Answer, "status">) };
};
const start = (t: Turn, to: string, more: Record<string, unknown> = {}) => api(t, "POST", "", { to, brief: "Goal: x", ...more });
/** A child that started: its record and its turn. */
const child = async (t: Turn, to: string, more: Record<string, unknown> = {}) => {
  const r = await start(t, to, more);
  expect([r.status, r.error]).toEqual([201, undefined]);
  await until(() => turns.some((x) => x.message.startsWith(`〔Delegation #${r.delegation.id} `)));
  return { id: r.delegation.id, d: r.delegation, turn: turns.find((x) => x.message.startsWith(`〔Delegation #${r.delegation.id} `))! };
};
const view = (id: number) => service.view(id)!;

describe("what a conversation may start", () => {
  test("an app's agent starts another app's agent by its id, and hears its result in its own conversation", async () => {
    const parent = await says("notes/assistant");
    const c = await child(parent, "todo/assistant");
    expect(c.d).toMatchObject({ from: { agent: "notes/assistant", session: parent.session }, to: { agent: "todo/assistant", role: "agent", title: "todo/assistant", machine: "" }, state: "running" });
    expect(c.turn.message).toStartWith("〔Delegation #1 · from notes/assistant〕");
    parent.end("handed over");
    c.turn.end("all done");
    await until(() => turns.length === 3);
    const back = turns[2]!;
    expect([back.agent, back.session]).toEqual(["notes/assistant", parent.session]);
    expect(back.message).toStartWith("〔Delegation #1 · agent · done〕");
    expect(back.message).toContain("tell the person what was done");
    expect(back.message).toEndWith("all done");
    // It goes on with the same agent by its id.
    await child(back, "todo/assistant", { continue: c.id });
    expect(turns.at(-1)!.session).toBe(c.turn.session);
  });

  test("not itself, nobody unknown, and none of the agents that work behind their own button", async () => {
    const t = await says("notes/assistant");
    const refused = async (to: string) => {
      const r = await start(t, to);
      return [r.status, r.reason];
    };
    expect(await refused("notes/assistant")).toEqual([400, "self"]);
    expect(await refused("notes/nobody")).toEqual([403, "not-member"]);
    expect(await refused("nobody")).toEqual([403, "not-member"]);
    for (const to of ["space/director", "director", "space/ui-fixer", "space/developer", "space/page-editor", "box/space/director"]) expect([to, ...(await refused(to))]).toEqual([to, 403, "not-member"]);
    expect(await refused("a/b/c/d")).toEqual([400, undefined]);
    expect(turns).toHaveLength(1);
  });

  test("a child may start one more level, and that one no further; its prompt says so by leaving the command out", async () => {
    const a = await says("space/assistant");
    const b = await child(a, "engineer");
    const c = await child(b.turn, "notes/assistant");
    expect(view(c.id)).toMatchObject({ parent: b.id, root: { agent: "space/assistant", session: a.session } });
    expect(view(b.id).parent).toBeUndefined();
    expect(await start(c.turn, "todo/assistant")).toMatchObject({ status: 403, reason: "depth" });
    const told = (t: Turn) => [t.prompt.includes("space delegate start <role or agent>"), t.tools.includes("Bash(space delegate:*)")];
    expect([a, b.turn, c.turn].map(told)).toEqual([[true, true], [true, true], [false, false]]);
    // Every one of them may show the person a dashboard, a component or a widget of its own, and is told so once.
    for (const t of [a, b.turn, c.turn]) {
      expect(["`space component`", "`space widget create`"].map((c) => t.prompt.split(c).length)).toEqual([2, 2]);
      expect(t.tools).toContain("Bash(space widget:*)");
    }
    // The person writes to that last one directly: it is still two levels down.
    c.turn.end("ok");
    const again = await says("notes/assistant", { sessionId: c.turn.session });
    expect((await start(again, "todo/assistant")).reason).toBe("depth");
  });

  test(`at most ${MAX_RUNNING} run under the conversation the person opened, whoever started them; a race takes its places whole`, async () => {
    const a = await says("space/assistant");
    const b = await child(a, "engineer");
    const few = await Promise.all(Array.from({ length: MAX_RUNNING }, (_, i) => start(i % 2 ? a : b.turn, "notes/assistant")));
    expect(few.filter((r) => r.status === 201)).toHaveLength(MAX_RUNNING - 1);
    expect(few.find((r) => r.status !== 201)).toMatchObject({ status: 409, reason: "too-many" });
    const one = few.find((r) => r.status === 201)!.delegation;
    turns.find((t) => t.message.startsWith(`〔Delegation #${one.id} `))!.end("done");
    await until(() => view(one.id).state === "done");
    const race = await api(a, "POST", "/races", { to: "engineer", models: ["claude/advanced", "claude/basic"], brief: "x" });
    expect(race).toMatchObject({ status: 409, reason: "too-many" });
    expect(store.recent().filter((d) => d.raceId !== null)).toEqual([]);
    expect((await start(a, "notes/assistant")).status).toBe(201);
  });

  test("a race between agents that are not on the team, held at the same limits", async () => {
    const a = await says("space/assistant");
    const r = await fetch(`${base}/api/delegations/races`, { method: "POST", headers: { authorization: `Bearer ${a.token}` }, body: JSON.stringify({ to: "notes/assistant", models: ["claude/advanced", "claude/basic"], brief: "x" }) });
    expect(r.status).toBe(201);
    await until(() => turns.length === 3);
    a.end();
    turns[1]!.end("one");
    turns[2]!.end("two");
    await until(() => turns.length === 4);
    expect(turns[3]!.message).toContain("space delegate start notes/assistant --continue <delegation>");
  });
});

describe("a race of a delegate that was stopped", () => {
  test("its results wait for the person under the conversation all of it started from", async () => {
    const a = await says("space/assistant");
    const b = await child(a, "engineer");
    const n = turns.length;
    expect((await api(b.turn, "POST", "/races", { to: "notes/assistant", models: ["claude/advanced", "claude/basic"], brief: "x" })).status).toBe(201);
    await until(() => turns.length === n + 2);
    expect(await api(a, "POST", `/${b.id}/stop`)).toMatchObject({ stopped: true, children: 2 });
    await until(() => view(b.id).state === "stopped");
    for (const t of turns.slice(n)) t.end("done");
    await until(() => heldRoots.length === 1);
    expect(heldRoots).toEqual([a.session]);
    expect(turns).toHaveLength(n + 2);
  });
});

describe("another machine", () => {
  test("an agent there by <machine>/<app>/<agent>, told it is a child, with no conversations of its own to start", async () => {
    policy.machines = "allow";
    const a = await says("space/assistant");
    const r = await start(a, "box/notes/assistant");
    expect(r.delegation).toMatchObject({ to: { agent: "notes/assistant", machine: "box", role: "agent" }, permission: "ask" });
    expect(far[0]).toMatchObject({ body: { delegated: true, interactive: true } });
    expect((await start(a, "box/todo/assistant")).status).toBe(409);
    expect((await start(a, "attic/notes/assistant")).status).toBe(409);
    // What such a start is here, on the machine that was asked.
    const here = await says("notes/assistant", { delegated: true });
    expect(here.token).toBeUndefined();
    expect(here.prompt).not.toContain("space delegate start");
    // Nobody presses the answers a delegate offers; the person's own conversation has them.
    expect(here.prompt).not.toContain("[[choices:");
    expect(a.prompt).toContain("[[choices:");
  });

  test("the switch: off refuses, ask waits for the person", async () => {
    const a = await says("space/assistant");
    policy.machines = "off";
    expect(await start(a, "box/notes/assistant")).toMatchObject({ status: 403, reason: "machines-off", error: expect.stringContaining("work on another machine") });
    policy.machines = "ask";
    const waiting = start(a, "box/notes/assistant");
    await until(() => asked.length === 1);
    expect(asked[0]).toMatchObject({ title: "Start box/notes/assistant on box?", detail: "Goal: x" });
    asked[0]!.answer("allow");
    expect((await waiting).status).toBe(201);
  });
});

describe("the Director's member on another machine", () => {
  test("was put on the team by the owner: only an ask set for the Director itself asks", async () => {
    team.add({ role: "far", title: "Far", agent: "box/notes/assistant", summary: "", i18n: {}, model: null, permission: "ask", enabled: true });
    const d = await says("space/director");
    policy.machines = "ask";
    expect((await start(d, "far")).status).toBe(201);
    policy.machinesFor = "space/director";
    const waiting = start(d, "far");
    await until(() => asked.length === 1);
    expect(asked[0]!.title).toBe("Start Far on box?");
    asked[0]!.answer("allow");
    expect((await waiting).status).toBe(201);
  });
});

describe("the switch for children", () => {
  test("off: refused, and the agent is not told of the command", async () => {
    policy.children = "off";
    const a = await says("space/assistant");
    expect(a.prompt).not.toContain("space delegate start");
    expect(await start(a, "engineer")).toMatchObject({ status: 403, reason: "children-off", error: "the person's settings do not let space/assistant start other conversations; do the work here, or tell the person what you would hand over" });
  });

  test("ask: nothing starts before the answer, past the server's idle limit; the same start asked again joins it; a no is a refusal", async () => {
    policy.children = "ask";
    const a = await says("space/assistant");
    const first = start(a, "engineer");
    await until(() => asked.length === 1);
    expect(asked[0]).toMatchObject({ runId: runs.running()[0]!.id, title: "Start App Engineer?" });
    const again = start(a, "engineer");
    // The server ends a silent connection after a second or so here.
    await Bun.sleep(2600);
    expect([asked.length, turns.length]).toEqual([1, 1]);
    asked[0]!.answer("allow");
    const [x, y] = await Promise.all([first, again]);
    expect([x.status, y.status, x.delegation.id === y.delegation.id]).toEqual([201, 201, true]);
    const no = start(a, "notes/assistant");
    await until(() => asked.length === 2);
    asked[1]!.answer("deny");
    expect(await no).toMatchObject({ status: 403, reason: "denied" });
    // An answer after the turn ended starts nothing.
    const late = start(a, "notes/assistant");
    await until(() => asked.length === 3);
    a.end();
    asked[2]!.answer("allow");
    expect(await late).toMatchObject({ status: 409, reason: "ended" });
    expect(turns).toHaveLength(2);
  });

  test("a race asks once for all its racers", async () => {
    policy.children = "ask";
    const a = await says("space/assistant");
    const race = api(a, "POST", "/races", { to: "engineer", models: ["claude/advanced", "claude/basic"], brief: "x" });
    await until(() => asked.length === 1);
    expect(asked[0]!.title).toBe("Race App Engineer on 2 models?");
    asked[0]!.answer("allow");
    expect((await race).status).toBe(201);
    expect(asked).toHaveLength(1);
  });

  test("without the settings: children start, another machine does not", async () => {
    serve(false);
    const a = await says("space/assistant");
    expect((await start(a, "engineer")).status).toBe(201);
    expect(await start(a, "box/notes/assistant")).toMatchObject({ status: 403, reason: "machines-off" });
  });
});

describe("the child's permission", () => {
  const target = (permission: "ask" | "edit" | "full" | null) => ({ member: { role: "x", title: "X", agent: "a/b", model: null, permission: permission ?? "ask" }, team: permission !== null, where: { machine: "", agent: "a/b" } }) as const;
  const resolved = (level: Level, kind: "space" | "agent" = "space"): ResolvedPolicy => ({ ...DEFAULT_RESOLVED, level, from: { ...DEFAULT_RESOLVED.from, level: { kind, ref: "" } } });

  test("is never wider than its parent's, except that the Director gives a member the owner's row", () => {
    const from = (agent: string, level: Level) => ({ agent, level });
    const cases: [Level, Level][] = [
      [childLevel({ caller: from("a/x", "ask"), plan: false, target: target("full"), resolved: resolved("full") }), "ask"],
      [childLevel({ caller: from("a/x", "full"), plan: false, target: target("edit"), resolved: resolved("ask") }), "edit"],
      [childLevel({ caller: from("a/x", "full"), plan: false, target: target("full"), resolved: resolved("ask", "agent") }), "ask"],
      [childLevel({ caller: from("a/x", "full"), plan: false, target: target(null), resolved: resolved("edit") }), "edit"],
      [childLevel({ caller: from("a/x", "edit"), plan: false, target: target(null), resolved: resolved("full") }), "edit"],
      [childLevel({ caller: from("a/x", "plan"), plan: false, target: target("full"), resolved: resolved("full") }), "plan"],
      [childLevel({ caller: from("space/director", "ask"), plan: false, directorRow: "ask", target: target("edit"), resolved: resolved("ask") }), "edit"],
      [childLevel({ caller: from("space/director", "ask"), plan: false, directorRow: "ask", target: target("ask"), resolved: resolved("plan", "agent") }), "plan"],
      [childLevel({ caller: from("space/director", "full"), plan: false, directorRow: "full", target: target("ask"), resolved: resolved("ask") }), "full"],
      [childLevel({ caller: from("space/director", "ask"), plan: false, directorRow: "ask", target: target(null), resolved: resolved("full") }), "ask"],
      [childLevel({ caller: from("space/director", "full"), plan: true, directorRow: "full", target: target("full"), resolved: resolved("full") }), "plan"],
    ];
    for (const [got, want] of cases) expect(got).toBe(want);
  });

  test("a turn in Edit gives a grandchild no more than Edit, and its result comes back to a turn in Edit", async () => {
    policy.level = "full";
    const a = await says("space/assistant", { permissionMode: "acceptEdits" });
    const b = await child(a, "engineer");
    const c = await child(b.turn, "notes/assistant");
    expect([b.turn.mode, c.turn.mode, view(c.id).permission]).toEqual(["acceptEdits", "acceptEdits", "edit"]);
    a.end();
    c.turn.end("c");
    await until(() => b.turn.steered.length === 1);
    b.turn.end("b");
    await until(() => turns.length === 4);
    expect([turns[3]!.agent, turns[3]!.mode]).toEqual(["space/assistant", "acceptEdits"]);
  });
});

describe("a child's child", () => {
  test("a delegate whose turn ends first waits: the result starts its next turn, and it ends with that one's reply", async () => {
    const a = await says("space/assistant");
    const b = await child(a, "engineer");
    const c = await child(b.turn, "notes/assistant");
    a.end();
    b.turn.end("started the notes part; waiting");
    await Bun.sleep(5);
    expect([view(b.id).state, turns.length]).toEqual(["running", 3]);
    expect((await api(null, "GET", `/${b.id}`)).delegation.endedAt).toBeNull();
    // What the grandchild waits on shows on the one that started it, and under the whole conversation.
    c.turn.event({ type: "approval_request", id: "q1", title: "Run rm?" });
    expect(view(b.id).asking).toEqual(["Notes: Run rm?"]);
    expect(service.activity(a.session)).toMatchObject({ running: true, waiting: true, asking: ["Notes: Run rm?"] });
    expect(service.waitingRuns(a.session)).toEqual([{ run: view(c.id).to.runId!, who: "Notes" }]);
    c.turn.event({ type: "approval_resolved", id: "q1" });
    c.turn.end("notes done");
    await until(() => turns.length === 4);
    const back = turns[3]!;
    expect([back.agent, back.session, back.token]).toEqual(["space/engineer", b.turn.session, b.turn.token]);
    expect(back.message).toContain("report what was done and what is left in your final reply");
    expect(tokens.resolve(back.token!)).toMatchObject({ delegation: b.id });
    back.end("both parts done");
    await until(() => turns.length === 5);
    expect(view(b.id)).toMatchObject({ state: "done", delivered: "turn" });
    expect([turns[4]!.agent, turns[4]!.session]).toEqual(["space/assistant", a.session]);
    expect(turns[4]!.message).toEndWith("both parts done");
  });

  test("a result added to the delegate's running turn: it ends once, when that turn does", async () => {
    const a = await says("space/assistant");
    const b = await child(a, "engineer");
    const c = await child(b.turn, "notes/assistant");
    c.turn.end("c done");
    await until(() => b.turn.steered.length === 1);
    expect(view(b.id).state).toBe("running");
    b.turn.end("b done");
    await until(() => a.steered.length === 1);
    expect(a.steered[0]).toContain("b done");
    expect(turns).toHaveLength(3);
  });

  test("a result a running turn took and never read is not lost: a turn that failed gives it to the next, one the person stopped to the person", async () => {
    const a = await says("space/assistant");
    a.reads = false;
    const b = await child(a, "engineer");
    b.turn.end("b done");
    await until(() => a.steered.length === 1);
    expect(view(b.id).delivered).toBeNull();
    a.end("", "the runtime broke");
    await until(() => turns.length === 3);
    const next = turns[2]!;
    expect([next.agent, next.session]).toEqual(["space/assistant", a.session]);
    expect(next.message).toContain("b done");
    await until(() => view(b.id).delivered === "turn");

    next.reads = false;
    const c = await child(next, "notes/assistant");
    c.turn.end("c done");
    await until(() => next.steered.length === 1);
    runs.stop(runs.running().find((r) => r.agent === next.agent)!.id);
    await until(() => held.length === 1);
    expect([held, view(c.id).delivered, turns.length]).toEqual([[c.id], "held", 4]);
  });

  test("a delegate whose turn ends before it read a result goes on with it", async () => {
    const a = await says("space/assistant");
    const b = await child(a, "engineer");
    b.turn.reads = false;
    const c = await child(b.turn, "notes/assistant");
    c.turn.end("c done");
    await until(() => b.turn.steered.length === 1);
    b.turn.end("b so far");
    await until(() => turns.length === 4);
    expect([turns[3]!.agent, turns[3]!.message.includes("c done"), view(b.id).state]).toEqual(["space/engineer", true, "running"]);
    turns[3]!.end("b with c");
    await until(() => a.steered.length === 1);
    expect(a.steered[0]).toContain("b with c");
  });

  test("a stopped delegate leaves what it started running and says how many; their end waits for the person", async () => {
    const a = await says("space/assistant");
    const b = await child(a, "engineer");
    const c = await child(b.turn, "notes/assistant");
    b.turn.end("waiting");
    await Bun.sleep(5);
    expect(await api(a, "POST", `/${b.id}/steer`, { message: "also y" })).toMatchObject({ ok: false, reason: "unsupported" });
    expect(await api(a, "POST", `/${b.id}/stop`)).toMatchObject({ stopped: true, last: "waiting", children: 1 });
    expect([view(b.id).state, view(c.id).state]).toEqual(["stopped", "running"]);
    c.turn.end("c done");
    await until(() => held.length === 1);
    expect([held, view(c.id).delivered, turns.length]).toEqual([[c.id], "held", 3]);
    // The conversation the person opened can still read it; one beside it cannot.
    expect((await api(a, "GET", `/${c.id}`)).status).toBe(200);
    expect((await api(await says("todo/assistant"), "GET", `/${c.id}`)).status).toBe(403);
  });

  test("a delegate that failed names what it left behind", async () => {
    const a = await says("space/assistant");
    const b = await child(a, "engineer");
    const c = await child(b.turn, "notes/assistant");
    b.turn.end("", "the runtime broke");
    await until(() => a.steered.length === 1);
    expect(a.steered[0]).toContain(`It had started Delegation #${c.id} to Notes (running)`);
  });

  test("results past the limit of automatic turns: the delegate ends with its last reply, which says what it did not read", async () => {
    const a = await says("space/assistant");
    const b = await child(a, "engineer");
    const cs = [];
    for (let i = 0; i <= MAX_RESULT_TURNS - 1; i++) cs.push(await child(b.turn, "notes/assistant"));
    b.turn.end("waiting");
    let last = b.turn;
    for (const c of cs) {
      const n = turns.length;
      c.turn.end("part");
      await until(() => turns.length > n);
      last = turns.at(-1)!;
      if (c !== cs.at(-1)) last.end("noted");
    }
    const extra = await child(last, "todo/assistant");
    last.end("four parts in");
    await Bun.sleep(5);
    extra.turn.end("the fifth");
    await until(() => view(b.id).state === "done");
    expect(view(extra.id).delivered).toBe("held");
    await until(() => a.steered.length === 1);
    expect(a.steered[0]).toContain("four parts in");
    expect(a.steered[0]).toContain(`Not in this reply: the result of Delegation #${extra.id}`);
  });

  test("a session the runtime renames: the count, the parent and the way back follow it", async () => {
    const a = await says("space/assistant");
    const b = await child(a, "engineer");
    const c = await child(b.turn, "notes/assistant");
    store.renameSession("space/assistant", a.session, "a-new");
    store.renameSession("space/engineer", b.turn.session, "b-new");
    expect(view(c.id)).toMatchObject({ from: { session: "b-new" }, root: { session: "a-new" } });
    expect(view(b.id)).toMatchObject({ from: { session: "a-new" }, to: { session: "b-new" } });
    expect(store.runningUnder("space/assistant", "a-new")).toBe(2);
    expect(store.openSessions("space/engineer")).toEqual(["b-new"]);
  });
});

describe("a restart", () => {
  test("the deepest first: a delegate that waited goes on with its child's result, one that was cut off names it", async () => {
    const a = await says("space/assistant");
    const waits = await child(a, "engineer");
    const w = await child(waits.turn, "notes/assistant");
    const cut = await child(a, "todo/assistant");
    const x = await child(cut.turn, "notes/assistant");
    waits.turn.end("waiting");
    a.end();
    await Bun.sleep(5);
    // What a new process finds: every running run interrupted, nobody following.
    service.stop();
    const reopened = new RunRegistry(db, { killGraceMs: 50 });
    const n = turns.length;
    runs = reopened;
    const chat = createAgentRoutes({ ws: workspacePaths(home), registry, layout: new LayoutStore(db), sessions: new SessionStore(db), runtimes, runs, runTokens: new RunTokens(runs), apiUrl: "x" })["/api/agents/:app/:agent/chat"] as { POST: (r: Request & { params: Record<string, string> }) => Promise<Response> };
    service = new DelegationService({ store, team, runs, chat: chat.POST, agentExists: () => true, permissions, log: () => {} });
    service.onHeld((d) => held.push(d.id));
    service.start();
    expect([w, x, cut, waits].map((d) => view(d.id).state)).toEqual(["interrupted", "interrupted", "interrupted", "running"]);
    await until(() => turns.length === n + 2);
    const engineer = turns.slice(n).find((t) => t.agent === "space/engineer")!;
    expect(engineer.message).toContain(`〔Delegation #${w.id} · agent · interrupted〕`);
    const person = turns.slice(n).find((t) => t.agent === "space/assistant")!;
    expect(person.message).toContain(`It had started Delegation #${x.id} to Notes (interrupted)`);
    engineer.end("did it myself");
    await until(() => person.steered.length === 1);
    expect(person.steered[0]).toContain("did it myself");
    // Told of already: nobody is asked to look at it.
    expect([view(x.id).delivered, held]).toEqual(["held", []]);
  });
});
