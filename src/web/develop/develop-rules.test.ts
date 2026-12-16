import { expect, test } from "bun:test";
import { type ProjectView, type SessionView, permissionMode } from "./develop-api.ts";
import { clampSide, crumbs, developKey, isRunning, linkedSession, neighbourSession, nextNeedsYou, rowModel, SIDE_WIDTH, sessionPath, snapshotOf, showsUnread, sidebarGroups, STATE_GLYPH, whereOf } from "./develop-rules.ts";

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

test("the sidebar's width stays within its bounds and leaves the centre room", () => {
  expect(clampSide(280)).toBe(280);
  expect(clampSide(100)).toBe(SIDE_WIDTH.min);
  expect(clampSide(900)).toBe(SIDE_WIDTH.max);
  expect(clampSide(Number.NaN)).toBe(SIDE_WIDTH.initial);
  expect(clampSide(480, 800)).toBe(380);
  expect(clampSide(480, 500)).toBe(SIDE_WIDTH.min);
});

test("a row names the runtime and the model's short name", () => {
  const models = [{ value: "claude/opus", runtime: "claude", model: "opus-5.5" }];
  expect(rowModel({ runtime: null, model: "claude/opus" }, models, "claude")).toEqual({ runtime: "claude", model: "opus-5.5" });
  expect(rowModel({ runtime: null, model: null }, models, "claude")).toEqual({ runtime: "claude", model: "claude" });
  expect(rowModel({ runtime: "codex", model: "codex/gpt-6" }, [], "claude")).toEqual({ runtime: "codex", model: "gpt-6" });
  expect(rowModel({ runtime: null, model: "codex/gpt-6" }, [], "claude")).toEqual({ runtime: "codex", model: "gpt-6" });
});

const key = (code: string, over: Partial<KeyboardEvent> = {}) => ({ key: "", code, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false, ...over });

test("the page's keys: Alt with a letter, a digit or an arrow; ⌘/Ctrl K; ? outside a field", () => {
  expect(developKey(key("KeyN", { altKey: true }), true)).toEqual({ kind: "new" });
  expect(developKey(key("KeyA", { altKey: true }), false)).toEqual({ kind: "needs" });
  expect(developKey(key("ArrowDown", { altKey: true }), true)).toEqual({ kind: "move", by: 1 });
  expect(developKey(key("ArrowUp", { altKey: true }), true)).toEqual({ kind: "move", by: -1 });
  expect(developKey(key("Digit3", { altKey: true, key: "£" }), true)).toEqual({ kind: "jump", index: 2 });
  expect(developKey(key("Digit0", { altKey: true }), true)).toBeNull();
  expect(developKey(key("KeyB", { altKey: true, key: "∫" }), true)).toEqual({ kind: "side" });
  expect(developKey(key("KeyP", { altKey: true }), true)).toEqual({ kind: "panels" });
  expect(developKey(key("KeyK", { metaKey: true, key: "k" }), true)).toEqual({ kind: "search" });
  expect(developKey(key("KeyK", { ctrlKey: true, key: "K" }), true)).toEqual({ kind: "search" });
  expect(developKey(key("Slash", { key: "?", shiftKey: true }), false)).toEqual({ kind: "help" });
  expect(developKey(key("Slash", { key: "?", shiftKey: true }), true)).toBeNull();
  expect(developKey(key("KeyN", { altKey: true, shiftKey: true }), true)).toBeNull();
  expect(developKey(key("KeyN", { altKey: true, ctrlKey: true }), true)).toBeNull();
  expect(developKey(key("KeyN", { altKey: true, isComposing: true }), true)).toBeNull();
  expect(developKey(key("KeyN", { metaKey: true, key: "n" }), true)).toBeNull();
});

test("moving between sessions wraps; the next one that needs you", () => {
  const order = [{ id: 4, state: "idle" as const }, { id: 2, state: "needs-you" as const }, { id: 7, state: "working" as const }, { id: 9, state: "needs-you" as const }];
  expect(neighbourSession(order, 4, 1)).toBe(2);
  expect(neighbourSession(order, 4, -1)).toBe(9);
  expect(neighbourSession(order, 9, 1)).toBe(4);
  expect(neighbourSession(order, null, 1)).toBe(4);
  expect(neighbourSession(order, null, -1)).toBe(9);
  expect(neighbourSession([], null, 1)).toBeNull();
  expect(nextNeedsYou(order, 4)).toBe(2);
  expect(nextNeedsYou(order, 2)).toBe(9);
  expect(nextNeedsYou(order, 9)).toBe(2);
  expect(nextNeedsYou(order, null)).toBe(2);
  expect(nextNeedsYou([{ id: 1, state: "idle" }], 1)).toBeNull();
});
