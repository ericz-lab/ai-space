import { expect, test } from "bun:test";
import { type ProjectView, type SessionView, permissionMode } from "./develop-api.ts";
import { crumbs, isRunning, linkedSession, sessionPath, snapshotOf, showsUnread, sidebarGroups, STATE_GLYPH, whereOf } from "./develop-rules.ts";

const project = (id: number, name: string, pinned = false): ProjectView => ({ id, path: `/code/${name}`, name, pinned, createdAt: "2026-12-01T00:00:00.000Z", missing: false, sessions: 0 });
const session = (id: number, projectId: number, at: string, over: Partial<SessionView> = {}): SessionView => ({
  id, projectId, projectName: "", cwd: "/code", kind: "checkout", worktreeId: null, branch: null, sid: null, title: `s${id}`, runtime: null, model: null,
  permission: "ask", effort: null, state: "idle", runId: null, pinned: false, archived: false, unread: false, missing: false, forkOf: null, usage: null, notice: null,
  createdAt: at, lastActiveAt: at, ...over,
});

test("the sidebar: pinned sessions first, then each project's own, newest first; archived left out", () => {
  const projects = [project(2, "app", true), project(1, "shop")];
  const sessions = [
    session(1, 1, "2026-12-01T10:00:00.000Z"),
    session(2, 1, "2026-12-03T10:00:00.000Z"),
    session(3, 2, "2026-12-02T10:00:00.000Z", { pinned: true }),
    session(4, 1, "2026-12-04T10:00:00.000Z", { archived: true }),
    session(5, 2, "2026-12-05T10:00:00.000Z"),
  ];
  const g = sidebarGroups(projects, sessions);
  expect(g.pinned.map((s) => s.id)).toEqual([3]);
  expect(g.projects.map((p) => [p.project.name, p.sessions.map((s) => s.id)])).toEqual([["app", [5]], ["shop", [2, 1]]]);
  expect(sidebarGroups(projects, sessions, true).projects[1]!.sessions.map((s) => s.id)).toEqual([4, 2, 1]);
  // A project with no session is still listed: its "New session" is there.
  expect(sidebarGroups([project(9, "empty")], []).projects).toEqual([{ project: project(9, "empty"), sessions: [] }]);
});

test("unread is bold only away from the open session", () => {
  expect(showsUnread({ id: 1, unread: true }, null)).toBe(true);
  expect(showsUnread({ id: 1, unread: true }, 1)).toBe(false);
  expect(showsUnread({ id: 1, unread: false }, 2)).toBe(false);
});

test("states, permissions and where a session works", () => {
  expect(STATE_GLYPH["needs-you"]).toBe("needs");
  expect(isRunning({ state: "working" }) && isRunning({ state: "needs-you" }) && !isRunning({ state: "done" })).toBe(true);
  expect(["ask", "edit", "plan", "full"].map((p) => permissionMode(p as "ask"))).toEqual([undefined, "acceptEdits", "plan", "bypassPermissions"]);
  expect(whereOf({ kind: "worktree", branch: "try-cart" })).toEqual({ kind: "branch", branch: "try-cart" });
  expect(whereOf({ kind: "checkout", branch: null })).toEqual({ kind: "checkout" });
});

test("a link's session id", () => {
  expect(linkedSession("12")).toBe(12);
  for (const bad of [null, "", "0", "-1", "1.5", "x", "01"]) expect(linkedSession(bad)).toBeNull();
});

test("the picker's crumbs, POSIX and Windows", () => {
  expect(crumbs("/home/u/code")).toEqual([{ name: "/", path: "/" }, { name: "home", path: "/home" }, { name: "u", path: "/home/u" }, { name: "code", path: "/home/u/code" }]);
  expect(crumbs("/")).toEqual([{ name: "/", path: "/" }]);
  expect(crumbs("C:\\Users\\u")).toEqual([{ name: "C:", path: "C:\\" }, { name: "Users", path: "C:\\Users" }, { name: "u", path: "C:\\Users\\u" }]);
});

test("a tool's file path opens in Files relative to the session's directory", () => {
  expect(sessionPath("/code/app", "/code/app/src/a.ts")).toBe("src/a.ts");
  expect(sessionPath("/code/app/", "/code/app/README.md")).toBe("README.md");
  expect(sessionPath("C:\\code\\app", "C:\\code\\app\\src\\a.ts")).toBe("src/a.ts");
  expect(sessionPath("/code/app", "src/a.ts")).toBe("src/a.ts");
  // Not inside: passed on unchanged, for the panel to refuse.
  expect(sessionPath("/code/app", "/code/apple/a.ts")).toBe("/code/apple/a.ts");
  expect(sessionPath("/code/app", "/code/app")).toBe("");
});

test("a transcript turn reviews the snapshot taken as it began; an added message joins its turn's", () => {
  const snaps = [
    { n: 1, at: "2026-12-09T13:09:27.000Z" },
    { n: 2, at: "2026-12-09T13:12:26.000Z" },
    { n: 3, at: "2026-12-09T13:20:02.000Z" },
  ];
  const at = (iso: string) => Date.parse(iso);
  expect(snapshotOf(snaps, at("2026-12-09T13:09:27.756Z"))).toBe(1);
  expect(snapshotOf(snaps, at("2026-12-09T13:12:26.006Z"))).toBe(2);
  // Messages added while turn 3 ran: the transcript shows them as turns, they review turn 3.
  expect(snapshotOf(snaps, at("2026-12-09T13:20:04.100Z"))).toBe(3);
  expect(snapshotOf(snaps, at("2026-12-09T13:25:00.000Z"))).toBe(3);
  expect(snapshotOf(snaps, at("2026-12-09T13:00:00.000Z"))).toBeUndefined();
  expect(snapshotOf(snaps, undefined)).toBeUndefined();
  expect(snapshotOf([], at("2026-12-09T13:20:04.100Z"))).toBeUndefined();
});
