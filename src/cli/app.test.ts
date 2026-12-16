import { afterAll, beforeAll, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../space/testing.ts";
import { ensureWorkspace } from "../space/workspace.ts";
import { answers, before, goldenFile } from "./testing-golden.ts";

// `space app`'s own verbs (catalog, package and new have files of their own): transcripts in
// __golden__/app.txt.
const g = goldenFile(import.meta.path);

const app = (over: Record<string, unknown> = {}) => ({
  id: "notes",
  name: "notes",
  title: "Notes",
  description: "plain notes",
  url: "https://notes.ai-space.example",
  repo: "https://github.com/someone/notes",
  status: "active",
  manifestOnly: false,
  hidden: false,
  service: { port: 4101, health: "ok" },
  agents: [{ name: "editor", title: "Editor" }, { name: "filer", title: "Filer" }],
  widgets: [{ name: "today", title: "Today", kind: "list" }],
  ...over,
});
const ok = (body: unknown) => ({ status: 200, body });
const notFound = { status: 404, body: { ok: false, error: "not found" } };

g.case("ls: every app", ["app", "ls"], (t) => t.scripted.reply(ok({ apps: [app(), app({ id: "board", title: "Board", status: "manifest", service: undefined, url: undefined, hidden: true })] })));
g.case("ls --panel: what the panel shows", ["app", "ls", "--panel"], (t) => t.scripted.reply(ok({ apps: [] })));
g.case("ls --json", ["app", "ls", "--json"], (t) => t.scripted.reply(ok({ apps: [] })));

const task = { id: "1", app: "notes", name: "digest", source: "manifest", orphaned: false, enabled: true, schedule: { kind: "every", everyMs: 3_600_000 }, target: { kind: "command" }, triggers: [], state: { consecutiveErrors: 0, lastRunAt: before(600_000), lastStatus: "ok", nextRunAt: before(-3_000_000) } };
g.case("show: manifest, storage, backups and tasks", ["app", "show", "notes"], (t) =>
  t.scripted.reply(
    ok({ app: app() }),
    ok({ databases: [{ name: "main", backend: "sqlite", env: "DATABASE_URL", orphaned: false }, { name: "old", backend: "postgres", env: "DATABASE_URL_OLD", orphaned: true }], blobs: { backend: "s3", env: "BLOB_URL" } }),
    ok({ snapshots: [{ at: Date.parse(before(7_200_000)), status: "ok", bytes: 52_000, verifyOk: true }], nextRunAt: Date.parse(before(-3_600_000)) }),
    ok({ tasks: [task, { ...task, app: "board" }, { ...task, name: "never", state: { consecutiveErrors: 0 } }] }),
  ),
);
g.case("show: nothing beside the manifest answers", ["app", "show", "board"], (t) =>
  t.scripted.reply(ok({ app: app({ id: "board", description: undefined, url: undefined, repo: undefined, service: undefined, hidden: true, manifestOnly: true, agents: [], widgets: [] }) }), notFound, notFound, notFound),
);
g.case("show: blobs without an env, an unverified backup", ["app", "show", "notes"], (t) =>
  t.scripted.reply(ok({ app: app() }), ok({ databases: [], blobs: { backend: "file" } }), ok({ snapshots: [{ at: Date.parse(before(60_000)), status: "error", bytes: 0 }] }), ok({ tasks: [] })),
);
g.case("show --json", ["app", "show", "notes", "--json"], (t) => t.scripted.reply(ok({ app: { id: "notes" } }), notFound, notFound, ok({ tasks: [] })));
g.case("show: APP is required", ["app", "show"]);
g.case("show: an unknown app", ["app", "show", "nope"], (t) => t.scripted.reply({ status: 404, body: { ok: false, error: "no app nope" } }));

const synced = (s: Record<string, unknown> = {}) => ok({ sync: { app: "notes", created: [], updated: [], orphaned: [], ...s } });
const svc = (last: Record<string, unknown> | undefined, supervisor = "space") => ok({ service: { app: "notes", supervisor, unit: "space-notes.service", scope: "user", managed: true, ...(last ? { last: { at: Date.parse(before(1000)), ...last } } : {}) } });
g.case("sync APP: changes and the unit restarted", ["app", "sync", "notes"], (t) => t.scripted.reply(synced({ created: ["a"], updated: ["b", "c"], orphaned: ["d"] }), svc({ action: "restarted" })));
g.case("sync APP: unchanged, no unit to speak of", ["app", "sync", "notes"], (t) => t.scripted.reply(synced(), svc({ action: "absent" })));
g.case("sync APP: the unit failed exits 1", ["app", "sync", "notes"], (t) => t.scripted.reply(synced(), svc({ action: "failed", error: "exit 1" })));
g.case("sync APP: a conflict exits 1", ["app", "sync", "notes"], (t) => t.scripted.reply(synced(), svc({ action: "conflict", error: "the operator's unit runs it" })));
g.case("sync APP: run by the operator", ["app", "sync", "notes"], (t) => t.scripted.reply(synced(), svc({ action: "conflict" }, "operator")));
g.case("sync APP: no service", ["app", "sync", "notes"], (t) => t.scripted.reply(synced(), notFound));
g.case("sync APP --json", ["app", "sync", "notes", "--json"], (t) => t.scripted.reply(synced()));
g.case("sync: every app", ["app", "sync"], (t) =>
  t.scripted.reply(ok({ synced: [{ app: "notes", created: ["x"], updated: [], orphaned: [] }, { app: "board", created: [], updated: [], orphaned: [] }], skipped: [], gone: [{ app: "old" }] })),
);
g.case("sync: a directory skipped exits 1", ["app", "sync"], (t) => t.scripted.reply(ok({ synced: [], skipped: [{ dir: "/srv/apps/broken", error: "space.yaml: bad indent" }], gone: [] })));
g.case("sync --json", ["app", "sync", "--json"], (t) => t.scripted.reply(ok({ synced: [], skipped: [], gone: [] })));
g.case("sync: one APP at most", ["app", "sync", "a", "b"]);

g.case("hide", ["app", "hide", "notes"], (t) => t.scripted.reply(ok({ app: app({ hidden: true }) })));
g.case("unhide", ["app", "unhide", "notes"], (t) => t.scripted.reply(ok({ app: app() })));
g.case("hide --json", ["app", "hide", "notes", "--json"], (t) => t.scripted.reply(ok({ app: { id: "notes", hidden: true } })));
g.case("hide: APP is required", ["app", "hide"]);

const gone = (dir: Record<string, unknown>) => ok({ app: "notes", stopped: "stopped", dir, data: "/srv/space/data/notes" });
g.case("uninstall --yes: directory moved", ["app", "uninstall", "notes", "--yes"], (t) => t.scripted.reply(gone({ kind: "moved", to: "/srv/space/trash/notes" })));
g.case("uninstall --force: directory kept, with the reason", ["app", "uninstall", "notes", "-y", "--force"], (t) => t.scripted.reply(gone({ kind: "kept", reason: "outside the workspace" })));
g.case("uninstall: directory left", ["app", "uninstall", "notes", "-y"], (t) => t.scripted.reply(gone({ kind: "none" })));
g.case("uninstall: confirmed on the terminal", ["app", "uninstall", "notes"], (t) => {
  answers(t, "y");
  t.scripted.reply(gone({ kind: "moved", to: "/t" }));
});
g.case("uninstall: refused on the terminal", ["app", "uninstall", "notes"], (t) => answers(t, "n"));
g.case("uninstall: without a terminal, --yes is needed", ["app", "uninstall", "notes"]);
g.case("uninstall: APP is required", ["app", "uninstall"]);
g.case("uninstall: a task is running", ["app", "uninstall", "notes", "-y"], (t) => t.scripted.reply({ status: 409, body: { ok: false, error: "notes/digest is running; --force to uninstall anyway" } }));
g.case("uninstall --json", ["app", "uninstall", "notes", "-y", "--json"], (t) => t.scripted.reply(gone({ kind: "none" })));

const runtime = (state: string, over: Record<string, unknown> = {}) => ({ app: "notes", state, leases: 0, kind: "process", mode: "on-demand", declaredMode: "on-demand", ...over });
const unit = (state: Record<string, unknown> | undefined, over: Record<string, unknown> = {}) =>
  ok({ service: { app: "notes", supervisor: "space", unit: "space-notes.service", scope: "user", managed: true, ...(state ? { state: { loadState: "loaded", activeState: "active", subState: "running", unitFileState: "enabled", restarts: 2, since: before(3_600_000), mainPid: 4242, ...state } } : {}), ...over } });
g.case("service: a package app run by the space", ["app", "service", "notes"], (t) => t.scripted.reply(ok({ runtime: runtime("running", { pid: 77, port: 4101, startedAt: before(120_000), leases: 2, mode: "background" }) })));
g.case("service: a standalone package app", ["app", "service", "notes"], (t) => t.scripted.reply(ok({ runtime: runtime("running", { unit: "space-notes.service", mode: "standalone", declaredMode: "standalone" }) })));
g.case("service: a static package", ["app", "service", "notes"], (t) => t.scripted.reply(ok({ runtime: runtime("idle", { kind: "static", mode: undefined, error: "no index.html" }) })));
g.case("service --json: a package app", ["app", "service", "notes", "--json"], (t) => t.scripted.reply(ok({ runtime: runtime("idle") })));
g.case("service: a spec-1 app's unit", ["app", "service", "notes"], (t) =>
  t.scripted.reply(notFound, unit({}, { last: { action: "restarted", at: Date.parse(before(30_000)), health: "ok", skippedEnv: ["SECRET", "TOKEN"] } })),
);
g.case("service: a system unit not written yet", ["app", "service", "notes"], (t) => t.scripted.reply(notFound, unit({ loadState: "not-found" }, { scope: "system", managed: false, last: { action: "failed", at: Date.parse(before(30_000)), error: "permission denied" } })));
g.case("service: no state at all", ["app", "service", "notes"], (t) => t.scripted.reply(notFound, unit(undefined, { supervisor: "operator" })));
g.case("service: a unit without a pid", ["app", "service", "notes"], (t) => t.scripted.reply(notFound, unit({ activeState: "inactive", subState: "dead", mainPid: 0, since: undefined })));
g.case("service --json: a unit", ["app", "service", "notes", "--json"], (t) => t.scripted.reply(notFound, unit(undefined)));
g.case("service: the runtime lookup fails otherwise", ["app", "service", "notes"], (t) => t.scripted.reply({ status: 500, body: { ok: false, error: "boom" } }));

g.case("start: a package app", ["app", "start", "notes"], (t) => t.scripted.reply(ok({ runtime: runtime("idle") }), ok({ ok: true, runtime: runtime("running", { pid: 7, port: 4100 }) })));
g.case("restart: refused, with the runtime", ["app", "restart", "notes"], (t) => t.scripted.reply(ok({ runtime: runtime("idle") }), { status: 409, body: { ok: false, error: "notes is changing version", runtime: runtime("idle") } }));
g.case("stop: refused without a runtime", ["app", "stop", "notes"], (t) => t.scripted.reply(ok({ runtime: runtime("idle") }), { status: 500, body: { ok: false, error: "stuck" } }));
g.case("stop --json: a package app", ["app", "stop", "notes", "--json"], (t) => t.scripted.reply(ok({ runtime: runtime("running") }), ok({ ok: true, runtime: runtime("stopped") })));
g.case("stop: a spec-1 app's unit", ["app", "stop", "notes"], (t) => t.scripted.reply(notFound, unit({ activeState: "inactive", subState: "dead", mainPid: 0 })));
g.case("restart --json: a spec-1 app's unit", ["app", "restart", "notes", "--json"], (t) => t.scripted.reply(notFound, unit(undefined)));
g.case("start: APP is required", ["app", "start"]);

g.case("mode: background", ["app", "mode", "notes", "background"], (t) => t.scripted.reply(ok({ ok: true, runtime: runtime("running", { mode: "background" }) })));
g.case("mode: default", ["app", "mode", "notes", "default", "-q"], (t) => t.scripted.reply(ok({ ok: true, runtime: runtime("idle") })));
g.case("mode --json: refused", ["app", "mode", "notes", "standalone", "--json"], (t) => t.scripted.reply({ status: 409, body: { ok: false, error: "no unit support here", runtime: runtime("idle") } }));
g.case("mode --json: ok", ["app", "mode", "notes", "on-demand", "--json"], (t) => t.scripted.reply(ok({ ok: true, runtime: runtime("idle") })));
g.case("mode: APP is required", ["app", "mode"]);
g.case("mode: one mode only", ["app", "mode", "notes", "background", "now"]);
g.case("mode: an unknown mode", ["app", "mode", "notes", "forever"]);
g.case("mode: the mode is required", ["app", "mode", "notes"]);

g.case("supervise: handed to the space", ["app", "supervise", "notes"], (t) => t.scripted.reply(ok({ ok: true, handover: { ok: true, steps: ["disabled the user unit notes.service", "installed space-notes.service", "healthy"] } })));
g.case("supervise operator: handed back", ["app", "supervise", "notes", "operator"], (t) => t.scripted.reply(ok({ ok: true, handover: { ok: true, steps: ["removed space-notes.service"] } })));
g.case("supervise: rolled back", ["app", "supervise", "notes"], (t) => t.scripted.reply({ status: 502, body: { ok: false, handover: { ok: false, steps: ["installed space-notes.service"], error: "not healthy in 30 s", rolledBack: true } } }));
g.case("supervise: not rolled back", ["app", "supervise", "notes"], (t) => t.scripted.reply({ status: 502, body: { ok: false, handover: { ok: false, steps: [], error: "systemctl failed", rolledBack: false } } }));
g.case("supervise: failed, nothing said about a rollback", ["app", "supervise", "notes"], (t) => t.scripted.reply(ok({ ok: false, handover: { ok: false, steps: [], error: "busy" } })));
g.case("supervise --json: failed exits 1", ["app", "supervise", "notes", "--json"], (t) => t.scripted.reply({ status: 502, body: { ok: false, handover: { ok: false, steps: [] } } }));
g.case("supervise: refused without a hand-over", ["app", "supervise", "notes"], (t) => t.scripted.reply({ status: 409, body: { ok: false, error: "SPACE_SUPERVISOR=operator" } }));
g.case("help: the verbs", ["app", "help"]);
g.case("supervise: space or operator only", ["app", "supervise", "notes", "nobody"]);
g.case("open --mesh: a URL on the mesh road", ["app", "open", "notes", "--space-id", "11111111-1111-4111-8111-111111111111", "--connection", "22222222-2222-4222-8222-222222222222", "--mesh"], (t) =>
  t.scripted.reply(ok({ ok: true, url: "https://notes-0123456789abcdef.mesh.example:8443/_space/package-session?ticket=T", spaceId: "11111111-1111-4111-8111-111111111111", app: "notes", direct: true })));

// `env` reads storage on this machine: a workspace of its own.
let home: string;
beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "space-app-golden-"));
  g.mask(home, "<home>");
  // A token minted per workspace, and this machine's name.
  g.mask(/sat_[\w-]+/g, "<app token>");
  g.mask(/(SPACE_NAME(=|": )["'])[^"']*/g, "$1<machine>");
  await ensureWorkspace(join(home, "space"), {});
});
afterAll(async () => {
  await removeTemp(home);
});
test("env", async () => {
  const env = { env: { SPACE_HOME: join(home, "space"), SPACE_API_TOKEN: "op-token" } };
  await g.run("env: an app without storage", ["app", "env", "notes"], undefined, env);
  await g.run("env --json", ["app", "env", "notes", "--json"], undefined, env);
  await g.run("env: APP is required", ["app", "env"], undefined, env);
  await g.run("env --dev: data in a scratch directory", ["app", "env", "notes", "--dev", "--data", join(home, "scratch")], undefined, env);
  await g.run("env --dev: refuses the installed data", ["app", "env", "notes", "--dev", "--data", join(home, "space", "data", "notes")], undefined, env);
  await g.run("env --data: only with --dev", ["app", "env", "notes", "--data", join(home, "scratch")], undefined, env);
});
