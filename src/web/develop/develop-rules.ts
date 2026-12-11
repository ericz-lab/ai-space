import type { Glyphish } from "../orders-rules.ts";
import type { Permission, ProjectView, SessionState, SessionView } from "./develop-api.ts";

/**
 * The Develop page's pure rules (docs/develop.md#the-page): how the sidebar groups and orders the
 * sessions, what a row shows, which keys a permission and a state go by. No React, no fetch: tested
 * in develop-rules.test.ts.
 */

/** A session's state as the status glyph set draws it (OrdersBits `StatusGlyph`). */
export const STATE_GLYPH: Record<SessionState, Glyphish> = { working: "working", "needs-you": "needs", done: "done", failed: "failed", idle: "idle" };

export const isRunning = (s: Pick<SessionView, "state">) => s.state === "working" || s.state === "needs-you";

const newestFirst = (a: SessionView, b: SessionView) => b.lastActiveAt.localeCompare(a.lastActiveAt) || b.id - a.id;

export type SidebarGroups = { pinned: SessionView[]; projects: { project: ProjectView; sessions: SessionView[] }[] };

/**
 * The sidebar: pinned sessions first (newest first), then every project (pinned projects first, then
 * by name, as the server lists them) with its other sessions, newest first. Archived sessions are
 * left out unless `archived`.
 */
export function sidebarGroups(projects: ProjectView[], sessions: SessionView[], archived = false): SidebarGroups {
  const shown = sessions.filter((s) => archived || !s.archived).sort(newestFirst);
  return {
    pinned: shown.filter((s) => s.pinned),
    projects: projects.map((project) => ({ project, sessions: shown.filter((s) => !s.pinned && s.projectId === project.id) })),
  };
}

/** A row is bold while it has a turn the person has not seen, and is not the session open now. */
export const showsUnread = (s: Pick<SessionView, "id" | "unread">, openId: number | null) => s.unread && s.id !== openId;

/** What a row shows under its title: the branch of a worktree session, the checkout otherwise. */
export const whereOf = (s: Pick<SessionView, "kind" | "branch">): { kind: "branch"; branch: string } | { kind: "checkout" } =>
  s.kind === "worktree" && s.branch ? { kind: "branch", branch: s.branch } : { kind: "checkout" };

/**
 * A path a tool named, as the Files panel takes it: relative to the session's directory. The
 * runtimes name files by absolute path (Claude Code's `file_path`); a relative one is kept; one
 * outside the directory is passed on as it is, for the panel to refuse.
 */
export function sessionPath(cwd: string, path: string): string {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const root = norm(cwd);
  const p = norm(path);
  if (p === root) return "";
  return root && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : path;
}

/**
 * The turn snapshot (`refs/space/develop/<s>/<n>`, docs/develop.md#turn-snapshots) a transcript turn's
 * changes start from: the newest one taken at or before the turn began. A snapshot is taken as a
 * Developer turn starts, so its time (a commit's, in whole seconds) is never after the turn's first
 * line; a message added to a running turn, which the transcript may show as a turn of its own,
 * falls to the snapshot of the turn it joined. Undefined when the turn's start is unknown or older
 * than every snapshot.
 */
export function snapshotOf(snapshots: { n: number; at: string }[], startedAt: number | undefined): number | undefined {
  if (startedAt === undefined) return undefined;
  let best: { n: number; t: number } | undefined;
  for (const s of snapshots) {
    const t = Date.parse(s.at);
    if (Number.isFinite(t) && t <= startedAt && (!best || t >= best.t)) best = { n: s.n, t };
  }
  return best?.n;
}

/** The session a link opens: `#develop=<id>`'s id; null for `#develop` alone or anything else. */
export function linkedSession(value: string | null | undefined): number | null {
  if (!value || !/^[1-9]\d{0,9}$/.test(value)) return null;
  return Number(value);
}

/** The message keys of a permission: its pill's word and its menu hint. */
export const PERMISSION_KEYS: Record<Permission, { label: `develop.perm.${Permission}`; hint: `develop.perm.${Permission}Hint` }> = {
  ask: { label: "develop.perm.ask", hint: "develop.perm.askHint" },
  edit: { label: "develop.perm.edit", hint: "develop.perm.editHint" },
  plan: { label: "develop.perm.plan", hint: "develop.perm.planHint" },
  full: { label: "develop.perm.full", hint: "develop.perm.fullHint" },
};

export const STATE_KEYS: Record<SessionState, `develop.state.${SessionState}`> = { working: "develop.state.working", "needs-you": "develop.state.needs-you", done: "develop.state.done", failed: "develop.state.failed", idle: "develop.state.idle" };

/** A directory picker's crumbs: each ancestor of `path` with the path it opens (POSIX and Windows paths). */
export function crumbs(path: string): { name: string; path: string }[] {
  const win = /^[A-Za-z]:[\\/]/.test(path);
  const sep = win ? "\\" : "/";
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const out: { name: string; path: string }[] = win ? [] : [{ name: "/", path: "/" }];
  let at = "";
  for (const [i, part] of parts.entries()) {
    if (win) at = i === 0 ? `${part}${sep}` : `${at}${at.endsWith(sep) ? "" : sep}${part}`;
    else at = `${at}/${part}`;
    out.push({ name: part, path: at });
  }
  return out;
}

