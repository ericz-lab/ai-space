import type { Database } from "bun:sqlite";
import { type ChecksState, type GhRunner, type PrCheck, type PrChecks, type PrFound, type PrLookup, type PrState, type PrSubject, checksState, failingChecks, failingChecksMessage, lookupPr, reviewComments, reviewCommentsMessage, runGh, summarize } from "./pr.ts";
import { WorktreeError } from "./service.ts";
import type { Worktree } from "./store.ts";

/**
 * The pull requests of the worktrees (docs/worktrees.md#pull-requests): each live worktree's branch
 * is looked up with `gh` on a timer until its pull request is merged or closed, the result is kept
 * on the worktree's row, a change of state or checks is published as `space/worktree.pr`, failing
 * checks and a merge are notified with the topic as the reply target, and the failing checks or the
 * unresolved review comments are sent to the topic as one message when the person asks.
 *
 * Pacing: one lookup at a time per repository; a worktree is due by what it waits for (a minute while
 * checks run, five while a PR is open and settled, five then thirty while no PR is there yet); an
 * error backs off doubling to an hour; `gh` missing, signed out or rate-limited holds every lookup for
 * a while (each new hold logged once). A manual refresh goes through the same queue and past a hold.
 */

/** A worktree's pull request as the routes answer it (`WorktreeView.pr`). */
export type PrView = {
  /** What the last lookup found, or why it could not look (pr.ts `PrLookup`). */
  lookup: PrLookup;
  /** The lookup's complaint, for a state other than `found` and `none`. */
  error: string | null;
  number: number | null;
  url: string | null;
  title: string | null;
  state: PrState | null;
  /** The head commit's checks; null before a PR was found. */
  checks: PrChecks | null;
  checksState: ChecksState;
  /** When `gh` was last asked (ISO). */
  checkedAt: string;
  /** Still looked up on the timer: not removed, and its PR (if any) neither merged nor closed. */
  following: boolean;
};

type Rec = { number: number | null; url: string | null; title: string | null; state: PrState | null; checks: PrChecks | null; checkedAt: number; lookup: PrLookup; error: string | null };
type Row = { id: number; repo: string; branch: string; created_at: number; removed_at: number | null; pr_number: number | null; pr_url: string | null; pr_state: string | null; pr_title: string | null; pr_checks_passing: number | null; pr_checks_failing: number | null; pr_checks_pending: number | null; pr_checked_at: number | null; pr_lookup: string | null; pr_error: string | null };

const STATES: readonly PrState[] = ["open", "draft", "merged", "closed"];
const LOOKUPS: readonly PrLookup[] = ["found", "none", "gh-missing", "signed-out", "no-github", "rate-limited", "error"];
/** Ends following: nothing more will change by itself. */
const ENDED = new Set<PrState>(["merged", "closed"]);
/** Failures of `gh` itself, not of one repository: every lookup waits. */
const HOLDS = new Set<PrLookup>(["gh-missing", "signed-out", "rate-limited"]);

const MIN = 60_000;
export const PR_PACE = {
  /** How often the timer looks for due worktrees. */
  tickMs: 30_000,
  checksRunning: MIN,
  open: 5 * MIN,
  /** No PR yet, in a worktree's first day; then `noneLater`. */
  noneNew: 5 * MIN,
  noneLater: 30 * MIN,
  noGithub: 6 * 60 * MIN,
  /** An error's wait: one minute doubled per failure in a row, at most `maxBackoff`. */
  maxBackoff: 60 * MIN,
  /** The first hold for `gh` missing or signed out, and for a rate limit; doubled per hold in a row, at most `maxBackoff`. */
  holdGh: 30 * MIN,
  holdRate: 15 * MIN,
};

export type WorktreePrsOptions = {
  db: Database;
  /** The worktree record, for a manual refresh and a send. */
  worktree: (id: number) => Worktree | undefined;
  gh?: GhRunner;
  publish?: (name: string, data: Record<string, unknown>) => void;
  /** A notification about a worktree's PR; `topic` is its reply target. */
  notify?: (n: { level: "warn" | "info"; title: string; text: string; url: string; key: string; topic?: number }) => Promise<void>;
  /** Write `text` into the topic as one order (steered into its running turn, else its next turn); the order's number. */
  send?: (topicId: number, text: string) => Promise<number>;
  log?: (line: string) => void;
  now?: () => number;
  /** The timer (every `PR_PACE.tickMs`); false in tests, which call `tick()`. */
  ticker?: boolean;
};

export class WorktreePrs {
  private readonly gh: GhRunner;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly queues = new Map<string, Promise<unknown>>();
  /** Errors in a row per worktree, for the backoff. */
  private readonly failures = new Map<number, number>();
  private hold: { lookup: PrLookup; until: number; count: number } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking: Promise<void> | null = null;

  constructor(private readonly opts: WorktreePrsOptions) {
    this.gh = opts.gh ?? runGh;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((l) => console.log(`[worktrees] ${l}`));
  }

  start(): void {
    if (this.opts.ticker === false || this.timer) return;
    this.timer = setInterval(() => void this.tick(), PR_PACE.tickMs);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The PR as last looked up; undefined while it never was. */
  view(id: number): PrView | undefined {
    const row = this.row(id);
    if (!row || row.pr_checked_at === null) return undefined;
    const r = recOf(row);
    return { lookup: r.lookup, error: r.error, number: r.number, url: r.url, title: r.title, state: r.state, checks: r.checks, checksState: checksState(r.checks), checkedAt: new Date(r.checkedAt).toISOString(), following: row.removed_at === null && !(r.state && ENDED.has(r.state)) };
  }

  /** Look up the worktrees that are due, one at a time per repository. A tick still running is not started twice. */
  tick(): Promise<void> {
    this.ticking ??= this.runTick().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  /** Look the PR up now (the person's or the turn's refresh): past any hold and any wait, in the repository's queue. */
  async refresh(id: number): Promise<PrView> {
    const w = this.opts.worktree(id);
    if (!w) throw new WorktreeError(404, `unknown worktree ${id}`);
    await this.serial(w.repo, () => this.lookup(w));
    return this.view(id)!;
  }

  /**
   * develop/fix-ui: `refresh`, also answering the head commit's checks one by one, which the row does
   * not keep (it keeps the counts). For a page that lists them on demand: the timer never reads the list.
   * `checks` is null when the lookup found no pull request or could not look.
   */
  async refreshChecks(id: number): Promise<{ view: PrView; checks: PrCheck[] | null }> {
    const w = this.opts.worktree(id);
    if (!w) throw new WorktreeError(404, `unknown worktree ${id}`);
    const r = await this.serial(w.repo, () => this.lookup(w));
    return { view: this.view(id)!, checks: r.lookup === "found" ? r.pr.checks : null };
  }

  /** Read the failing checks with their logs' ends and write them into the topic as one message. */
  async sendFailingChecks(id: number): Promise<{ order: number; checks: string[] }> {
    const { w, topic, pr } = await this.forSending(id);
    const failing = await failingChecks(this.gh, w.repo, pr.checks);
    if (!failing.length) throw new WorktreeError(409, `pull request #${pr.number} has no failing check now`, "no-failing-checks");
    const order = await this.opts.send!(topic, failingChecksMessage(subject(w, pr), failing));
    return { order, checks: failing.map((c) => c.name) };
  }

  /** Read the unresolved review comments and write them into the topic as one message. */
  async sendReviewComments(id: number): Promise<{ order: number; comments: number }> {
    const { w, topic, pr } = await this.forSending(id);
    const r = await reviewComments(this.gh, w.repo, pr.url);
    if (!r.ok) throw new WorktreeError(r.lookup === "error" ? 502 : 409, `the review comments could not be read: ${r.error}`, r.lookup);
    const n = r.threads.length + r.reviews.length;
    if (!n) throw new WorktreeError(409, `pull request #${pr.number} has no unresolved review comment`, "no-comments");
    const order = await this.opts.send!(topic, reviewCommentsMessage(subject(w, pr), r.threads, r.reviews, r.cut));
    return { order, comments: n };
  }

  // ---------------------------------------------------------------- internals

  private async forSending(id: number): Promise<{ w: Worktree; topic: number; pr: PrFound }> {
    const w = this.opts.worktree(id);
    if (!w) throw new WorktreeError(404, `unknown worktree ${id}`);
    if (w.topicId === null || !this.opts.send) throw new WorktreeError(409, `worktree #${id} belongs to no topic: there is no agent to send to`, "no-topic");
    const r = await this.serial(w.repo, () => this.lookup(w));
    if (r.lookup !== "found") throw new WorktreeError(409, r.lookup === "none" ? `the branch ${w.branch} has no pull request` : `the pull request could not be read: ${r.error}`, r.lookup);
    return { w, topic: w.topicId, pr: r.pr };
  }

  private async runTick(): Promise<void> {
    const now = this.now();
    if (this.hold && now < this.hold.until) return;
    const due = this.followed().filter((r) => now >= this.dueAt(r));
    const byRepo = new Map<string, Row[]>();
    for (const r of due) byRepo.set(r.repo, [...(byRepo.get(r.repo) ?? []), r]);
    await Promise.all(
      [...byRepo].map(([repo, rows]) =>
        this.serial(repo, async () => {
          for (const r of rows) {
            if (this.hold && this.now() < this.hold.until) return;
            const w = this.opts.worktree(r.id);
            if (w && w.removedAt === null) await this.lookup(w);
          }
        }),
      ),
    );
  }

  /** When a followed worktree is looked up next. */
  private dueAt(r: Row): number {
    if (r.pr_checked_at === null) return 0;
    const rec = recOf(r);
    let wait: number;
    switch (rec.lookup) {
      case "found":
        wait = rec.checks?.pending ? PR_PACE.checksRunning : PR_PACE.open;
        break;
      case "none":
        wait = rec.checkedAt - r.created_at < 24 * 60 * MIN ? PR_PACE.noneNew : PR_PACE.noneLater;
        break;
      case "no-github":
        wait = PR_PACE.noGithub;
        break;
      case "error":
        wait = Math.min(PR_PACE.maxBackoff, MIN * 2 ** (this.failures.get(r.id) ?? 1));
        break;
      default:
        // A hold's own wait decides; once it is over, the row is due.
        wait = 0;
    }
    return rec.checkedAt + wait;
  }

  /** One `gh pr view`, kept on the row; a change published, notified when it matters. */
  private async lookup(w: Worktree): Promise<{ lookup: "found"; pr: PrFound } | { lookup: Exclude<PrLookup, "found">; error: string }> {
    const result = await lookupPr(this.gh, w.repo, w.branch);
    const now = this.now();
    const prevRow = this.row(w.id);
    const prev = prevRow && prevRow.pr_checked_at !== null ? recOf(prevRow) : undefined;
    const next: Rec =
      result.lookup === "found"
        ? { number: result.pr.number, url: result.pr.url, title: result.pr.title, state: result.pr.state, checks: summarize(result.pr.checks), checkedAt: now, lookup: "found", error: null }
        : // A lookup that could not look keeps what was known of the PR.
          { number: prev?.number ?? null, url: prev?.url ?? null, title: prev?.title ?? null, state: prev?.state ?? null, checks: prev?.checks ?? null, checkedAt: now, lookup: result.lookup, error: result.lookup === "none" ? null : result.error };
    this.write(w.id, next);
    this.pace(w.id, result.lookup, result.lookup === "found" ? "" : result.error, now);
    if (result.lookup === "found") this.changed(w, prev, next, result.pr);
    return result;
  }

  /** Backoff and holds after a lookup; a hold starting or ending is logged once. */
  private pace(id: number, lookup: PrLookup, error: string, now: number): void {
    if (lookup === "error") this.failures.set(id, (this.failures.get(id) ?? 0) + 1);
    else this.failures.delete(id);
    if (HOLDS.has(lookup)) {
      // Lookups that were already running when the hold began do not lengthen it.
      if (this.hold?.lookup === lookup && now < this.hold.until) return;
      const count = this.hold?.lookup === lookup ? this.hold.count + 1 : 1;
      const base = lookup === "rate-limited" ? PR_PACE.holdRate : PR_PACE.holdGh;
      const wait = Math.min(PR_PACE.maxBackoff, base * 2 ** (count - 1));
      if (this.hold?.lookup !== lookup) this.log(`pull requests: ${error}; looking again in ${Math.round(wait / MIN)} min`);
      this.hold = { lookup, until: now + wait, count };
    } else if (lookup !== "error" && lookup !== "no-github" && this.hold) {
      this.log("pull requests: gh answers again");
      this.hold = null;
    }
  }

  private changed(w: Worktree, prev: Rec | undefined, next: Rec, pr: PrFound): void {
    const was = prev && prev.number === next.number ? { state: prev.state, checks: checksState(prev.checks) } : null;
    const checks = checksState(next.checks);
    if (was && was.state === next.state && was.checks === checks) return;
    this.opts.publish?.("worktree.pr", {
      id: w.id,
      repo: w.repo,
      branch: w.branch,
      ...(w.topicId !== null ? { topic: w.topicId } : {}),
      number: pr.number,
      url: pr.url,
      title: pr.title.slice(0, 200),
      state: pr.state,
      checks,
      passing: next.checks!.passing,
      failing: next.checks!.failing,
      pending: next.checks!.pending,
      was,
    });
    const topic = w.topicId !== null ? { topic: w.topicId } : {};
    if (checks === "failing" && was?.checks !== "failing" && !ENDED.has(pr.state)) {
      const names = pr.checks.filter((c) => c.bucket === "fail").map((c) => c.name);
      const shown = names.slice(0, 5).join(", ") + (names.length > 5 ? `, and ${names.length - 5} more` : "");
      void this.opts
        .notify?.({ level: "warn", title: `Checks failing: #${pr.number} ${pr.title}`.slice(0, 120), text: `${names.length} failing on ${w.branch}: ${shown}.${w.topicId !== null ? " Reply here to tell the agent, or press Send failing checks on the topic's worktree." : ""}`, url: pr.url, key: `worktree-pr:${w.id}:failing`, ...topic })
        .catch(() => {});
    }
    if (pr.state === "merged" && (was?.state === "open" || was?.state === "draft")) {
      void this.opts
        .notify?.({ level: "info", title: `Merged: #${pr.number} ${pr.title}`.slice(0, 120), text: `The branch ${w.branch} is merged. Its worktree #${w.id} can be removed (space worktree rm ${w.id}).`, url: pr.url, key: `worktree-pr:${w.id}:merged`, ...topic })
        .catch(() => {});
    }
  }

  // ---------------------------------------------------------------- the row

  private row(id: number): Row | undefined {
    return this.opts.db.query<Row, [number]>("SELECT * FROM worktrees WHERE id = ?").get(id) ?? undefined;
  }

  /** Worktrees not removed whose PR is not merged or closed (or not found yet). */
  private followed(): Row[] {
    return this.opts.db.query<Row, []>("SELECT * FROM worktrees WHERE removed_at IS NULL AND (pr_state IS NULL OR pr_state IN ('open', 'draft')) ORDER BY id").all();
  }

  private write(id: number, r: Rec): void {
    this.opts.db
      .query("UPDATE worktrees SET pr_number = ?, pr_url = ?, pr_state = ?, pr_title = ?, pr_checks_passing = ?, pr_checks_failing = ?, pr_checks_pending = ?, pr_checked_at = ?, pr_lookup = ?, pr_error = ? WHERE id = ?")
      .run(r.number, r.url, r.state, r.title, r.checks?.passing ?? null, r.checks?.failing ?? null, r.checks?.pending ?? null, r.checkedAt, r.lookup, r.error, id);
  }

  private serial<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(repo) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => {});
    this.queues.set(repo, settled);
    void settled.then(() => {
      if (this.queues.get(repo) === settled) this.queues.delete(repo);
    });
    return next;
  }
}

function recOf(r: Row): Rec {
  const state = STATES.find((s) => s === r.pr_state) ?? null;
  const lookup = LOOKUPS.find((s) => s === r.pr_lookup) ?? "none";
  const checks = r.pr_checks_passing === null ? null : { passing: r.pr_checks_passing, failing: r.pr_checks_failing ?? 0, pending: r.pr_checks_pending ?? 0 };
  return { number: r.pr_number, url: r.pr_url, title: r.pr_title, state, checks, checkedAt: r.pr_checked_at ?? 0, lookup, error: r.pr_error };
}

function subject(w: Worktree, pr: PrFound): PrSubject {
  return { worktreeId: w.id, branch: w.branch, path: w.path, number: pr.number, title: pr.title, url: pr.url };
}
