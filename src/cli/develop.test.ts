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
