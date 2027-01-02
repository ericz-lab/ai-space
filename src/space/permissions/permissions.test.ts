import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { PersonAsk } from "../agents/runs.ts";
import { TeamStore } from "../team/store.ts";
import { createPeerPermissionRoutes, createPermissionRoutes } from "./api.ts";
import { PermissionService } from "./service.ts";
import { PermissionStore } from "./store.ts";
import type { PermissionsView, PolicyRow, PolicySubject, Scope } from "./types.ts";

/** Permissions (docs/permissions.md): the store beside the team, the lookup, a turn's question and the routes. */

const DIRECTOR = "space/director", ENGINEER = "space/engineer", FIXER = "space/ui-fixer";
const agent = (ref: string): Scope => ({ kind: "agent", ref });
const app = (ref: string): Scope => ({ kind: "app", ref });
const SPACE: Scope = { kind: "space", ref: "" };

const SUBJECTS: PolicySubject[] = [
  { scope: agent(DIRECTOR), title: "Director", icon: "/director.svg" },
  { scope: agent(ENGINEER), title: "Engineer", icon: "/engineer.svg" },
  { scope: agent(FIXER), title: "Fix Engineer", icon: "/fixer.svg" },
  { scope: agent("notes/librarian"), title: "Librarian", icon: "📚" },
  { scope: app("notes"), title: "Notes", icon: "📒" },
  { scope: { kind: "project", ref: "7" }, title: "site", icon: null },
];

function setup(db = new Database(":memory:")) {
  const team = new TeamStore(db);
  const store = new PermissionStore(db, (a) => team.byAgent(a)?.permission);
  const asks: { runId: string; ask: PersonAsk; answer: (d: "allow" | "deny") => void }[] = [];
  const running = new Set(["r1"]);
  const service = new PermissionService({
    store,
    team,
    subjects: async () => SUBJECTS,
    machines: () => ["david"],
    runs: { askPerson: (runId, ask) => new Promise((answer) => asks.push({ runId, ask, answer })), running: () => [...running].map((id) => ({ id })) },
    now: () => Date.UTC(2026, 11, 18),
    waitMs: 20,
  });
  const exception = async (scope: Scope): Promise<PolicyRow | undefined> => (await service.view()).exceptions.find((e) => e.scope.kind === scope.kind && e.scope.ref === scope.ref);
  return { db, team, store, service, asks, running, exception };
}

describe("the lookup", () => {
  test("a new Space: ask first, and only the members whose team level differs are exceptions", async () => {
    const { service } = setup();
    const v = await service.view();
    expect(v.space).toEqual({ level: "ask", children: "allow", apps: "ask", machines: "ask", from: { level: SPACE, children: SPACE, apps: SPACE, machines: SPACE } });
    expect(v.exceptions.map((e) => [e.scope.ref, e.policy, e.changed])).toEqual([
      [ENGINEER, { level: "edit", children: null, apps: null, machines: null }, null],
      [FIXER, { level: "full", children: null, apps: "allow", machines: null }, null],
    ]);
    expect(v.choices.map((c) => c.scope.ref)).toEqual([DIRECTOR, "notes/librarian", "notes", "7"]);
    expect(v.machines).toEqual(["david"]);
  });

  test("each value comes from the nearest scope that sets it: the agent, its app, the project, the Space", () => {
    const { service } = setup();
    service.set(SPACE, { level: "edit", machines: "off" });
    service.set(app("notes"), { level: "plan", children: "ask" });
    service.set({ kind: "project", ref: "7" }, { machines: "allow", children: "off" });
    service.set(agent("notes/librarian"), { apps: "off" });
    expect(service.resolve({ agent: "notes/librarian", project: 7 })).toEqual({
      level: "plan", children: "ask", apps: "off", machines: "allow",
      from: { level: app("notes"), children: app("notes"), apps: agent("notes/librarian"), machines: { kind: "project", ref: "7" } },
    });
    // An app's own assistant, which no list names, goes with its app; ai-space's agents have no app.
    expect(service.resolve({ agent: "notes/assistant" }).level).toBe("plan");
    expect(service.resolve({ agent: "space/assistant" })).toMatchObject({ level: "edit", machines: "off" });
    // A peer's agent is not this Space's app of the same name.
    expect(service.resolve({ agent: "notes/david/x" }).level).toBe("edit");
  });

  test("a removed app's permissions go with it: one of its name later starts as any app", () => {
    const { service, store, team } = setup();
    team.add({ role: "archivist", title: "Archivist", i18n: {}, agent: "notes/librarian", summary: "", model: null, permission: "full", enabled: true });
    service.set(app("notes"), { level: "full", apps: "allow" });
    service.set(agent("notes/assistant"), { level: "full", machines: "allow" });
    service.set(agent("notes/librarian"), { apps: "allow" });
    // Not the app's: another app's, and those of the machine of the same name.
    service.set(app("notes-2"), { level: "edit" });
    service.set(agent("notes/david/x"), { apps: "allow" });
    const kept = store.all().filter((p) => p.scope.ref === "notes-2" || p.scope.ref === "notes/david/x" || p.scope.ref.startsWith("space/"));
    service.forget("notes");
    expect(store.all()).toEqual(kept);
    for (const name of ["notes/librarian", "notes/assistant"]) expect(service.resolve({ agent: name })).toMatchObject({ level: "ask", apps: "ask", machines: "ask" });
    expect(service.appLevel("notes")).toBeNull();
    expect(team.get("archivist")!.permission).toBe("ask");
    expect(team.byAgent(ENGINEER)!.permission).toBe("edit");
  });

  test("nulls take an exception away", async () => {
    const { service, exception } = setup();
    service.set(app("notes"), { level: "full", apps: "allow" });
    expect(await exception(app("notes"))).toMatchObject({ title: "Notes", icon: "📒", changed: { at: "2026-12-18T00:00:00.000Z", by: "settings" }, resolved: { level: "full", from: { level: app("notes") } } });
    service.set(app("notes"), { level: null, children: null, apps: null, machines: null });
    expect(await exception(app("notes"))).toBeUndefined();
    expect(service.resolve({ agent: "notes/librarian" }).level).toBe("ask");
  });
});

describe("a team member's level", () => {
  test("is its team row's: written there, and what the team is given later wins", async () => {
    const { team, service, exception } = setup();
    service.set(agent(ENGINEER), { level: "full" });
    expect(team.get("engineer")!.permission).toBe("full");
    team.update("engineer", { permission: "ask" });
    expect(service.resolve({ agent: ENGINEER }).level).toBe("ask");
    expect(await exception(agent(ENGINEER))).toBeUndefined();
  });

  test("plan, which the team cannot say, is kept here while the team still has its nearest", () => {
    const { team, service } = setup();
    service.set(agent(ENGINEER), { level: "plan" });
    expect(team.get("engineer")!.permission).toBe("ask");
    expect(service.resolve({ agent: ENGINEER }).level).toBe("plan");
    team.update("engineer", { permission: "edit" });
    expect(service.resolve({ agent: ENGINEER }).level).toBe("edit");
  });

  test("a member that goes with the Space follows it, its team row too; the Director does from the start", async () => {
    const { team, service, exception } = setup();
    service.set(SPACE, { level: "edit" });
    expect(team.director().permission).toBe("edit");
    expect(service.resolve({ agent: DIRECTOR }).from.level).toEqual(SPACE);
    expect(await exception(agent(DIRECTOR))).toBeUndefined();

    service.set(agent(ENGINEER), { level: null });
    service.set(SPACE, { level: "plan" });
    expect(team.get("engineer")!.permission).toBe("ask");
    expect(service.resolve({ agent: ENGINEER }).level).toBe("plan");
    // A level the team gave is its own also while the Space happens to have the same.
    service.set(SPACE, { level: "full" });
    expect((await exception(agent(FIXER)))!.policy).toMatchObject({ level: "full", apps: "allow" });
    service.set(SPACE, { level: "plan" });
    // Set in the team again, it no longer follows.
    team.update("director", { permission: "full" });
    service.set(SPACE, { level: "ask" });
    expect(team.director().permission).toBe("full");
    expect((await exception(agent(DIRECTOR)))!.policy.level).toBe("full");
  });

  test("a restart keeps what was taken away: the first rows are written once", async () => {
    const { db, service } = setup();
    service.set(agent(FIXER), { level: null, apps: null });
    const again = setup(db);
    expect(await again.exception(agent(FIXER))).toBeUndefined();
    expect(again.service.resolve({ agent: FIXER }).apps).toBe("ask");
  });

  test("a Director whose level was changed before does not start to follow", () => {
    const db = new Database(":memory:");
    new TeamStore(db).update("director", { permission: "full" });
    const { team, service } = setup(db);
    service.set(SPACE, { level: "edit" });
    expect(team.director().permission).toBe("full");
  });
});

test("a turn an app starts is held to a level the person set, and left alone where nobody set one", () => {
  const { service } = setup();
  expect(service.clip("notes/librarian", "bypassPermissions")).toBe("bypassPermissions");
  service.set(app("notes"), { apps: "off" });
  expect(service.clip("notes/librarian", "bypassPermissions")).toBe("bypassPermissions");
  service.set(SPACE, { level: "edit" });
  expect(service.clip("notes/librarian", "bypassPermissions")).toBe("acceptEdits");
  expect(service.clip("notes/librarian", "acceptEdits")).toBe("acceptEdits");
  expect(service.clip("notes/librarian", undefined)).toBeUndefined();
  service.set(agent("notes/librarian"), { level: "ask" });
  expect(service.clip("notes/librarian", "acceptEdits")).toBeUndefined();
  service.set(agent("notes/librarian"), { level: "plan" });
  expect(service.clip("notes/librarian", undefined)).toBe("plan");
});

test("a member held to the level the person gave it, or gave up for the Space's", () => {
  const { service } = setup();
  // As ai-space came: "Fix this" runs with Full.
  expect(service.clip(FIXER, "bypassPermissions")).toBe("bypassPermissions");
  service.set(agent(FIXER), { level: "edit" });
  expect(service.clip(FIXER, "bypassPermissions")).toBe("acceptEdits");
  service.set(agent(FIXER), { level: null });
  expect(service.clip(FIXER, "bypassPermissions")).toBeUndefined();
  // The team row says ask, the nearest it has to plan.
  service.set(agent(ENGINEER), { level: "plan" });
  expect(service.clip(ENGINEER, undefined)).toBe("plan");
});

describe("a switch in a running turn", () => {
  const run = { agent: "notes/librarian", runId: "r1" };
  const ask = { title: "Install Notes" };

  test("allow and off need nobody", async () => {
    const { service, asks } = setup();
    service.set(app("notes"), { apps: "allow", machines: "off" });
    expect(await service.allow(run, "apps", ask)).toEqual({ ok: true });
    expect(await service.allow(run, "machines", ask)).toMatchObject({ ok: false, reason: "off", error: expect.stringContaining("work on other machines") });
    expect(asks).toHaveLength(0);
  });

  test("ask waits for the person; each yes is for one go", async () => {
    const { service, asks } = setup();
    const first = service.allow(run, "apps", ask);
    asks[0]!.answer("allow");
    expect(await first).toEqual({ ok: true });
    const second = service.allow(run, "apps", ask);
    expect(asks).toHaveLength(2);
    asks[1]!.answer("deny");
    expect(await second).toMatchObject({ ok: false, reason: "denied" });
  });

  test("a slow answer: the command is told to run again, waits on the same question, and takes an answer given meanwhile", async () => {
    const { service, asks, running } = setup();
    const zh = { title: "安装 Notes" };
    // It is told that this is no refusal, the words the person sees, and not to go around them.
    for (const words of ["Run the same command again", "not a no", ask.title, zh.title, "Do not make something else"]) {
      expect(await service.allow(run, "apps", { ...ask, zh })).toMatchObject({ ok: false, reason: "waiting", error: expect.stringContaining(words) });
    }
    expect(await service.allow(run, "apps", ask)).toMatchObject({ ok: false, reason: "waiting" });
    expect(asks).toHaveLength(1);
    asks[0]!.answer("allow");
    expect(await service.allow(run, "apps", ask)).toEqual({ ok: true });
    // A yes to one thing is not a yes to another of the same title: a package file is not the catalog's app.
    void service.allow(run, "apps", { ...ask, detail: "From the app catalog" });
    asks[1]!.answer("allow");
    expect(await service.allow(run, "apps", { ...ask, detail: "notes 0.2.0, from a package file" })).toMatchObject({ ok: false, reason: "waiting" });
    expect(asks).toHaveLength(3);
    // Not another turn's: a question of a turn that ended is forgotten.
    void service.allow({ ...run, runId: "r0" }, "apps", ask);
    running.delete("r1");
    void service.allow(run, "apps", ask);
    expect(asks).toHaveLength(5);
  });

  test("a command that was cut off does nothing with the answer, and leaves it to the next run", async () => {
    const { service, asks } = setup();
    const cut = new AbortController();
    const first = service.allow(run, "apps", ask, cut.signal);
    cut.abort();
    asks[0]!.answer("allow");
    expect(await first).toMatchObject({ ok: false, reason: "waiting" });
    expect(await service.allow(run, "apps", ask)).toEqual({ ok: true });
    expect(asks).toHaveLength(1);
  });

  test("a yes to making something covers what the same turn does to it, and nothing else", async () => {
    const { service, asks, running } = setup();
    const made = service.allow(run, "apps", { ...ask, makes: "water" });
    asks[0]!.answer("allow");
    expect(await made).toEqual({ ok: true });
    expect(await service.allow(run, "apps", { title: "Install Water", made: "water" })).toEqual({ ok: true });
    expect(asks).toHaveLength(1);
    // Another app, another switch, another turn, and the same turn once it has ended all ask.
    void service.allow(run, "apps", { title: "Install Notes", made: "notes" });
    void service.allow(run, "machines", { title: "Install Water", made: "water" });
    void service.allow({ ...run, runId: "r0" }, "apps", { title: "Install Water", made: "water" });
    running.delete("r1");
    void service.allow(run, "apps", { title: "Install Water", made: "water" });
    expect(asks).toHaveLength(5);
  });

  test("a no to making something covers nothing", async () => {
    const { service, asks } = setup();
    const made = service.allow(run, "apps", { ...ask, makes: "water" });
    asks[0]!.answer("deny");
    expect(await made).toMatchObject({ reason: "denied" });
    void service.allow(run, "apps", { title: "Install Water", made: "water" });
    expect(asks).toHaveLength(2);
  });

  test("always sets that agent's switch, and only its", async () => {
    const { service, asks, exception } = setup();
    void service.allow(run, "apps", ask);
    asks[0]!.ask.always!();
    expect(await exception(agent("notes/librarian"))).toMatchObject({ policy: { level: null, apps: "allow" }, changed: { by: "answer" } });
    expect(service.resolve({ agent: "notes/other" }).apps).toBe("ask");
  });
});

describe("the routes", () => {
  const call = async (routes: ReturnType<typeof createPermissionRoutes>, method: "GET" | "PUT", path: string, body?: unknown) => {
    const url = new URL(path, "http://x");
    const r = await routes[url.pathname]![method]!(Object.assign(new Request(url, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), { params: {} }));
    return { status: r.status, body: (await r.json()) as PermissionsView & { error?: string; resolved?: unknown } };
  };

  test("the owner reads, sets and resolves; a misspelt field or an unknown scope changes nothing", async () => {
    const { service } = setup();
    const routes = createPermissionRoutes({ service, callerApp: async () => null });
    const put = (scope: unknown, policy: unknown) => call(routes, "PUT", "/api/permissions", { scope, policy });
    expect((await put(app("notes"), { apps: "off" })).body.exceptions.find((e) => e.scope.kind === "app")).toMatchObject({ policy: { apps: "off" } });
    expect((await put(SPACE, { level: "plan" })).body.space.level).toBe("plan");
    expect((await put(app("notes"), { app: "allow" })).status).toBe(400);
    expect((await put(app("notes"), { apps: "sometimes" })).status).toBe(400);
    expect((await put({ kind: "app" }, { apps: "off" })).status).toBe(400);
    expect((await put(app("gone"), { apps: "off" })).status).toBe(404);
    expect((await call(routes, "GET", "/api/permissions/resolve?agent=notes/librarian")).body.resolved).toMatchObject({ level: "plan", apps: "off" });
    expect((await call(routes, "GET", "/api/permissions/resolve")).status).toBe(400);
    expect((await call(routes, "GET", "/api/permissions/resolve?agent=a/b&project=x")).status).toBe(400);
  });

  test("a hub hears the level a conversation begins with here, and nothing else", async () => {
    const { service } = setup();
    service.set(SPACE, { level: "full" });
    const routes = createPeerPermissionRoutes(service);
    const ask = async (q: string) => routes["/api/permissions/resolve"]!.GET!(Object.assign(new Request(`http://x/api/peer/permissions/resolve${q}`), { params: {} }), undefined as never) as Promise<Response>;
    expect(await (await ask("?agent=space/developer&project=1")).json()).toEqual({ ok: true, resolved: { level: "full" } });
    expect((await ask("")).status).toBe(400);
    expect(Object.keys(routes)).toEqual(["/api/permissions/resolve"]);
  });

  test("an app's token and a turn's run token are refused", async () => {
    const { service } = setup();
    for (const caller of ["notes", ""]) {
      const routes = createPermissionRoutes({ service, callerApp: async () => caller });
      expect((await call(routes, "GET", "/api/permissions")).status).toBe(403);
      expect((await call(routes, "PUT", "/api/permissions", { scope: SPACE, policy: { level: "full" } })).status).toBe(403);
    }
    expect(service.resolve({ agent: "notes/librarian" }).level).toBe("ask");
  });
});
