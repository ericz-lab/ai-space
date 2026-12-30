import type { Database } from "bun:sqlite";
import { excerptOf } from "../worktrees/diff.ts";
import { git } from "../worktrees/git.ts";
import { reviewMessageOf } from "../worktrees/comments.ts";
import { type PrView, judge } from "../worktrees/pr-service.ts";
import { type GhRunner, type PrFound, type PrLookupResult, checksState, failingChecks, failingChecksMessage, lookupPr, reviewComments, reviewCommentsMessage, runGh, summarize } from "../worktrees/pr.ts";
// The checks by name (docs/develop.md#panels)
import { type CheckPick, type CheckView, type PrCheck, checkViews, pickedFailing } from "../worktrees/pr.ts";
import type { Worktree } from "../worktrees/store.ts";
import { ChangesError, type ChangesTarget, type GitFacts, type Scope, defaultBranch, gitFacts, sessionDiff } from "./changes.ts";
import { type DevelopComment, DevelopCommentStore } from "./comments.ts";
import { downloadFile, FILE_LIMITS, listTree, rawImage, readFile } from "./files.ts";
import { prune } from "./rewind.ts";
import type { MissedSnapshot } from "./rewind-service.ts";
import { type Prepared, prepare, record } from "./snapshots.ts";
import { linesText } from "../worktrees/seen-lines.ts";
import { forkOf } from "../worktrees/base.ts";
import type { DevelopSession } from "./store.ts";

/**
 * The server side of the Develop page's panels (docs/develop.md#panels): changes in three scopes with
 * the person's comments on them, the files, the pull request, and the snapshot taken before each turn.
 * What goes to the agent (the comments, the failing checks, the review comments) is answered as one
 * message for the page to send to the session, the way the person's own message goes: a steer while a
 * turn runs, the next turn otherwise. Nothing here commits, pushes or writes a file of the session's: handing the work in is handin.ts.
 */

export const MAX_COMMENT = 4_000;
const MAX_RANGE = 500;

/** The pull request tracker as this one needs it (worktrees/pr-service.ts). */
export type PrTrackerPort = { view(id: number): PrView | undefined; refresh(id: number): Promise<PrView>; /** The refresh with the checks one by one; absent: the tab lists none. */ refreshChecks?(id: number): Promise<{ view: PrView; checks: PrCheck[] | null }> };

export type PanelServiceOptions = {
  db: Database;
  /** The session, or a 404 (DevelopService.session). */
  session: (id: number) => DevelopSession;
  worktree: (id: number) => Worktree | undefined;
  prs?: PrTrackerPort;
  gh?: GhRunner;
  /** A turn started without a snapshot: kept for the page to say so. */
  missed?: (sessionId: number, m: MissedSnapshot) => void;
  /** How long a turn waits for its snapshot; default `SNAPSHOT_WAIT_MS`. */
  snapshotWaitMs?: number;
  log?: (line: string) => void;
  now?: () => number;
};

/** A session's pull request as the tab shows it: from the tracker for a worktree, looked up the same way for a checkout. */
export type SessionPr = { kind: "worktree" | "checkout"; branch: string | null; pr: PrView | null; /** The checks by name, as the tab's last refresh read them (`at`); absent before one. */ checkList?: { at: string; checks: CheckView[] } };

/** A snapshot that takes longer than this lets the turn start without one. */
const SNAPSHOT_WAIT_MS = 15_000;

export class PanelService {
  readonly comments: DevelopCommentStore;
  private readonly gh: GhRunner;
  private readonly now: () => number;
  /** The tree taken before a turn, until the turn's run is known (`started`). */
  private readonly pending = new Map<number, Prepared>();
  /** Why the turn about to start has no snapshot. */
  private readonly missing = new Map<number, Omit<MissedSnapshot, "runId">>();
  /** The last lookup of a checkout session's pull request (a worktree's is on its row). */
  private readonly prs = new Map<number, { branch: string; view: PrView; held: string | null }>();
  /** The commits of ended pull requests, for `judge`. */
  private readonly prCommits = new Map<string, string[]>();
  /** The checks by name a refresh read, per session; read again only on the tab's refresh, never by a timer. */
  private readonly checkLists = new Map<number, { at: string; checks: CheckView[] }>();

  constructor(private readonly opts: PanelServiceOptions) {
    this.comments = new DevelopCommentStore(opts.db, opts.now);
    this.gh = opts.gh ?? runGh;
    this.now = opts.now ?? Date.now;
  }

  private log(line: string) {
    (this.opts.log ?? ((l) => console.log(`[develop] ${l}`)))(line);
  }

  target(id: number): ChangesTarget & { session: DevelopSession; worktreeRecord: Worktree | undefined } {
    const session = this.opts.session(id);
    const w = session.worktreeId !== null ? this.opts.worktree(session.worktreeId) : undefined;
    return { id, cwd: session.cwd, worktree: w ? { baseRef: w.baseRef, baseSha: w.baseSha } : undefined, session, worktreeRecord: w };
  }

  // ------------------------------------------------------------------ the turn snapshots

  /**
   * Before a turn of session `s` (DevelopService.turn): the files as they are, written as a tree; kept
   * as the session's next snapshot once the turn's run is known. Never fails the turn: an error, or a
   * snapshot slower than `SNAPSHOT_WAIT_MS`, is logged, said on the page, and the turn goes on without one.
   */
  async beforeTurn(s: Pick<DevelopSession, "id" | "cwd">): Promise<void> {
    this.pending.delete(s.id);
    this.missing.delete(s.id);
    const at = this.now();
    const wait = this.opts.snapshotWaitMs ?? SNAPSHOT_WAIT_MS;
    const taking = prepare(s.cwd, this.now).then(
      (p) => p,
      (e: Error) => {
        this.log(`session ${s.id}: no snapshot before this turn: ${e.message}`);
        return "failed" as const;
      },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((res) => {
      timer = setTimeout(() => res("late"), wait);
    });
    const p = await Promise.race([taking, late]);
    clearTimeout(timer);
    if (p === "late") this.log(`session ${s.id}: the snapshot took longer than ${wait / 1000}s; this turn has none`);
    if (p === "late" || p === "failed") this.missing.set(s.id, { at, why: p });
    else if (p) this.pending.set(s.id, p);
  }

  /** The turn's run started: keep its snapshot under the session's next ref and drop the oldest beyond the cap. A fork or a refused turn never gets here, and its tree is let go. */
  async turnStarted(sessionId: number, runId: string): Promise<void> {
    const missing = this.missing.get(sessionId);
    this.missing.delete(sessionId);
    if (missing) this.opts.missed?.(sessionId, { runId, ...missing });
    const p = this.pending.get(sessionId);
    if (!p) return;
    this.pending.delete(sessionId);
    try {
      await record(p, sessionId, runId);
      await prune(p.top, sessionId);
    } catch (e) {
      this.log(`session ${sessionId}: the snapshot of run ${runId} was not kept: ${(e as Error).message}`);
    }
  }

  // ------------------------------------------------------------------ changes

  /** The header and the badges: git's facts, and the pull request's checks as last known (no lookup). */
  async facts(id: number): Promise<GitFacts & { pr: { number: number | null; checks: ReturnType<typeof checksState> } | null }> {
    const t = this.target(id);
    const facts = await gitFacts(t);
    const pr = this.knownPr(t.session, facts.git ? facts.branch : null);
    return { ...facts, pr: pr ? { number: pr.number, checks: pr.checksState } : null };
  }

  diff(id: number, scope: Scope, turn?: number) {
    return sessionDiff(this.target(id), scope, turn === undefined ? {} : { turn });
  }

  async addComment(id: number, c: { scope: Scope; turn?: number; path: string; oldPath?: string; side: "old" | "new"; startLine: number; endLine: number; body: string; /** The lines as the person saw them (`seenText`). */ seen?: string }): Promise<DevelopComment> {
    const body = c.body.trim();
    if (!body) throw new ChangesError(400, "the comment is empty");
    if (body.length > MAX_COMMENT) throw new ChangesError(400, `the comment is ${body.length} characters; the limit is ${MAX_COMMENT}`);
    if (!c.path || c.path.length > 4096) throw new ChangesError(400, "path must name a file of the diff");
    if (!Number.isInteger(c.startLine) || !Number.isInteger(c.endLine) || c.startLine < 1 || c.endLine < c.startLine) throw new ChangesError(400, "start and end must be line numbers, start not after end");
    if (c.endLine - c.startLine + 1 > MAX_RANGE) throw new ChangesError(400, `a comment covers at most ${MAX_RANGE} lines`);
    const d = await sessionDiff(this.target(id), c.scope, { ...(c.turn !== undefined ? { turn: c.turn } : {}), only: c.oldPath ? [c.oldPath, c.path] : [c.path] });
    const file = d.files.find((f) => f.path === c.path);
    if (!file) throw new ChangesError(400, `${c.path} is not in this diff`, "not-in-diff");
    const ex = excerptOf(file, c.side, c.startLine, c.endLine);
    if (!ex) throw new ChangesError(400, `those lines of ${c.path} are not in one hunk of the diff`, "not-in-diff");
    // The file was written again since the page read it: these numbers are other lines now.
    if (c.seen !== undefined && c.seen !== linesText(ex.hunk.lines, ex.from, ex.to)) throw new ChangesError(409, `those lines of ${c.path} changed since they were shown: look at them again`, "stale");
    return this.comments.create({ sessionId: id, scope: c.scope, turn: c.scope === "turn" ? d.turn : null, path: c.path, oldPath: file.oldPath ?? null, side: c.side, startLine: c.startLine, endLine: c.endLine, body, hunk: ex.text });
  }

  editComment(id: number, cid: number, body: string): DevelopComment {
    this.own(id, cid);
    const text = body.trim();
    if (!text) throw new ChangesError(400, "the comment is empty: delete it instead");
    if (text.length > MAX_COMMENT) throw new ChangesError(400, `the comment is ${text.length} characters; the limit is ${MAX_COMMENT}`);
    return this.comments.edit(cid, text)!;
  }

  removeComment(id: number, cid: number): void {
    this.own(id, cid);
    this.comments.remove(cid);
  }

  /**
   * Every draft as one message to the session, in `reviewMessage`'s format (worktrees/comments.ts),
   * and their ids; nothing is marked until the page says the message went (`markSent`). 409 `no-drafts`.
   */
  async commentsMessage(id: number): Promise<{ message: string; ids: number[] }> {
    const t = this.target(id);
    const drafts = this.comments.list(id).filter((c) => c.state === "draft");
    if (!drafts.length) throw new ChangesError(409, "there is no draft comment to send", "no-drafts");
    const facts = await gitFacts(t);
    const branch = facts.git ? (facts.branch ? `branch ${facts.branch}` : "HEAD detached") : "not a git repository";
    const scopes = [...new Set(drafts.map((c) => (c.scope === "turn" ? `turn ${c.turn ?? "?"}'s changes` : c.scope === "base" ? "the changes against the base" : "the uncommitted changes")))].join(", ");
    try {
      const message = reviewMessageOf(
        {
          what: `this session's changes`,
          where: `Directory: ${t.cwd} (${branch}); the line numbers are those of the diff the comments were written on (${scopes}).`,
          ask: "Change the code there as the comments ask, check it, and say in your reply what you did about each.",
        },
        drafts,
      );
      return { message, ids: drafts.map((c) => c.id) };
    } catch (e) {
      const status = typeof (e as { status?: unknown }).status === "number" ? (e as { status: number }).status : 400;
      throw new ChangesError(status, (e as Error).message, "too-long");
    }
  }

  markSent(id: number, ids: number[]): number {
    this.opts.session(id);
    return this.comments.markSent(id, ids);
  }

  private own(id: number, cid: number): DevelopComment {
    this.opts.session(id);
    const c = this.comments.get(cid);
    if (!c || c.sessionId !== id) throw new ChangesError(404, `this session has no comment ${cid}`);
    return c;
  }

  // ------------------------------------------------------------------ files

  tree(id: number, path: string) {
    return listTree(this.target(id).cwd, path);
  }
  file(id: number, path: string) {
    return readFile(this.target(id).cwd, path);
  }
  download(req: Request, id: number, path: string) {
    return downloadFile(req, this.target(id).cwd, path);
  }
  raw(id: number, path: string) {
    return rawImage(this.target(id).cwd, path);
  }
  readonly fileLimits = FILE_LIMITS;

  // ------------------------------------------------------------------ the pull request

  /** As last looked up; a checkout's only for the branch it was looked up for, since a checkout changes branch. */
  private knownPr(s: DevelopSession, branch: string | null): PrView | null {
    if (s.worktreeId !== null) return this.opts.prs?.view(s.worktreeId) ?? null;
    const known = this.prs.get(s.id);
    return known && known.branch === branch ? known.view : null;
  }

  /** The pull request of the session's `branch` as last looked up; null before a lookup (handin.ts). */
  lastPr(id: number, branch: string | null): PrView | null {
    const t = this.target(id);
    return t.worktreeRecord && t.worktreeRecord.branch !== branch ? null : this.knownPr(t.session, branch);
  }

  private async branchOf(cwd: string): Promise<string | null> {
    const r = await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    return r.code === 0 && r.out ? r.out : null;
  }

  /** What is known of the session's pull request, without asking GitHub. */
  async pr(id: number): Promise<SessionPr> {
    const t = this.target(id);
    const kind = t.worktreeRecord ? "worktree" : "checkout";
    const branch = t.worktreeRecord?.branch ?? (await this.branchOf(t.cwd));
    const pr = this.knownPr(t.session, branch);
    const list = pr ? this.checkLists.get(id) : undefined;
    return { kind, branch, pr, ...(list ? { checkList: list } : {}) };
  }

  /** Keep the list a lookup read; none when it found no pull request; the last one when it could not look. */
  private keepChecks(id: number, lookup: string, checks: PrCheck[] | null): { checkList?: { at: string; checks: CheckView[] } } {
    if (checks) this.checkLists.set(id, { at: new Date(this.now()).toISOString(), checks: checkViews(checks) });
    else if (lookup === "none") this.checkLists.delete(id);
    const list = this.checkLists.get(id);
    return list ? { checkList: list } : {};
  }

  /**
   * The pull request of the session's branch, found by the branch's name; an ended one only when it holds
   * the branch's own work (`judge`): names are used again. `held` is the newest commit of the branch in it.
   */
  private async ownPr(t: ReturnType<PanelService["target"]>, branch: string): Promise<{ found: PrLookupResult; held: string | null }> {
    const w = t.worktreeRecord;
    const repo = w?.repo ?? t.cwd;
    const found = await lookupPr(this.gh, repo, branch);
    if (found.lookup !== "found") return { found, held: null };
    const before = w ? this.opts.prs?.view(w.id) : this.knownPr(t.session, branch);
    const held = w ? before?.held : this.prs.get(t.id)?.held;
    const dflt = w ? null : await defaultBranch(t.cwd);
    const baseSha = w ? w.baseSha : dflt && (await forkOf(t.cwd, dflt));
    const j = await judge(this.gh, { repo, branch, baseSha }, found.pr, (before?.number === found.pr.number && held) || null, this.prCommits);
    if ("lookup" in j) return { found: j, held: null };
    if (!j.mine) return { found: { lookup: "none", error: `#${found.pr.number} is ${found.pr.state} and holds no commit of this branch` }, held: null };
    return { found, held: j.held };
  }

  /** Look the pull request up now: through the worktrees' tracker for a worktree, with the same `gh pr view` for the checkout's branch. */
  async refreshPr(id: number): Promise<SessionPr> {
    const t = this.target(id);
    if (t.worktreeRecord && this.opts.prs) {
      if (!this.opts.prs.refreshChecks) return { kind: "worktree", branch: t.worktreeRecord.branch, pr: await this.opts.prs.refresh(t.worktreeRecord.id) };
      const r = await this.opts.prs.refreshChecks(t.worktreeRecord.id);
      return { kind: "worktree", branch: t.worktreeRecord.branch, pr: r.view, ...this.keepChecks(id, r.view.lookup, r.checks) };
    }
    const branch = await this.branchOf(t.cwd);
    if (!branch) throw new ChangesError(409, "HEAD is detached: there is no branch to look a pull request up for", "detached");
    const { found: r, held } = await this.ownPr(t, branch);
    const prev = this.knownPr(t.session, branch);
    const at = new Date(this.now()).toISOString();
    const view: PrView =
      r.lookup === "found"
        ? { lookup: "found", error: null, number: r.pr.number, url: r.pr.url, title: r.pr.title, state: r.pr.state, checks: summarize(r.pr.checks), checksState: checksState(summarize(r.pr.checks)), checkedAt: at, following: false }
        : { lookup: r.lookup, error: r.lookup === "none" ? null : r.error, number: r.lookup === "none" ? null : prev?.number ?? null, url: r.lookup === "none" ? null : prev?.url ?? null, title: r.lookup === "none" ? null : prev?.title ?? null, state: r.lookup === "none" ? null : prev?.state ?? null, checks: r.lookup === "none" ? null : prev?.checks ?? null, checksState: r.lookup === "none" ? "none" : prev?.checksState ?? "none", checkedAt: at, following: false };
    // A lookup that could not look keeps what was known.
    const was = this.prs.get(id);
    this.prs.set(id, { branch, view, held: r.lookup === "found" || r.lookup === "none" ? held : was?.branch === branch ? was.held : null });
    return { kind: "checkout", branch, pr: view, ...this.keepChecks(id, r.lookup, r.lookup === "found" ? r.pr.checks : null) };
  }

  /**
   * The failing checks, or the unresolved review comments, as one message for this session.
   * `picks` sends only those failing checks (the ones the person ticked); absent, all of them.
   */
  async prMessage(id: number, what: "checks" | "comments", picks?: CheckPick[]): Promise<{ message: string; count: number }> {
    const t = this.target(id);
    const repo = t.worktreeRecord?.repo ?? t.cwd;
    const branch = t.worktreeRecord?.branch ?? (await this.branchOf(t.cwd));
    if (!branch) throw new ChangesError(409, "HEAD is detached: there is no branch to look a pull request up for", "detached");
    const { found: r } = await this.ownPr(t, branch);
    if (r.lookup !== "found") throw new ChangesError(409, r.lookup === "none" ? `the branch ${branch} has no pull request` : `the pull request could not be read: ${r.error}`, r.lookup);
    const pr: PrFound = r.pr;
    const subject = { worktreeId: t.worktreeRecord?.id ?? null, branch, path: t.cwd, number: pr.number, title: pr.title, url: pr.url };
    if (what === "checks") {
      const failing = await failingChecks(this.gh, repo, pickedFailing(pr.checks, picks));
      if (!failing.length) throw new ChangesError(409, picks ? `none of the ticked checks of pull request #${pr.number} fails now` : `pull request #${pr.number} has no failing check now`, "no-failing-checks");
      return { message: failingChecksMessage(subject, failing), count: failing.length };
    }
    const c = await reviewComments(this.gh, repo, pr.url);
    if (!c.ok) throw new ChangesError(c.lookup === "error" ? 502 : 409, `the review comments could not be read: ${c.error}`, c.lookup);
    const n = c.threads.length + c.reviews.length;
    if (!n) throw new ChangesError(409, `pull request #${pr.number} has no unresolved review comment`, "no-comments");
    return { message: reviewCommentsMessage(subject, c.threads, c.reviews, c.cut), count: n };
  }
}
