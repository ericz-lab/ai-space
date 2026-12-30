import { basename } from "node:path";
import { stat } from "node:fs/promises";
import { DEVELOPER_AGENT } from "../agents/builtin.ts";
import type { RunInfo, RunNews } from "../agents/runs.ts";
import { CHAT_EFFORTS } from "../runtimes/types.ts";
import { cutText } from "../text.ts";
import { PathError, newDirectory, realDirectory } from "./paths.ts";
import type { CliView } from "./cli.ts";
import { type DevelopSession, type DevelopStore, type EndedState, type Permission, PERMISSIONS, type Project, type SessionUsage } from "./store.ts";

/**
 * The Develop page's service (docs/develop.md): projects (directories the owner added) and the
 * sessions worked in them, each with a fixed directory: the project's checkout or a worktree made
 * for it. It is also the chat route's source of a Developer turn's directory (`turn`), and follows
 * the Developer's runs to keep each session's state, newest run and unread mark.
 */

/** What the page shows of a session's state: from its newest run while it runs, else from how it ended. */
export type SessionState = "working" | "needs-you" | "done" | "failed" | "idle";

/** The worktrees service as this one needs it (worktrees/service.ts). */
export type WorktreePort = {
  /** A new worktree of `repo`, its branch `name`, from `base` (a branch, `origin/<branch>`, a commit; default: the default branch). */
  add(repo: string, name?: string, base?: string): Promise<{ id: number; path: string; branch: string }>;
  /** The branch of pull request `n` of `repo`'s GitHub repository, as `<remote>/<branch>`; refused for a fork's. */
  prBase?(repo: string, n: number): Promise<string>;
  /** The branches of `repo` (local, then remote-tracking), most recent commit first. */
  branches?(repo: string): Promise<string[]>;
  get(id: number): { path: string; branch: string; removedAt: number | null } | undefined;
  /** Make a removed worktree again on its branch (usage and status: "Recreate worktree"). */
  restore?(id: number): Promise<unknown>;
};

/** The run registry as this one needs it (agents/runs.ts). */
export type RunsPort = {
  get(id: string): RunInfo | null;
  waiting(): RunInfo[];
  watch(listener: (news: RunNews) => void): () => void;
};

// Usage and status (docs/develop.md#usage-and-status): what the service tells status.ts, and what it asks
/** A session's notice in a view: instants as UTC ISO strings. */
export type NoticeView = { kind: "budget" | "limit"; message: string; resetsAt: string | null; at: string };
export type DevelopHooks = {
  /** Before a turn starts: the refusal when the Space's budget is used up. */
  gate(id: number): Extract<TurnDir, { ok: false }> | undefined;
  started(id: number, run: Pick<RunInfo, "id">): void;
  /** A Developer run started or ended; `session` null for one no session follows (a fork). */
  runNews(run: RunInfo, session: number | null): void;
  /** The person changed the session (read, renamed, …). */
  changed(id: number, patch: { title?: string }): void;
  viewOf(id: number): { usage: SessionUsage | null; notice: NoticeView | null };
};

export type ProjectView = { id: number; path: string; name: string; pinned: boolean; createdAt: string; missing: boolean; sessions: number; /** The newest activity of any of its sessions, archived ones too; its own making before it has one. */ lastUsedAt: string };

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
  // Usage and status (docs/develop.md#usage-and-status)
  /** The running totals over the session's turns; null before its first turn ended. */
  usage: SessionUsage | null;
  /** Why it cannot go on now: the Space's budget refused its turn, or a limit stopped its last one. */
  notice: NoticeView | null;
  // Chat or CLI (docs/develop.md#chat-or-cli): open now, the stretches spent there, why it cannot open
  cli?: CliView;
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
export type TurnDir = { ok: true; cwd: string; sid: string | null; forkOf?: string; /** Rewind: the message of `forkOf` the fork ends at (`--resume-session-at`). */ forkAt?: string } | { ok: false; status: number; error: string };

const TITLE_MAX = 80;
/** A title from a first message: its first line, cut at a word when it is long. */
export function titleFrom(message: string, max = 60): string {
  const line = message.trim().split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  if (line.length <= max) return line;
  const cut = cutText(line, max);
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
      hooks?: DevelopHooks;
      // Panels: the snapshot before each turn (panels.ts, docs/develop.md#the-turn-snapshots)
      turns?: { before(s: DevelopSession): Promise<void>; started(id: number, runId: string): void };
      // Chat or CLI (cli.ts, docs/develop.md#chat-or-cli): the CLI holds the conversation while open
      cli?: { isOpen(id: number): boolean; viewOf(s: DevelopSession): CliView };
      // Rewind (docs/develop.md#checkpoints-and-rewind): no turn while a rewind changes the files, where a rewound conversation resumes
      rewind?: { busy(s: DevelopSession): string | null; forkAt(id: number): string | null; started(id: number): void; removed(s: DevelopSession): Promise<void> };
    },
  ) {
    this.stopWatching = opts.runs.watch((news) => {
      if (news.type === "run" && news.run.agent === DEVELOPER_AGENT) this.onRunNews(news.run);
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
    const of = new Map<number, DevelopSession[]>();
    for (const s of this.store.sessions()) of.set(s.projectId, [...(of.get(s.projectId) ?? []), s]);
    return Promise.all(this.store.projects().map((p) => this.projectView(p, of.get(p.id) ?? [])));
  }

  async projectView(p: Project, sessions = this.store.sessions({ projectId: p.id })): Promise<ProjectView> {
    const lastUsed = sessions.reduce((at, s) => Math.max(at, s.lastActiveAt), p.createdAt);
    return { id: p.id, path: p.path, name: p.name, pinned: p.pinned, createdAt: new Date(p.createdAt).toISOString(), missing: !(await isDir(p.path)), sessions: sessions.filter((s) => !s.archived).length, lastUsedAt: new Date(lastUsed).toISOString() };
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

  /** A new project in a folder made for it, `<parent>/<name>`; what is there already is never taken or changed. */
  async makeProject(parent: string, name: string): Promise<Project> {
    const path = await newDirectory(parent, name);
    // A project whose folder was gone has it again, and its sessions with it.
    return this.store.projectAt(path) ?? this.store.addProject(path, name);
  }

  updateProject(id: number, patch: { name?: string; pinned?: boolean }): Project {
    this.project(id);
    return this.store.updateProject(id, patch)!;
  }

  /** Forget a project and its sessions; its files, and any worktree made for it, stay on disk. */
  removeProject(id: number): { sessions: number } {
    this.project(id);
    // Rewind: the sessions' snapshots go with them.
    for (const s of this.store.sessions({ projectId: id })) void this.opts.rewind?.removed(s);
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
      ...(this.opts.hooks?.viewOf(s.id) ?? { usage: null, notice: null }),
      ...(this.opts.cli ? { cli: this.opts.cli.viewOf(s) } : {}),
    };
  }

  async views(filter: { projectId?: number; archived?: boolean } = {}): Promise<SessionView[]> {
    return Promise.all(this.store.sessions(filter).map((s) => this.view(s)));
  }

  /** A new session on a project's checkout, or on a new worktree of it (a git repository's). */
  async createSession(input: { projectId: number; mode: "checkout" | "worktree"; branch?: string; base?: string; title?: string; model?: string | null; permission?: Permission; effort?: string | null }): Promise<DevelopSession> {
    const p = this.project(input.projectId);
    if (!(await isDir(p.path))) throw new DevelopError(409, `the project's directory ${p.path} is gone`);
    let cwd = p.path;
    let worktreeId: number | null = null;
    if (input.mode === "worktree") {
      try {
        // A start point (Orca's "create from"): a branch as given, or `#<n>` for a pull request's branch.
        const pr = input.base ? /^#?(\d{1,9})$/.exec(input.base.trim()) : null;
        let base = input.base?.trim() || undefined;
        if (pr) {
          if (!this.opts.worktrees.prBase) throw new DevelopError(400, "a pull request cannot be a start point on this Space");
          base = await this.opts.worktrees.prBase(p.path, Number(pr[1]));
        }
        const w = await this.opts.worktrees.add(p.path, input.branch, base);
        cwd = w.path;
        worktreeId = w.id;
      } catch (e) {
        const status = typeof (e as { status?: unknown }).status === "number" ? (e as { status: number }).status : 400;
        throw new DevelopError(status, (e as Error).message);
      }
    }
    const made = this.store.addSession({ projectId: p.id, cwd, worktreeId, title: cutText(input.title?.trim() ?? "", TITLE_MAX), model: input.model ?? null, permission: input.permission ?? "ask", effort: input.effort ?? null });
    if (made.title) this.opts.hooks?.changed(made.id, { title: made.title });
    return made;
  }

  /** The owner's changes: title, pinned, archived, read, and the next turn's model, permission and effort. */
  updateSession(id: number, patch: { title?: string; pinned?: boolean; archived?: boolean; read?: boolean; model?: string | null; permission?: Permission; effort?: string | null }): DevelopSession {
    this.session(id);
    const updated = this.store.updateSession(id, {
      ...(patch.title !== undefined ? { title: cutText(patch.title.trim(), TITLE_MAX) } : {}),
      ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
      ...(patch.read !== undefined ? { unread: !patch.read } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.permission !== undefined ? { permission: patch.permission } : {}),
      ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
    })!;
    this.opts.hooks?.changed(id, patch.title !== undefined ? { title: patch.title } : {});
    return updated;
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
    const title = cutText(`${s.title || "Session"} (fork)`, TITLE_MAX);
    return this.store.addSession({ projectId: s.projectId, cwd: s.cwd, worktreeId: s.worktreeId, title, model: s.model, permission: s.permission, effort: s.effort, runtime: s.runtime, forkSid: s.sid });
  }

  /** Forget a session's row; its directory (a worktree too) and its transcript stay. */
  removeSession(id: number): void {
    const s = this.session(id);
    // Rewind: its snapshots and undo points go with it.
    void this.opts.rewind?.removed(s);
    this.store.removeSession(id);
  }

  // ------------------------------------------------------------------ the chat route's side

  /** The directory session `id` works in, to read from; or why there is none (an unknown session 404, a project or directory that is gone 409). */
  async dir(id: number): Promise<{ ok: true; session: DevelopSession } | Extract<TurnDir, { ok: false }>> {
    const s = this.store.session(id);
    if (!s) return { ok: false, status: 404, error: `no develop session #${id}` };
    const p = this.store.project(s.projectId);
    if (!p) return { ok: false, status: 409, error: `the project of develop session #${id} was removed` };
    if (!(await isDir(s.cwd))) return { ok: false, status: 409, error: `the directory ${s.cwd} of develop session #${id} no longer exists` };
    return { ok: true, session: s };
  }

  /**
   * The directory of a Developer turn on session `id`, with the runtime session it continues; or why
   * it cannot run (`dir`'s refusals, an open CLI, the budget, a rewind). It prepares the turn (the
   * snapshot before it), so it is only for a turn about to start.
   */
  async turn(id: number): Promise<TurnDir> {
    const at = await this.dir(id);
    if (!at.ok) return at;
    const s = at.session;
    // Chat or CLI: one writer at a time.
    if (this.opts.cli?.isOpen(id)) return { ok: false, status: 409, error: "This session is open in the CLI" };
    const refused = this.opts.hooks?.gate(id);
    if (refused) return refused;
    // Rewind: not while a rewind is changing the files.
    const busy = this.opts.rewind?.busy(s);
    if (busy) return { ok: false, status: 409, error: busy };
    // Panels: the files before the turn, kept once its run starts (`started`).
    await this.opts.turns?.before(s);
    // One that began while the snapshot was taken; it did not see this turn either, whose run does not exist yet.
    const begun = this.opts.rewind?.busy(s);
    if (begun) return { ok: false, status: 409, error: begun };
    const forkAt = !s.sid && s.forkSid ? this.opts.rewind?.forkAt(id) : null;
    return { ok: true, cwd: s.cwd, sid: s.sid, ...(!s.sid && s.forkSid ? { forkOf: s.forkSid } : {}), ...(forkAt ? { forkAt } : {}) };
  }

  /** Where a turn on a session, or on a new one of a project's own directory, would run: `turn` without the snapshot, for a process started before the message. */
  async place(on: { session: number } | { project: number }): Promise<TurnDir> {
    if ("project" in on) {
      const p = this.store.project(on.project);
      if (!p) return { ok: false, status: 404, error: `no project #${on.project}` };
      return (await isDir(p.path)) ? { ok: true, cwd: p.path, sid: null } : { ok: false, status: 409, error: `the directory ${p.path} no longer exists` };
    }
    const at = await this.dir(on.session);
    if (!at.ok) return at;
    const s = at.session;
    if (this.opts.cli?.isOpen(s.id)) return { ok: false, status: 409, error: "This session is open in the CLI" };
    const busy = this.opts.rewind?.busy(s);
    if (busy) return { ok: false, status: 409, error: busy };
    return { ok: true, cwd: s.cwd, sid: s.sid, ...(!s.sid && s.forkSid ? { forkOf: s.forkSid } : {}) };
  }

  /** A turn of the person's started on session `id`: its run is the session's newest; the first one names it. */
  started(id: number, run: Pick<RunInfo, "id" | "message" | "runtime">): void {
    const s = this.store.session(id);
    if (!s) return;
    this.store.updateSession(id, { runId: run.id, runtime: s.runtime ?? run.runtime, lastActiveAt: this.now(), unread: false, ...(s.title ? {} : { title: titleFrom(run.message) }) });
    // Panels: the snapshot taken before this turn is kept under the session's next ref.
    this.opts.turns?.started(id, run.id);
    // Rewind: the last rewind's Undo strip closes.
    this.opts.rewind?.started(id);
    this.opts.hooks?.started(id, run);
  }

  /** A run that is no turn (`RunRegistry.ask`, `refuse`) is the session's newest: the page shows what it asks or says. */
  noted(id: number, run: Pick<RunInfo, "id" | "status">): void {
    if (!this.store.session(id)) return;
    this.store.updateSession(id, { runId: run.id, lastActiveAt: this.now(), unread: false, ...(run.status === "running" ? {} : { state: endedOf(run.status) }) });
    this.opts.hooks?.started(id, run);
  }

  /** The runtime reported the turn's session: the next turn continues it. */
  sessionStarted(id: number, sid: string): void {
    if (this.store.session(id)) this.store.updateSession(id, { sid, forkSid: null });
  }

  /** The chat sessions the retention keeps for the Developer: every one a Develop session continues. */
  pinnedSessions(agent: string): string[] {
    return agent === DEVELOPER_AGENT ? this.store.sids() : [];
  }

  private onRunNews(run: RunInfo): void {
    const s = this.store.sessionOfRun(run.id, run.sid ?? run.sessionId);
    this.followRun(run, s);
    this.opts.hooks?.runNews(run, s?.id ?? null);
  }

  private followRun(run: RunInfo, s: DevelopSession | undefined): void {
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

  // Usage and status (docs/develop.md#usage-and-status)
  /** The session that continues a runtime session (a search hit's). */
  sessionOfSid(sid: string): DevelopSession | undefined {
    return this.store.sessionOfRun("", sid);
  }

  /** The project's branches, for the new-session dialog's start point; none outside a git repository. */
  async branches(projectId: number): Promise<string[]> {
    const p = this.project(projectId);
    if (!this.opts.worktrees.branches) return [];
    try {
      return await this.opts.worktrees.branches(p.path);
    } catch {
      return [];
    }
  }

  /** A worktree session whose directory was removed: make the worktree again on its branch, at the same path. */
  async recreateWorktree(id: number): Promise<DevelopSession> {
    const s = this.session(id);
    if (s.worktreeId === null) throw new DevelopError(400, "this session works on the project's checkout, not a worktree");
    if (await isDir(s.cwd)) throw new DevelopError(409, `${s.cwd} is there: nothing to recreate`);
    if (!this.opts.worktrees.restore) throw new DevelopError(501, "worktrees cannot be recreated here");
    try {
      await this.opts.worktrees.restore(s.worktreeId);
    } catch (e) {
      const status = typeof (e as { status?: unknown }).status === "number" ? (e as { status: number }).status : 400;
      throw new DevelopError(status, (e as Error).message);
    }
    if (!(await isDir(s.cwd))) throw new DevelopError(409, `the worktree is back, but ${s.cwd} is not in it`);
    this.opts.hooks?.changed(id, {});
    return this.session(id);
  }
}

/** Effort and permission values a session takes. */
export const isEffort = (v: unknown): v is string => typeof v === "string" && (CHAT_EFFORTS as readonly string[]).includes(v);
export const isPermission = (v: unknown): v is Permission => typeof v === "string" && (PERMISSIONS as readonly string[]).includes(v);
