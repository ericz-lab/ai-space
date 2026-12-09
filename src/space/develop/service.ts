import { basename } from "node:path";
import { stat } from "node:fs/promises";
import type { RunInfo, RunNews } from "../agents/runs.ts";
import { CHAT_EFFORTS } from "../runtimes/types.ts";
import { PathError, realDirectory } from "./paths.ts";
import { DEVELOPER_AGENT } from "./prompt.ts";
import { type DevelopSession, type DevelopStore, type EndedState, type Permission, PERMISSIONS, type Project } from "./store.ts";

/**
 * The Develop page's service (docs/develop.md): projects (directories the owner added) and the
 * sessions worked in them, each with a fixed directory: the project's checkout or a worktree made
 * for it. It is also the chat route's source of a Developer turn's directory (`turn`), and follows
 * the Developer's runs to keep each session's state, newest run and unread mark.
 */

export const DEVELOPER_ID = `space/${DEVELOPER_AGENT}`;

/** What the page shows of a session's state: from its newest run while it runs, else from how it ended. */
export type SessionState = "working" | "needs-you" | "done" | "failed" | "idle";

/** The worktrees service as this one needs it (worktrees/service.ts). */
export type WorktreePort = {
  add(repo: string, name?: string): Promise<{ id: number; path: string; branch: string }>;
  get(id: number): { path: string; branch: string; removedAt: number | null } | undefined;
};

/** The run registry as this one needs it (agents/runs.ts). */
export type RunsPort = {
  get(id: string): RunInfo | null;
  waiting(): RunInfo[];
  watch(listener: (news: RunNews) => void): () => void;
};

export type ProjectView = { id: number; path: string; name: string; pinned: boolean; createdAt: string; missing: boolean; sessions: number };

export type SessionView = {
  id: number;
  projectId: number;
  projectName: string;
  cwd: string;
  /** `checkout` (the project's own directory) or `worktree`. */
  kind: "checkout" | "worktree";
  worktreeId: number | null;
  branch: string | null;
  sid: string | null;
  title: string;
  runtime: string | null;
  model: string | null;
  permission: Permission;
  effort: string | null;
  state: SessionState;
  runId: string | null;
  pinned: boolean;
  archived: boolean;
  unread: boolean;
  /** The directory (or its project) is gone: a turn is refused. */
  missing: boolean;
  createdAt: string;
  lastActiveAt: string;
  /** Made as a copy of another session (fork from here): the conversation its first turn forks, until it has its own. */
  forkOf: string | null;
};

export class DevelopError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A turn's directory for the chat route, or why there is none. */
export type TurnDir = { ok: true; cwd: string; sid: string | null; forkOf?: string } | { ok: false; status: number; error: string };

const TITLE_MAX = 80;
/** A title from a first message: its first line, cut at a word when it is long. */
export function titleFrom(message: string, max = 60): string {
  const line = message.trim().split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  if (line.length <= max) return line;
  const cut = line.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The state a session shows (pure; develop.test.ts). */
export function sessionState(ended: EndedState, unread: boolean, run: Pick<RunInfo, "status"> | null, waiting: boolean): SessionState {
  if (run?.status === "running") return waiting ? "needs-you" : "working";
  if (ended === "failed") return "failed";
  if (ended === "done" && unread) return "done";
  return "idle";
}

/** How a run's end reads as a session's state. */
const endedOf = (status: RunInfo["status"]): EndedState => (status === "done" ? "done" : status === "stopped" ? "idle" : "failed");

async function isDir(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

export class DevelopService {
  private readonly stopWatching: () => void;

  constructor(
    private readonly opts: {
      store: DevelopStore;
      worktrees: WorktreePort;
      runs: RunsPort;
      now?: () => number;
      // --- B3 panels: the snapshot before each turn (panels.ts, docs/develop.md#the-turn-snapshots)
      turns?: { before(s: DevelopSession): Promise<void>; started(id: number, runId: string): void };
      // --- end B3 panels
    },
  ) {
    this.stopWatching = opts.runs.watch((news) => {
      if (news.type === "run" && news.run.agent === DEVELOPER_ID) this.onRunNews(news.run);
    });
  }

  close(): void {
    this.stopWatching();
  }

  private get store() {
    return this.opts.store;
  }
  private now() {
    return (this.opts.now ?? Date.now)();
  }

  // ------------------------------------------------------------------ projects

  async projectViews(): Promise<ProjectView[]> {
    const counts = new Map<number, number>();
    for (const s of this.store.sessions({ archived: false })) counts.set(s.projectId, (counts.get(s.projectId) ?? 0) + 1);
    return Promise.all(this.store.projects().map(async (p) => this.projectView(p, counts.get(p.id) ?? 0)));
  }

  async projectView(p: Project, sessions?: number): Promise<ProjectView> {
    return { id: p.id, path: p.path, name: p.name, pinned: p.pinned, createdAt: new Date(p.createdAt).toISOString(), missing: !(await isDir(p.path)), sessions: sessions ?? this.store.sessions({ projectId: p.id, archived: false }).length };
  }

  project(id: number): Project {
    const p = this.store.project(id);
    if (!p) throw new DevelopError(404, `no project #${id}`);
    return p;
  }

  /** Add a directory as a project: its real path, once. */
  async addProject(raw: string, name?: string): Promise<Project> {
    let path: string;
    try {
      path = await realDirectory(raw);
    } catch (e) {
      throw e instanceof PathError ? new DevelopError(e.status, e.message) : e;
    }
    const known = this.store.projectAt(path);
    if (known) throw new DevelopError(409, `${path} is already the project "${known.name}"`);
    return this.store.addProject(path, name?.trim() || basename(path) || path);
  }

  updateProject(id: number, patch: { name?: string; pinned?: boolean }): Project {
    this.project(id);
    return this.store.updateProject(id, patch)!;
  }

  /** Forget a project and its sessions; its files, and any worktree made for it, stay on disk. */
  removeProject(id: number): { sessions: number } {
    this.project(id);
    return this.store.removeProject(id);
  }

  // ------------------------------------------------------------------ sessions

  session(id: number): DevelopSession {
    const s = this.store.session(id);
    if (!s) throw new DevelopError(404, `no develop session #${id}`);
    return s;
  }

  async view(s: DevelopSession): Promise<SessionView> {
    const p = this.store.project(s.projectId);
    const run = s.runId ? this.opts.runs.get(s.runId) : null;
    const waiting = !!run && this.opts.runs.waiting().some((r) => r.id === run.id);
    const wt = s.worktreeId !== null ? this.opts.worktrees.get(s.worktreeId) : undefined;
    return {
      id: s.id,
      projectId: s.projectId,
      projectName: p?.name ?? "",
      cwd: s.cwd,
      kind: s.worktreeId === null ? "checkout" : "worktree",
      worktreeId: s.worktreeId,
      branch: wt?.branch ?? null,
      sid: s.sid,
      title: s.title,
      runtime: s.runtime,
      model: s.model,
      permission: s.permission,
      effort: s.effort,
      state: sessionState(s.state, s.unread, run, waiting),
      runId: s.runId,
      pinned: s.pinned,
      archived: s.archived,
      unread: s.unread,
      missing: !p || !(await isDir(s.cwd)),
      createdAt: new Date(s.createdAt).toISOString(),
      lastActiveAt: new Date(s.lastActiveAt).toISOString(),
      forkOf: s.sid ? null : s.forkSid,
    };
  }

  async views(filter: { projectId?: number; archived?: boolean } = {}): Promise<SessionView[]> {
    return Promise.all(this.store.sessions(filter).map((s) => this.view(s)));
  }

  /** A new session on a project's checkout, or on a new worktree of it (a git repository's). */
  async createSession(input: { projectId: number; mode: "checkout" | "worktree"; branch?: string; title?: string; model?: string | null; permission?: Permission; effort?: string | null }): Promise<DevelopSession> {
    const p = this.project(input.projectId);
    if (!(await isDir(p.path))) throw new DevelopError(409, `the project's directory ${p.path} is gone`);
    let cwd = p.path;
    let worktreeId: number | null = null;
    if (input.mode === "worktree") {
      try {
        const w = await this.opts.worktrees.add(p.path, input.branch);
        cwd = w.path;
        worktreeId = w.id;
      } catch (e) {
        const status = typeof (e as { status?: unknown }).status === "number" ? (e as { status: number }).status : 400;
        throw new DevelopError(status, (e as Error).message);
      }
    }
    return this.store.addSession({ projectId: p.id, cwd, worktreeId, title: input.title?.trim().slice(0, TITLE_MAX) ?? "", model: input.model ?? null, permission: input.permission ?? "ask", effort: input.effort ?? null });
  }

  /** The owner's changes: title, pinned, archived, read, and the next turn's model, permission and effort. */
  updateSession(id: number, patch: { title?: string; pinned?: boolean; archived?: boolean; read?: boolean; model?: string | null; permission?: Permission; effort?: string | null }): DevelopSession {
    this.session(id);
    return this.store.updateSession(id, {
      ...(patch.title !== undefined ? { title: patch.title.trim().slice(0, TITLE_MAX) } : {}),
      ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
      ...(patch.read !== undefined ? { unread: !patch.read } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.permission !== undefined ? { permission: patch.permission } : {}),
      ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
    })!;
  }

  // ---------------------------------------------------------------- fork from here (docs/develop.md#transcript)

  /**
   * A new session on a copy of session `id`'s conversation: the same project, directory (a worktree
   * session shares the worktree: the runtimes key a conversation by its directory), runtime, model,
   * permission and effort. Its first turn forks the conversation at its latest point (the runtimes
   * fork from there only, docs/sessions.md#fork); from then on it has a conversation of its own.
   */
  fork(id: number): DevelopSession {
    const s = this.session(id);
    if (!s.sid) throw new DevelopError(409, `develop session #${id} has no conversation to fork yet`);
    const title = `${s.title || "Session"} (fork)`.slice(0, TITLE_MAX);
    return this.store.addSession({ projectId: s.projectId, cwd: s.cwd, worktreeId: s.worktreeId, title, model: s.model, permission: s.permission, effort: s.effort, runtime: s.runtime, forkSid: s.sid });
  }

  /** Forget a session's row; its directory (a worktree too) and its transcript stay. */
  removeSession(id: number): void {
    this.session(id);
    this.store.removeSession(id);
  }

  // ------------------------------------------------------------------ the chat route's side

  /**
   * The directory of a Developer turn on session `id`, with the runtime session it continues; or why
   * it cannot run (an unknown session 404, a project or directory that is gone 409).
   */
  async turn(id: number): Promise<TurnDir> {
    const s = this.store.session(id);
    if (!s) return { ok: false, status: 404, error: `no develop session #${id}` };
    const p = this.store.project(s.projectId);
    if (!p) return { ok: false, status: 409, error: `the project of develop session #${id} was removed` };
    if (!(await isDir(s.cwd))) return { ok: false, status: 409, error: `the directory ${s.cwd} of develop session #${id} no longer exists` };
    // B3 panels: the files before the turn, kept once its run starts (`started`).
    await this.opts.turns?.before(s);
    return { ok: true, cwd: s.cwd, sid: s.sid, ...(!s.sid && s.forkSid ? { forkOf: s.forkSid } : {}) };
  }

  /** A turn of the person's started on session `id`: its run is the session's newest; the first one names it. */
  started(id: number, run: Pick<RunInfo, "id" | "message" | "runtime">): void {
    const s = this.store.session(id);
    if (!s) return;
    this.store.updateSession(id, { runId: run.id, runtime: s.runtime ?? run.runtime, lastActiveAt: this.now(), unread: false, ...(s.title ? {} : { title: titleFrom(run.message) }) });
    // B3 panels: the snapshot taken before this turn is kept under the session's next ref.
    this.opts.turns?.started(id, run.id);
  }

  /** The runtime reported the turn's session: the next turn continues it. */
  sessionStarted(id: number, sid: string): void {
    if (this.store.session(id)) this.store.updateSession(id, { sid, forkSid: null });
  }

  /** The chat sessions the retention keeps for the Developer: every one a Develop session continues. */
  pinnedSessions(agent: string): string[] {
    return agent === DEVELOPER_ID ? this.store.sids() : [];
  }

  private onRunNews(run: RunInfo): void {
    const s = this.store.sessionOfRun(run.id, run.sid ?? run.sessionId);
    if (!s) return;
    if (run.status === "running") {
      // A turn the agent started by itself on the session's conversation is its newest run too.
      if (s.runId !== run.id) this.store.updateSession(s.id, { runId: run.id, lastActiveAt: this.now() });
      return;
    }
    if (s.runId !== run.id) return;
    const state = endedOf(run.status);
    // A turn that ended is unread until the page shows it (the page marks it read when it is open).
    this.store.updateSession(s.id, { state, unread: state !== "idle", lastActiveAt: this.now(), ...(run.sid ? { sid: run.sid } : {}) });
  }
}

/** Effort and permission values a session takes. */
export const isEffort = (v: unknown): v is string => typeof v === "string" && (CHAT_EFFORTS as readonly string[]).includes(v);
export const isPermission = (v: unknown): v is Permission => typeof v === "string" && (PERMISSIONS as readonly string[]).includes(v);
