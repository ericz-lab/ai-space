import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directorSystemPrompt, engineerSystemPrompt } from "../orders/prompt.ts";
import { OrdersStore } from "../orders/store.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import { fakeLiveBin } from "../runtimes/testing-live.ts";
import type { ChatCallbacks, ChatTurn, RuntimeAdapter } from "../runtimes/types.ts";
import { TeamStore } from "../team/store.ts";
import { removeTemp } from "../testing.ts";
import { workspacePaths } from "../workspace.ts";
import { raceWorktrees } from "../worktrees/race-stats.ts";
import { WorktreeService } from "../worktrees/service.ts";
import { WorktreeStore } from "../worktrees/store.ts";
import { createAgentRoutes } from "./api.ts";
import { parseResultHeader } from "./delegation-view.ts";
import { DelegationStore } from "./delegation-store.ts";
import { DelegationService } from "./delegations.ts";
import { RunTokens } from "./run-tokens.ts";
import { createDelegationRoutes } from "./delegations-api.ts";
import type { RaceView } from "./race-view.ts";
import { RaceService, RaceStore, laneWords, raceMessage } from "./races.ts";
import { RunRegistry } from "./runs.ts";
import { SessionStore } from "./sessions.ts";

/**
 * Races (docs/orders.md#race) on the real routes: a Director turn of the Claude Code stand-in starts
 * the race, its racers run on the stand-ins of Claude Code and Codex (runtimes/testing-live.ts), and
 * each racer's worktree is a real worktree of a real git repository in a temporary folder, made
 * under its delegation as `space worktree add` makes it.
 */

setDefaultTimeout(30_000);

let home = "";
let repo = "";
let db: Database;
let runs: RunRegistry;
let team: TeamStore;
let dstore: DelegationStore;
let delegations: DelegationService;
let rstore: RaceStore;
let races: RaceService;
let ordersStore: OrdersStore;
let tokens: RunTokens;
let sessions: SessionStore;
let worktrees: WorktreeService;
let chat: (r: Request & { params: Record<string, string> }) => Promise<Response>;
let server: ReturnType<typeof Bun.serve>;
let base = "";
const envs: { agent: string; runtime: string; session?: string; message: string; token?: string }[] = [];
const picks: { race: number; message: string }[] = [];
const held: number[] = [];
let unavailable = false;

const runtimes = new RuntimeRegistry({
  default: "claude",
  runtimes: [
    { name: "claude", kind: "claude-code", bin: fakeLiveBin("claude"), chatArgs: [] },
    { name: "codex", kind: "codex-cli", bin: fakeLiveBin("codex") },
    // A runtime whose binary is missing: its racer fails.
    { name: "broken", kind: "claude-code", bin: [join(tmpdir(), "no-such-runtime-bin")], chatArgs: [] },
  ],
});
for (const name of ["claude", "codex", "broken"]) {
  const rt = runtimes.get(name)!;
  const c = rt.chat.bind(rt);
  rt.chat = (turn: ChatTurn, cb) => {
    envs.push({ agent: String(turn.env?.SPACE_AGENT_ID), runtime: name, ...(turn.sessionId ? { session: turn.sessionId } : {}), message: turn.message, ...(turn.env?.SPACE_RUN_TOKEN ? { token: turn.env.SPACE_RUN_TOKEN } : {}) });
    return c(turn, cb);
  };
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out.trim();
}

const modelOptions = () => [...runtimes.tierOptions().filter((o) => o.capabilities.chat).map((o) => ({ value: o.value })), { value: "claude/offline", ...(unavailable ? { unavailable: "signed-out" } : {}) }];

function services(): { delegations: DelegationService; races: RaceService } {
  const d = new DelegationService({
    store: dstore,
    team,
    runs,
    chat,
    agentExists: (id) => ["space/director", "space/engineer"].includes(id),
    orders: {
      of: (session) => {
        const t = ordersStore.topicOfSession(session);
        return { topicId: t?.id ?? null, orderId: null, plan: false };
      },
      image: async () => undefined,
    },
    log: () => {},
  });
  const r = new RaceService({
    store: rstore,
    delegations: d,
    delegationStore: dstore,
    modelOptions,
    topicOf: (s) => ordersStore.topicOfSession(s)?.id ?? null,
    worktrees: (id) => raceWorktrees(worktrees.list({ delegationId: id, removed: true }).reverse()),
    personPicked: (race, message) => void picks.push({ race: race.id, message }),
    log: () => {},
  });
  d.onHeld((v) => held.push(v.id));
  return { delegations: d, races: r };
}

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "space-races-")));
  await mkdir(workspacePaths(home).apps, { recursive: true });
  repo = join(home, "code", "notes");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-q");
  await Bun.write(join(repo, "README.md"), "one\n");
  await git(repo, "add", "README.md");
  await git(repo, "commit", "-q", "-m", "first");
  db = new Database(":memory:");
  runs = new RunRegistry(db, { killGraceMs: 200 });
  sessions = new SessionStore(db);
  team = new TeamStore(db);
  tokens = new RunTokens(runs);
  ordersStore = new OrdersStore(db, { dataDir: join(home, "data") });
  worktrees = new WorktreeService({ store: new WorktreeStore(db), home, log: () => {} });
  const agentRoutes = createAgentRoutes({ ws: workspacePaths(home), registry: new AppRegistry(), layout: new LayoutStore(db), sessions, runtimes, runs, runTokens: tokens, apiUrl: "http://127.0.0.1:1", teamRoster: () => team.list(), teamModel: (a) => team.byAgent(a)?.model });
  const route = (agentRoutes["/api/agents/:app/:agent/chat"] as { POST: (r: Request & { params: Record<string, string> }) => Promise<Response> }).POST;
  // Every chat request's trigger, to count the result-triggered turns.
  chat = async (req) => {
    const trigger = (req as { spaceTrigger?: string }).spaceTrigger;
    const res = await route(req);
    if (trigger) envs.push({ agent: "trigger", runtime: "", message: trigger });
    return res;
  };
  dstore = new DelegationStore(db);
  rstore = new RaceStore(db);
  ({ delegations, races } = services());
  delegations.start();
  races.start();
  const routes = { ...agentRoutes, ...createDelegationRoutes({ service: delegations, races, tokens, owner: async (req) => (req.headers.get("x-app") ? Response.json({ ok: false, error: "not the owner" }, { status: 403 }) : undefined) }) };
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: routes as never });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  delegations.stop();
  server.stop(true);
  await runtimes.closeLive();
  await removeTemp(home);
});

const until = async (cond: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await Bun.sleep(10);
  expect(cond()).toBe(true);
};
const call = (token: string | null, method: string, path: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

/** A topic and a running Director turn on its session (it waits, so its token lives); its token. */
async function director(): Promise<{ runId: string; token: string; session: string; topic: number }> {
  const session = `dir-${crypto.randomUUID()}`;
  const topic = ordersStore.addTopic("Make the save button work");
  ordersStore.patchTopic(topic.id, { sessionId: session });
  const r = await call(null, "POST", "/api/agents/space/director/chat", { message: "wait", sessionId: session, interactive: true });
  const runId = r.headers.get("x-run-id")!;
  void r.body?.cancel();
  await until(() => runs.get(runId)?.sid === session);
  return { runId, token: envs.find((e) => e.session === session)!.token!, session, topic: topic.id };
}

const startRace = async (token: string, body: Record<string, unknown>) => {
  const r = await call(token, "POST", "/api/delegations/races", body);
  return { status: r.status, body: (await r.json()) as { ok: boolean; race: RaceView; error?: string; reason?: string } };
};

/** What a racer does in its worktree: `space worktree add` under its delegation, a file changed and committed. */
async function work(delegationId: number, topicId: number, name: string, files: Record<string, string>): Promise<void> {
  const { worktree } = await worktrees.add({ repo, name }, { topicId, delegationId, agent: "space/engineer" });
  for (const [file, text] of Object.entries(files)) {
    await mkdir(join(worktree.path, file, ".."), { recursive: true });
    await Bun.write(join(worktree.path, file), text);
  }
  await git(worktree.path, "add", "-A");
  await git(worktree.path, "commit", "-q", "-m", "racer's change");
}

/** End a waiting racer's turn: the stand-in answers a steered message and ends. */
const finishRacer = async (runId: string, text: string) => {
  await runs.steer(runId, { message: text });
  await until(() => runs.get(runId)?.status !== "running");
};

const raceTurns = () => envs.filter((e) => e.agent === "space/director" && e.message.startsWith("〔Race #"));

describe("starting a race", () => {
  test("the models are checked before anything starts: two or three, distinct, offered and able to run; a member elsewhere is refused", async () => {
    const d = await director();
    const before = dstore.recent().length;
    for (const [models, reason] of [[["claude/advanced"], "bad-models"], [["claude/advanced", "codex/advanced", "claude/basic", "codex/basic"], "bad-models"], [["claude/advanced", "claude/advanced"], "bad-models"], [["claude/advanced", "gpt/huge"], "bad-models"], ["claude/advanced", "bad-models"]] as const) {
      const r = await startRace(d.token, { to: "engineer", models, brief: "x" });
      expect(r.status).toBe(400);
      expect(r.body.reason).toBe(reason);
    }
    unavailable = true;
    const off = await startRace(d.token, { to: "engineer", models: ["claude/advanced", "claude/offline"], brief: "x" });
    unavailable = false;
    expect(off.status).toBe(409);
    expect(off.body.reason).toBe("model-unavailable");
    expect(off.body.error).toContain("signed-out");
    team.add({ role: "remote", title: "Remote", i18n: {}, agent: "peer1/space/engineer", summary: "", model: null, permission: "edit", enabled: true });
    const remote = await startRace(d.token, { to: "remote", models: ["claude/advanced", "codex/advanced"], brief: "x" });
    team.remove("remote");
    expect(remote.status).toBe(400);
    expect(remote.body.reason).toBe("other-machine");
    expect((await startRace(d.token, { to: "engineer", models: ["claude/advanced", "codex/advanced"], brief: "  " })).status).toBe(400);
    // Nothing was recorded or started.
    expect(dstore.recent().length).toBe(before);
    expect(rstore.recent().length).toBe(0);
    runs.stop(d.runId);
  });

  test("a delegate's token and an app cannot race; the owner cannot start one", async () => {
    expect((await call(null, "POST", "/api/delegations/races", { to: "engineer", models: ["claude/advanced", "codex/advanced"], brief: "x" })).status).toBe(403);
    expect((await call("srt_ended", "POST", "/api/delegations/races", {})).status).toBe(401);
  });
});

describe("a race of two", () => {
  let d: Awaited<ReturnType<typeof director>>;
  let race: RaceView;

  test("one delegation per model, each told its lane and the worktree name, the brief last; one race per topic", async () => {
    d = await director();
    const r = await startRace(d.token, { to: "engineer", models: "claude/advanced, codex/advanced", brief: "Goal: save works\nwait" });
    expect(r.status).toBe(201);
    race = r.body.race;
    expect(race).toMatchObject({ label: `Race #${race.id}`, state: "running", models: ["claude/advanced", "codex/advanced"], topicId: d.topic, to: { role: "engineer", agent: "space/engineer" } });
    expect(race.racers.map((x) => [x.lane, x.model, x.delegation.state, x.worktreeName])).toEqual([
      [1, "claude/advanced", "running", `race-${race.id}-1`],
      [2, "codex/advanced", "running", `race-${race.id}-2`],
    ]);
    for (const x of race.racers) {
      const turn = envs.find((e) => e.agent === "space/engineer" && e.message.startsWith(`〔Delegation #${x.delegation.id} `))!;
      expect(turn.runtime).toBe(x.model.split("/")[0]!);
      expect(turn.message.split("\n")[0]).toBe(`〔Delegation #${x.delegation.id} · from the Director · Race #${race.id}, racer ${x.lane} of 2 on ${x.model}〕`);
      expect(turn.message).toContain(laneWords(race.id, x.lane, 2, race.models));
      expect(turn.message).toContain(`--name race-${race.id}-${x.lane}`);
      expect(turn.message).toContain("do NOT push, open a pull request");
      expect(turn.message.endsWith("Goal: save works\nwait")).toBe(true);
      // The racer's delegation says it races; the record keeps the brief as given.
      const v = delegations.view(x.delegation.id)!;
      expect(v.race).toEqual({ id: race.id, lane: x.lane, of: 2, model: x.model });
      expect(v.notes[0]!.text).toBe("Goal: save works\nwait");
    }
    const again = await startRace(d.token, { to: "engineer", models: ["claude/advanced", "codex/advanced"], brief: "x" });
    expect(again.status).toBe(409);
    expect(again.body.reason).toBe("race-running");
  });

  test("the results are held until every racer ended, then come back as one message with each racer's model, state, report, worktree and diff stat", async () => {
    const [a, b] = race.racers as [RaceView["racers"][0], RaceView["racers"][0]];
    await work(a.delegation.id, d.topic, a.worktreeName, { "src/save.ts": "export const save = 1;\n", "README.md": "one\ntwo\n" });
    await work(b.delegation.id, d.topic, b.worktreeName, { "src/save.ts": "export const save = 2;\nexport const undo = 0;\n" });
    // The Director's turn ends: the results will start a turn of their own.
    runs.stop(d.runId);
    await until(() => runs.get(d.runId)?.status !== "running");
    const turnsBefore = raceTurns().length;
    await finishRacer(a.delegation.runId!, "saved with a temp file");
    await delegations.idle();
    // One racer ended: nothing delivered yet.
    expect(raceTurns().length).toBe(turnsBefore);
    expect((await races.read(null, race.id)).state).toBe("running");
    await finishRacer(b.delegation.runId!, "saved in place");
    await until(() => raceTurns().length === turnsBefore + 1);
    await delegations.idle();
    const message = raceTurns().at(-1)!.message;
    expect(parseResultHeader(message)).toEqual({ id: race.id, role: "engineer", state: "ended", race: true });
    expect(message).toContain("2 of 2 racers done");
    expect(message).toContain(`── Racer 1 · Delegation #${a.delegation.id} · claude/advanced · done`);
    expect(message).toContain(`── Racer 2 · Delegation #${b.delegation.id} · codex/advanced · done`);
    expect(message).toMatch(new RegExp(`branch race-${race.id}-1\\) at .*: 2 files, \\+2 −0 \\(README\\.md \\+1 −0, src/save\\.ts \\+1 −0\\)`));
    expect(message).toMatch(new RegExp(`branch race-${race.id}-2\\) at .*: 1 file, \\+2 −0`));
    expect(message).toContain("heard: saved with a temp file");
    expect(message).toContain("heard: saved in place");
    expect(message).toContain(`space delegate race pick ${race.id} <delegation>`);
    // One result-triggered turn for the race, none per racer.
    expect(envs.filter((e) => e.agent === "trigger" && e.message === "delegation").length).toBe(1);
    const v = await races.read(null, race.id);
    expect(v).toMatchObject({ state: "ended", delivered: "turn" });
    expect(v.racers.map((x) => x.worktrees[0]!.stat!.files)).toEqual([2, 1]);
    expect(v.racers[1]!.worktrees[0]!.stat!.paths).toEqual([{ path: "src/save.ts", status: "added", additions: 2, deletions: 0 }]);
    expect(dstore.ofRace(race.id).map((x) => x.delivered)).toEqual(["race", "race"]);
  });

  test("pick: a racer of the race, by its delegator or the person; the losers' worktrees are listed, never removed", async () => {
    const [a, b] = race.racers as [RaceView["racers"][0], RaceView["racers"][0]];
    expect((await call(null, "POST", `/api/delegations/races/${race.id}/pick`, { delegation: 99_999 })).status).toBe(400);
    const r = await call(null, "POST", `/api/delegations/races/${race.id}/pick`, { delegation: `#${b.delegation.id}` });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { race: RaceView; winner: RaceView["racers"][0]; losers: RaceView["racers"] };
    expect(body.race.picked).toMatchObject({ delegation: b.delegation.id, by: "person" });
    expect(body.winner.delegation.id).toBe(b.delegation.id);
    expect(body.losers.map((x) => x.delegation.id)).toEqual([a.delegation.id]);
    expect(body.losers[0]!.worktrees[0]!.removed).toBe(false);
    expect(await Bun.file(join(body.losers[0]!.worktrees[0]!.path, "src/save.ts")).exists()).toBe(true);
    // The person's pick is told to the topic, naming how to continue and the others' worktrees.
    expect(picks.at(-1)!.race).toBe(race.id);
    expect(picks.at(-1)!.message).toContain(`space delegate start engineer --continue ${b.delegation.id}`);
    expect(picks.at(-1)!.message).toContain(`${a.delegation.label} (claude/advanced): worktree #${body.losers[0]!.worktrees[0]!.id}`);
  });

  test("the race and its racers on the routes: listed for the owner and in the session; the static path is not an id", async () => {
    const list = (await (await call(null, "GET", `/api/delegations/races?session=${d.session}`)).json()) as { races: RaceView[] };
    expect(list.races.map((x) => x.id)).toEqual([race.id]);
    const one = (await (await call(null, "GET", `/api/delegations/races/${race.id}`)).json()) as { race: RaceView };
    expect(one.race.racers).toHaveLength(2);
    const ds = (await (await call(null, "GET", `/api/delegations?session=${d.session}`)).json()) as { delegations: { race?: { id: number } }[] };
    expect(ds.delegations.map((x) => x.race?.id)).toEqual([race.id, race.id]);
    expect((await call(null, "GET", "/api/delegations/races/999")).status).toBe(404);
  });
});

describe("racers that fail, stop and restart", () => {
  test("a racer whose runtime fails ends that racer, not the race; the message names it", async () => {
    const d = await director();
    const r = await startRace(d.token, { to: "engineer", models: ["claude/advanced", "broken/advanced"], brief: "wait" });
    expect(r.status).toBe(201);
    const [ok, bad] = r.body.race.racers as [RaceView["racers"][0], RaceView["racers"][0]];
    await until(() => dstore.get(bad.delegation.id)!.state === "error");
    expect((await races.read(null, r.body.race.id)).state).toBe("running");
    const before = raceTurns().length;
    await finishRacer(ok.delegation.runId!, "done here");
    // The Director's turn still runs: the results are added to it.
    await until(() => rstore.get(r.body.race.id)!.delivered !== null);
    expect(rstore.get(r.body.race.id)!.delivered).toBe("steered");
    expect(raceTurns().length).toBe(before);
    runs.stop(d.runId);
  });

  test("stopped by its delegator: every racer stops, the answer has what each said, nothing is delivered", async () => {
    const d = await director();
    const r = await startRace(d.token, { to: "engineer", models: ["claude/advanced", "codex/advanced"], brief: "wait" });
    const id = r.body.race.id;
    const stop = await call(d.token, "POST", `/api/delegations/races/${id}/stop`);
    const body = (await stop.json()) as { stopped: boolean; racers: { id: number; stopped: boolean }[] };
    expect(body.stopped).toBe(true);
    expect(body.racers.every((x) => x.stopped)).toBe(true);
    await until(() => dstore.ofRace(id).every((x) => x.state === "stopped"));
    await delegations.idle();
    expect(rstore.get(id)).toMatchObject({ state: "stopped", stoppedBy: "delegator", delivered: "skipped" });
    // A pick works once every racer has ended.
    expect((await call(d.token, "POST", `/api/delegations/races/${id}/pick`, { delegation: r.body.race.racers[0]!.delegation.id })).status).toBe(200);
    runs.stop(d.runId);
  });

  test("stopped by the person: the results come back as one message saying so; a pick waits for the end", async () => {
    const d = await director();
    const r = await startRace(d.token, { to: "engineer", models: ["claude/advanced", "codex/advanced"], brief: "wait" });
    const id = r.body.race.id;
    expect((await call(null, "POST", `/api/delegations/races/${id}/pick`, { delegation: r.body.race.racers[0]!.delegation.id })).status).toBe(409);
    runs.stop(d.runId);
    await until(() => runs.get(d.runId)?.status !== "running");
    const before = raceTurns().length;
    await call(null, "POST", `/api/delegations/races/${id}/stop`);
    await until(() => raceTurns().length === before + 1);
    expect(raceTurns().at(-1)!.message).toStartWith(`〔Race #${id} · engineer · stopped〕\nRace #${id} to App Engineer was stopped by the person`);
  });

  test("a race follows its delegator's session when the runtime renames it", () => {
    const from = `dir-${crypto.randomUUID()}`;
    const race = rstore.create({ fromAgent: "space/director", fromSession: from, fromRun: null, topicId: null, toAgent: "space/engineer", toRole: "engineer", toTitle: "Engineer", models: ["claude/advanced", "codex/advanced"], brief: "x" });
    const renames = { chat: (_turn: ChatTurn, cb: ChatCallbacks) => {
      cb.onSession?.(`${from}-new`);
      cb.onFinish(null);
      return { kill: () => {} };
    }, name: "fake", kind: "claude-code", capabilities: { chat: true } } as unknown as RuntimeAdapter;
    runs.start({ agent: "space/director", runtime: renames, turn: { message: "go on", images: [], sessionId: from, interactive: true, cwd: home } });
    expect(rstore.get(race.id)!.fromSession).toBe(`${from}-new`);
    rstore.patch(race.id, { state: "ended", delivered: "skipped" });
  });

  test("a restart in the middle: racers whose turns did not live end interrupted, the race delivers once", async () => {
    const d = await director();
    runs.stop(d.runId);
    await until(() => runs.get(d.runId)?.status !== "running");
    const race = rstore.create({ fromAgent: "space/director", fromSession: d.session, fromRun: d.runId, topicId: d.topic, toAgent: "space/engineer", toRole: "engineer", toTitle: "Engineer", models: ["claude/advanced", "codex/advanced"], brief: "x" });
    rstore.patch(race.id, { state: "running" });
    for (const model of race.models) {
      const x = dstore.create({ fromAgent: "space/director", fromSession: d.session, fromRun: d.runId, toAgent: "space/engineer", toRole: "engineer", toTitle: "Engineer", permission: "edit", orderId: null, continued: null, raceId: race.id, model }, "x");
      dstore.patch(x.id, { runId: `gone-${x.id}` });
    }
    const before = raceTurns().length;
    const again = services();
    again.delegations.start();
    again.races.start();
    await until(() => raceTurns().length === before + 1);
    await again.delegations.idle();
    expect(dstore.ofRace(race.id).map((x) => x.state)).toEqual(["interrupted", "interrupted"]);
    expect(raceTurns().at(-1)!.message).toContain("0 of 2 racers done");
    // A second restart delivers nothing more.
    const third = services();
    third.delegations.start();
    third.races.start();
    await third.delegations.idle();
    expect(raceTurns().length).toBe(before + 1);
    again.delegations.stop();
    third.delegations.stop();
  });

  test("stopped by the person while its racers start: the one being started is stopped too, and no other starts", async () => {
    const d = await director();
    const real = delegations.begin.bind(delegations);
    let begun = 0;
    const gate = Promise.withResolvers<void>();
    delegations.begin = async (...a) => {
      if (++begun === 2) await gate.promise;
      return real(...a);
    };
    try {
      const starting = startRace(d.token, { to: "engineer", models: ["claude/advanced", "codex/advanced"], brief: "wait" });
      await until(() => begun === 2);
      const id = rstore.recent().reduce((n, r) => Math.max(n, r.id), 0);
      expect((await call(null, "POST", `/api/delegations/races/${id}/stop`)).status).toBe(200);
      gate.resolve();
      await starting;
      await until(() => dstore.ofRace(id).every((x) => x.state !== "running" && x.state !== "waiting"));
      expect(rstore.get(id)).toMatchObject({ state: "stopped", stoppedBy: "person" });
      expect(dstore.ofRace(id)).toHaveLength(2);
    } finally {
      delegations.begin = real;
      runs.stop(d.runId);
    }
  });
});

describe("the message", () => {
  test("each report is cut so three fit an order; a racer without a worktree says so", () => {
    const racer = (lane: number) => ({ lane, model: `m/${lane}`, delegation: { id: lane, label: `Delegation #${lane}`, state: "done" as const, runId: null, session: null, asking: [], permission: "edit" as const }, report: "x".repeat(9_000), worktreeName: `race-1-${lane}`, worktrees: [] });
    const v: RaceView = { id: 1, label: "Race #1", from: { agent: "space/director", session: "s" }, topicId: null, to: { agent: "space/engineer", role: "engineer", title: "Engineer" }, models: ["m/1", "m/2", "m/3"], state: "ended", brief: "b", createdAt: "", endedAt: null, stoppedBy: null, delivered: null, picked: null, racers: [racer(1), racer(2), racer(3)] };
    const m = raceMessage(v);
    expect(m.length).toBeLessThan(19_000);
    expect(m).toContain("No worktree recorded (it was to make race-1-2 with space worktree add).");
  });
});

describe("the prompts", () => {
  test("the Director races only when asked, and concludes with a pick; the Engineer's lane wins while it races", () => {
    const p = directorSystemPrompt("/ws");
    expect(p).toContain("Race only when the person asks for it or said to compare models");
    expect(p).toContain("space delegate race pick <race> <delegation>");
    expect(p).toContain("never remove them yourself");
    expect(engineerSystemPrompt("/ws")).toContain("The lane wins over rules 2, 5, 6 and 7");
  });
});
