import { before, goldenFile } from "./testing-golden.ts";

// `space develop`: what each verb asks the Server and prints, in __golden__/develop.txt.
const g = goldenFile(import.meta.path);

const project = { id: 3, path: "/home/u/code/shop", name: "shop", pinned: true, createdAt: before(86_400_000), missing: false, sessions: 2 };
const session = (over: Record<string, unknown> = {}) => ({
  id: 7,
  projectId: 3,
  projectName: "shop",
  cwd: "/home/u/code/shop-try-cart",
  kind: "worktree",
  worktreeId: 12,
  branch: "try-cart",
  sid: "cafe0001-0000-4000-8000-000000000000",
  title: "Make the cart remember its items",
  runtime: "claude",
  model: "claude/intermediate",
  permission: "ask",
  effort: null,
  state: "done",
  runId: "r1",
  pinned: false,
  archived: false,
  unread: true,
  missing: false,
  createdAt: before(7_200_000),
  lastActiveAt: before(300_000),
  ...over,
});

g.case("ls: the projects", ["develop", "ls"], (t) => t.scripted.reply({ status: 200, body: { ok: true, projects: [project, { ...project, id: 4, name: "notes", path: "/home/u/notes", pinned: false, missing: true, sessions: 0 }] } }));
g.case("ls: none yet", ["develop"], (t) => t.scripted.reply({ status: 200, body: { ok: true, projects: [] } }));
g.case("add: a path made absolute where it was typed", ["develop", "add", "code/shop", "--name", "Shop"], (t) => t.scripted.reply({ status: 201, body: { ok: true, project: { ...project, name: "Shop" } } }), { cwd: "/home/u" });
g.case("add: the Server refuses a second time", ["develop", "add", "/home/u/code/shop"], (t) => t.scripted.reply({ status: 409, body: { ok: false, error: "/home/u/code/shop is already the project \"shop\"" } }));
g.case("rm: forgets the project and its sessions", ["develop", "rm", "#3"], (t) => t.scripted.reply({ status: 200, body: { ok: true, sessions: 2 } }));
g.case("rm needs a project's number", ["develop", "rm", "shop"]);
g.case("sessions: newest first", ["develop", "sessions", "--project", "3"], (t) => t.scripted.reply({ status: 200, body: { ok: true, sessions: [session(), session({ id: 6, kind: "checkout", worktreeId: null, branch: null, cwd: "/home/u/code/shop", title: "", state: "working", unread: false })] } }));
g.case("sessions ls --archived", ["develop", "sessions", "ls", "--archived"], (t) => t.scripted.reply({ status: 200, body: { ok: true, sessions: [] } }));
g.case("sessions new: a worktree with its branch", ["develop", "sessions", "new", "3", "--worktree", "--branch", "try-cart", "--permission", "edit"], (t) => t.scripted.reply({ status: 201, body: { ok: true, session: session({ title: "", sid: null, state: "idle", unread: false, permission: "edit" }) } }));
g.case("sessions new: on the checkout", ["develop", "sessions", "new", "3", "--title", "Look around"], (t) => t.scripted.reply({ status: 201, body: { ok: true, session: session({ id: 8, kind: "checkout", worktreeId: null, branch: null, cwd: "/home/u/code/shop", title: "Look around", sid: null, state: "idle", unread: false }) } }));
g.case("sessions new: --branch needs --worktree", ["develop", "sessions", "new", "3", "--branch", "x"]);
g.case("sessions new: an unknown permission", ["develop", "sessions", "new", "3", "--permission", "root"]);
g.case("sessions show: one session", ["develop", "sessions", "show", "7"], (t) => t.scripted.reply({ status: 200, body: { ok: true, session: session() } }));
g.case("sessions archive and back", ["develop", "sessions", "archive", "7", "--undo"], (t) => t.scripted.reply({ status: 200, body: { ok: true, session: session() } }));
g.case("sessions: an unknown verb", ["develop", "sessions", "fork", "7"]);

// Rewind (docs/develop.md#checkpoints-and-rewind): a session's restore points from a terminal.
const points = [
  { id: "undo:2", kind: "undo", n: 2, at: before(60_000), trigger: "rewind to before turn 2", branch: "refs/heads/try-cart", head: "c1" },
  { id: "turn:3", kind: "turn", n: 3, at: before(600_000), trigger: null, branch: "refs/heads/try-cart", head: "c1" },
  { id: "turn:1", kind: "turn", n: 1, at: before(3_600_000), trigger: null, head: "c0" },
];
const plan = { prefix: "", now: "a".repeat(40), counts: { change: 1, remove: 1, restore: 1 }, staged: ["src/cart.ts"], leftOut: [{ path: "data/run.bin", gone: false }, { path: "old.mp4", gone: true }], commitsAfter: 2, files: [{ path: "src/cart.ts", action: "change" }, { path: "src/new.ts", action: "remove" }, { path: "README.md", action: "restore" }] };
g.case("snapshots ls: turns and undo points, newest first", ["develop", "snapshots", "ls", "7"], (t) => t.scripted.reply({ status: 200, body: { ok: true, git: true, points, rewinds: [], open: null } }));
g.case("snapshots ls: not a git repository", ["develop", "snapshots", "ls", "8"], (t) => t.scripted.reply({ status: 200, body: { ok: true, git: false, points: [], rewinds: [], open: null } }));
g.case("snapshots restore: the preview without --yes", ["develop", "snapshots", "restore", "7", "turn:3"], (t) => t.scripted.reply({ status: 200, body: { ok: true, preview: { files: { ok: true }, plan } } }));
g.case("snapshots restore --yes: the files now kept first", ["develop", "snapshots", "restore", "7", "turn:3", "--yes"], (t) => {
  t.scripted.reply({ status: 200, body: { ok: true, preview: { files: { ok: true }, plan } } });
  t.scripted.reply({ status: 200, body: { ok: true, record: { undo: "undo:3" }, exact: true, differ: [] } });
});
g.case("snapshots restore: refused on another branch", ["develop", "snapshots", "restore", "7", "turn:1", "--yes"], (t) => t.scripted.reply({ status: 200, body: { ok: true, preview: { files: { ok: false, reason: "branch-changed", message: "HEAD is on main, not on try-cart as when this snapshot was taken: switch back to it first" }, plan: null } } }));
g.case("snapshots restore: not a point", ["develop", "snapshots", "restore", "7", "3"]);
g.case("snapshots prune --all", ["develop", "snapshots", "prune", "7", "--all"], (t) => t.scripted.reply({ status: 200, body: { ok: true, removed: ["turn:1", "turn:3", "undo:2"] } }));
