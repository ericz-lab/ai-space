import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunRegistry } from "../agents/runs.ts";
import { removeTemp } from "../testing.ts";
import { createDevelopRoutes } from "./api.ts";
import { DevelopService, type SessionView } from "./service.ts";
import { DevelopStatus } from "./status.ts";
import { DevelopStatusStore, DevelopStore } from "./store.ts";

/**
 * The sidebar's reads (docs/develop.md#routes): "Show archived" lists the archived sessions with the
 * others (`?archived=all`), `?archived=1` still lists only them, search finds archived sessions only
 * when asked, and the one read carries what each runtime's chat can do for the new-session dialog.
 */

describe("the sidebar's reads", () => {
  let root = "";
  let base = "";
  let server: ReturnType<typeof Bun.serve>;
  const db = new Database(":memory:");
  const runs = new RunRegistry(db);
  let develop: DevelopService;
  let status: DevelopStatus;
  const index: { sid: string; seq: number; role: "user" | "ai"; snippet: string }[] = [];

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "space-develop-sidebar-")));
    await mkdir(join(root, "shop"));
    const store = new DevelopStore(db);
    status = new DevelopStatus({ store, status: new DevelopStatusStore(db), runs, ledger: () => {}, budget: () => undefined, price: () => undefined, notify: async () => {}, title: async () => undefined });
    develop = new DevelopService({ store, runs, hooks: status, worktrees: { add: async () => Promise.reject(new Error("no worktrees here")), get: () => undefined, restore: async () => Promise.reject(new Error("no")) } });
    const runtimes = () => ({ claude: { kind: "claude-code", plan: true, effort: true, steer: true, fork: true, compact: true, aside: true }, codex: { kind: "codex", plan: true, effort: false, steer: true, fork: true, compact: true, aside: true } });
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createDevelopRoutes({ service: develop, status, runtimes, search: async () => index, heartbeatMs: 50 }) });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    server.stop(true);
    status.close();
    develop.close();
    await runs.shutdown(0);
    db.close();
    await removeTemp(root);
  });

  const call = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<T> => {
    const r = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    expect(r.status).toBeLessThan(300);
    return (await r.json()) as T;
  };

  test("archived sessions with the others, only them, or none; search finds them only when asked", async () => {
    const { project } = await call<{ project: { id: number } }>("POST", "/api/develop/projects", { path: join(root, "shop") });
    const kept = (await call<{ session: SessionView }>("POST", "/api/develop/sessions", { project: project.id, mode: "checkout", title: "Cart totals" })).session;
    const old = (await call<{ session: SessionView }>("POST", "/api/develop/sessions", { project: project.id, mode: "checkout", title: "Cart layout" })).session;
    await call("PATCH", `/api/develop/sessions/${old.id}`, { archived: true });
    const ids = async (q: string) => (await call<{ sessions: SessionView[] }>("GET", `/api/develop${q}`)).sessions.map((s) => [s.id, s.archived]);
    expect(await ids("")).toEqual([[kept.id, false]]);
    expect(await ids("?archived=1")).toEqual([[old.id, true]]);
    expect((await ids("?archived=all")).sort()).toEqual([[kept.id, false], [old.id, true]].sort());

    // By title: the archived one only with archived=1, marked.
    const hits = async (q: string) => (await call<{ hits: { session: number; archived: boolean }[] }>("GET", `/api/develop/search?q=${q}`)).hits;
    expect(await hits("cart")).toEqual([expect.objectContaining({ session: kept.id, archived: false })]);
    expect((await hits("cart&archived=1")).map((h) => [h.session, h.archived]).sort()).toEqual([[kept.id, false], [old.id, true]].sort());

    // By what was said: the transcript index's hit of an archived session's conversation, the same way.
    develop.sessionStarted(old.id, "sid-old");
    index.push({ sid: "sid-old", seq: 3, role: "user", snippet: "the checkout button" });
    expect(await hits("button")).toEqual([]);
    expect(await hits("button&archived=1")).toEqual([expect.objectContaining({ session: old.id, archived: true })]);
  });

  test("the one read names what each runtime's chat can do, for the new-session dialog", async () => {
    const d = await call<{ runtimes: Record<string, { effort: boolean; plan: boolean }> }>("GET", "/api/develop");
    expect(d.runtimes.codex).toMatchObject({ effort: false, plan: true });
    expect(d.runtimes.claude).toMatchObject({ effort: true });
  });

  test("a new session takes the dialog's model, effort and permission", async () => {
    const { projects } = await call<{ projects: { id: number }[] }>("GET", "/api/develop/projects");
    const { session } = await call<{ session: SessionView }>("POST", "/api/develop/sessions", { project: projects[0]!.id, mode: "checkout", model: "codex/advanced", permission: "edit" });
    expect([session.model, session.effort, session.permission]).toEqual(["codex/advanced", null, "edit"]);
  });
});
