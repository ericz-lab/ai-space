import type { Database } from "bun:sqlite";
import { type GhRunner, type GhState, IssueError, type IssueRef, fetchIssue, ghRunner, ghStatus, issueClientId, issueLabel, issueOrderText, issueTopicTitle, listLabelled, parseIssueRef, parseRepo, topicIssueOf } from "./issues.ts";
import type { OrdersService } from "./service.ts";
import type { OrdersStore } from "./store.ts";
import { type Order, OrdersError, type Topic, type TopicIssue } from "./types.ts";

/**
 * Orders from GitHub issues (docs/orders.md#issues): `fromIssue` opens a topic from one issue (or answers
 * the open topic it already has), and the watcher polls the repositories the person added for open issues
 * with a label and opens a topic for each new one. Nothing is written to GitHub.
 *
 * The watcher is the orders service's own ticker, not a scheduler task: it needs the orders service in
 * process and remembers what it has seen in `space.db`. It does nothing until a repository is added. Each
 * repository is polled every `every` minutes (default 10), one at a time, at most `MAX_NEW_PER_POLL` new
 * topics per poll (the rest wait for the next one); `gh` missing, signed out or rate limited is the
 * repository's reported state, and the next poll waits longer (an hour after a rate limit).
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS order_issue_watches (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  repo       TEXT NOT NULL,
  label      TEXT NOT NULL,
  plan       INTEGER NOT NULL DEFAULT 1,
  to_role    TEXT,
  every_ms   INTEGER NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_at    INTEGER,
  next_at    INTEGER,
  state      TEXT,
  error      TEXT NOT NULL DEFAULT '',
  errors     INTEGER NOT NULL DEFAULT 0,
  opened     INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS order_issue_watches_repo ON order_issue_watches(repo);
CREATE TABLE IF NOT EXISTS order_issue_seen (
  repo     TEXT NOT NULL,
  number   INTEGER NOT NULL,
  topic_id INTEGER,
  seen_at  INTEGER NOT NULL,
  note     TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (repo, number)
);
`;

/** The label a watched repository's issues carry to become a topic, unless the person names another. */
export const DEFAULT_ISSUE_LABEL = "space";
export const DEFAULT_EVERY_MINUTES = 10;
export const MIN_EVERY_MINUTES = 5;
export const MAX_EVERY_MINUTES = 1440;
/** New topics one poll of one repository opens at most; the rest wait for the next poll. */
export const MAX_NEW_PER_POLL = 3;
/** Open labelled issues one poll reads, newest first; when those are all seen and there are more, up to `LIST_ALL`. */
export const LIST_LIMIT = 50;
export const LIST_ALL = 1_000;
export const MAX_WATCHES = 20;
/** How often the ticker looks for a repository whose poll is due. */
export const WATCH_TICK_MS = 60_000;
/** After a rate limit, the next poll of that repository waits at least this long. */
export const RATE_LIMIT_WAIT_MS = 60 * 60_000;
/** The longest wait after failures in a row. */
const MAX_BACKOFF_MS = 60 * 60_000;
const GH_STATUS_TTL_MS = 60_000;

export type IssueWatch = { id: number; repo: string; label: string; plan: boolean; to: string | null; everyMs: number; enabled: boolean; createdAt: number; lastAt: number | null; nextAt: number | null; state: GhState | null; error: string; errors: number; opened: number };
type WatchRow = { id: number; repo: string; label: string; plan: number; to_role: string | null; every_ms: number; enabled: number; created_at: number; last_at: number | null; next_at: number | null; state: string | null; error: string; errors: number; opened: number };

const watchOf = (r: WatchRow): IssueWatch => ({ id: r.id, repo: r.repo, label: r.label, plan: r.plan === 1, to: r.to_role, everyMs: r.every_ms, enabled: r.enabled === 1, createdAt: r.created_at, lastAt: r.last_at, nextAt: r.next_at, state: (r.state as GhState | null) ?? null, error: r.error, errors: r.errors, opened: r.opened });

/** The watched repositories and the issues seen, in `space.db`. */
export class IssueWatchStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
  }

  list(): IssueWatch[] {
    return this.db.query<WatchRow, []>("SELECT * FROM order_issue_watches ORDER BY id").all().map(watchOf);
  }

  get(id: number): IssueWatch | undefined {
    const r = this.db.query<WatchRow, [number]>("SELECT * FROM order_issue_watches WHERE id = ?").get(id);
    return r ? watchOf(r) : undefined;
  }

  byRepo(repo: string): IssueWatch | undefined {
    const r = this.db.query<WatchRow, [string]>("SELECT * FROM order_issue_watches WHERE lower(repo) = lower(?)").get(repo);
    return r ? watchOf(r) : undefined;
  }

  add(w: { repo: string; label: string; plan: boolean; to: string | null; everyMs: number; enabled: boolean; at: number }): IssueWatch {
    return watchOf(this.db.query<WatchRow, [string, string, number, string | null, number, number, number, number | null]>("INSERT INTO order_issue_watches (repo, label, plan, to_role, every_ms, enabled, created_at, next_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *").get(w.repo, w.label, w.plan ? 1 : 0, w.to, w.everyMs, w.enabled ? 1 : 0, w.at, w.enabled ? w.at : null)!);
  }

  patch(id: number, p: Partial<Pick<IssueWatch, "label" | "plan" | "to" | "everyMs" | "enabled" | "lastAt" | "nextAt" | "state" | "error" | "errors" | "opened">>): IssueWatch | undefined {
    const cols: Record<string, string> = { label: "label", plan: "plan", to: "to_role", everyMs: "every_ms", enabled: "enabled", lastAt: "last_at", nextAt: "next_at", state: "state", error: "error", errors: "errors", opened: "opened" };
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined || !cols[k]) continue;
      sets.push(`${cols[k]} = ?`);
      values.push(typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number | null));
    }
    if (sets.length) this.db.query(`UPDATE order_issue_watches SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    return this.get(id);
  }

  remove(id: number): boolean {
    return this.db.query("DELETE FROM order_issue_watches WHERE id = ?").run(id).changes > 0;
  }

  /** Enabled watches whose poll is due, the longest waiting first. */
  due(now: number): IssueWatch[] {
    return this.db.query<WatchRow, [number]>("SELECT * FROM order_issue_watches WHERE enabled = 1 AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at, id").all(now).map(watchOf);
  }

  seen(repo: string, number: number): boolean {
    return !!this.db.query("SELECT 1 FROM order_issue_seen WHERE repo = ? AND number = ?").get(repo.toLowerCase(), number);
  }

  markSeen(repo: string, number: number, topicId: number | null, note: string, at: number): void {
    this.db.query("INSERT INTO order_issue_seen (repo, number, topic_id, seen_at, note) VALUES (?, ?, ?, ?, ?) ON CONFLICT(repo, number) DO NOTHING").run(repo.toLowerCase(), number, topicId, at, note);
  }

  seenCount(repo: string): number {
    return this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM order_issue_seen WHERE repo = ?").get(repo.toLowerCase())?.n ?? 0;
  }
}

export type FromIssueResult = { created: boolean; topic: Topic; order: Order | null; issue: TopicIssue & { title?: string } };

/** One poll of one repository: what it opened, what it set aside and why, what waits for the next poll. */
export type PollResult = { id: number; repo: string; state: GhState; error?: string; opened: { number: number; topic: number }[]; skipped: { number: number; reason: string }[]; waiting: number };

export type IssueServiceOptions = {
  db: Database;
  orders: OrdersService;
  store: OrdersStore;
  /** `gh` as the platform runs it; a test gives a stand-in. */
  gh?: GhRunner;
  /** The watcher's ticker (every minute); false in tests that poll by hand. */
  ticker?: boolean;
  log?: (line: string) => void;
  now?: () => number;
};

export class IssueService {
  readonly watches: IssueWatchStore;
  private readonly gh: GhRunner;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  /** One issue at a time, so the same issue given twice at once opens one topic. */
  private chain: Promise<unknown> = Promise.resolve();
  private ticker: ReturnType<typeof setInterval> | null = null;
  private ticking: Promise<PollResult[]> | null = null;
  private status: { state: GhState; detail: string; at: number } | null = null;

  constructor(private readonly opts: IssueServiceOptions) {
    this.watches = new IssueWatchStore(opts.db);
    this.gh = opts.gh ?? ghRunner();
    this.log = opts.log ?? ((l) => console.log(`[orders] ${l}`));
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    if (this.opts.ticker === false) return;
    void this.tick();
    this.ticker = setInterval(() => void this.tick(), WATCH_TICK_MS);
    (this.ticker as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  // ---------------------------------------------------------------- one issue

  /**
   * Open a topic from an issue (`{ issue, plan?, to? }`): the open topic it already has is answered as it
   * is, else the issue is read with `gh` and its order opens a new topic, in plan mode unless `plan` is
   * false, led by `to` (a team role) or the Director. Refused: a closed issue, a pull request, and `gh`
   * missing, signed out, rate limited or not finding it (`IssueError` with the status a route answers).
   */
  fromIssue(raw: unknown, by: "person" | "issue" = "person"): Promise<FromIssueResult> {
    const run = this.chain.then(() => this.open(raw, by));
    this.chain = run.catch(() => {});
    return run;
  }

  private async open(raw: unknown, by: "person" | "issue"): Promise<FromIssueResult> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new IssueError(400, "the body must be JSON { issue, plan?, to? }");
    const b = raw as Record<string, unknown>;
    const extra = Object.keys(b).filter((k) => !["issue", "plan", "to"].includes(k));
    if (extra.length) throw new IssueError(400, `unknown field ${extra.join(", ")}`);
    const ref = parseIssueRef(b.issue);
    if ("error" in ref) throw new IssueError(400, ref.error);
    if (b.plan !== undefined && typeof b.plan !== "boolean") throw new IssueError(400, "plan must be true or false");
    if (b.to !== undefined && b.to !== null && typeof b.to !== "string") throw new IssueError(400, "to must be the role of a team member");
    const known = this.opts.store.topicByIssue(ref.repo, ref.number, { open: true });
    if (known) return { created: false, topic: known, order: null, issue: known.issue! };
    let issue;
    try {
      issue = await fetchIssue(this.gh, ref);
      this.noteGh("ok", "");
    } catch (e) {
      if (e instanceof IssueError && (e.state === "missing" || e.state === "signed-out" || e.state === "rate-limited")) this.noteGh(e.state, e.message);
      throw e;
    }
    const canonical: IssueRef = { repo: issue.repo, number: issue.number };
    const again = this.opts.store.topicByIssue(canonical.repo, canonical.number, { open: true });
    if (again) return { created: false, topic: again, order: null, issue: again.issue! };
    const kept = topicIssueOf(issue);
    const { order, created } = await this.opts.orders.submit({
      clientId: issueClientId(canonical, this.opts.store.issueTopicCount(canonical.repo, canonical.number)),
      text: issueOrderText(issue),
      via: "issue",
      ...(typeof b.to === "string" && b.to.trim() ? { to: b.to.trim() } : {}),
      ...(b.plan === false ? {} : { mode: "plan" as const }),
      newTopic: { title: issueTopicTitle(issue), by, issue: kept },
    });
    const topic = order.topicId !== null ? this.opts.store.topic(order.topicId) : undefined;
    if (!topic) throw new IssueError(500, `the order for ${issueLabel(canonical)} has no topic`);
    if (created) this.log(`${issueLabel(canonical)}: topic ${topic.id} opened (${by === "issue" ? "the watcher" : "the person"})`);
    return { created, topic, order, issue: { ...kept, title: issue.title } };
  }

  // ---------------------------------------------------------------- gh's state

  private noteGh(state: GhState, detail: string): void {
    this.status = { state, detail, at: this.now() };
  }

  /** Whether `gh` is there and signed in on this machine: the last call's answer, else `gh auth status` (kept a minute). */
  async ghStatus(): Promise<{ state: GhState; detail: string }> {
    if (this.status && this.now() - this.status.at < GH_STATUS_TTL_MS) return { state: this.status.state, detail: this.status.detail };
    const s = await ghStatus(this.gh);
    this.noteGh(s.state, s.detail);
    return s;
  }

  // ---------------------------------------------------------------- watched repositories

  list(): IssueWatch[] {
    return this.watches.list();
  }

  /** Watch a repository: `{ repo, label?, plan?, to?, every?, enabled? }` (`every` in minutes). Its first poll is due at once. */
  add(raw: unknown): IssueWatch {
    const b = watchBody(raw, true);
    const repo = b.repo!;
    if (this.watches.byRepo(repo)) throw new IssueError(409, `${repo} is watched already; change it instead`);
    if (this.watches.list().length >= MAX_WATCHES) throw new IssueError(409, `at most ${MAX_WATCHES} repositories are watched`);
    return this.watches.add({ repo, label: b.label ?? DEFAULT_ISSUE_LABEL, plan: b.plan ?? true, to: b.to ?? null, everyMs: (b.every ?? DEFAULT_EVERY_MINUTES) * 60_000, enabled: b.enabled ?? true, at: this.now() });
  }

  /** Change a watch; enabled again (or a new label), its next poll is due at once. */
  patch(id: number, raw: unknown): IssueWatch {
    const cur = this.watches.get(id);
    if (!cur) throw new IssueError(404, `unknown watch ${id}`);
    const b = watchBody(raw, false);
    const enabled = b.enabled ?? cur.enabled;
    const relook = (b.enabled === true && !cur.enabled) || (b.label !== undefined && b.label !== cur.label);
    return this.watches.patch(id, {
      ...(b.label !== undefined ? { label: b.label } : {}),
      ...(b.plan !== undefined ? { plan: b.plan } : {}),
      ...(b.to !== undefined ? { to: b.to } : {}),
      ...(b.every !== undefined ? { everyMs: b.every * 60_000 } : {}),
      ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
      ...(!enabled ? { nextAt: null } : relook ? { nextAt: this.now(), errors: 0 } : cur.nextAt === null ? { nextAt: this.now() } : {}),
    })!;
  }

  /** Stop watching a repository. The topics it opened stay, and so does what it has seen. */
  remove(id: number): void {
    if (!this.watches.remove(id)) throw new IssueError(404, `unknown watch ${id}`);
  }

  /** Poll now: one watch, or every enabled one, whatever their time. */
  async pollNow(id?: number): Promise<PollResult[]> {
    if (id !== undefined) {
      const w = this.watches.get(id);
      if (!w) throw new IssueError(404, `unknown watch ${id}`);
      return [await this.poll(w)];
    }
    const out: PollResult[] = [];
    for (const w of this.watches.list().filter((x) => x.enabled)) out.push(await this.poll(w));
    return out;
  }

  /** The ticker's look: every watch whose poll is due, one after another. Nothing at all while none is. */
  tick(): Promise<PollResult[]> {
    if (this.ticking) return this.ticking;
    this.ticking = (async () => {
      const out: PollResult[] = [];
      for (const w of this.watches.due(this.now())) out.push(await this.poll(w));
      return out;
    })()
      .catch((e) => {
        this.log(`issue watch: ${(e as Error).message}`);
        return [];
      })
      .finally(() => {
        this.ticking = null;
      });
    return this.ticking;
  }

  /**
   * One poll of a repository: its open issues with the label, newest first; an issue not seen yet opens a
   * topic (or is matched to the one the person opened from it), up to `MAX_NEW_PER_POLL`. A closed issue, a
   * pull request or one gh cannot find is set aside and remembered; `gh` missing, signed out or rate limited
   * ends the poll with that state and nothing is remembered, so the next poll takes it up.
   */
  private async poll(w: IssueWatch): Promise<PollResult> {
    const result: PollResult = { id: w.id, repo: w.repo, state: "ok", opened: [], skipped: [], waiting: 0 };
    const finish = (state: GhState, error = "") => {
      const now = this.now();
      const errors = state === "ok" ? 0 : w.errors + 1;
      const wait = state === "ok" ? w.everyMs : state === "rate-limited" ? Math.max(RATE_LIMIT_WAIT_MS, w.everyMs) : Math.min(MAX_BACKOFF_MS, w.everyMs * 2 ** Math.min(errors - 1, 6));
      const latest = this.watches.get(w.id);
      this.watches.patch(w.id, { lastAt: now, nextAt: latest?.enabled ? now + Math.max(wait, w.everyMs) : null, state, error, errors, opened: (latest?.opened ?? w.opened) + result.opened.length });
      result.state = state;
      if (error) result.error = error;
      if (state !== "ok") this.log(`issue watch ${w.repo}: ${state}${error ? ` (${error})` : ""}`);
      return result;
    };
    let listed;
    try {
      listed = await listLabelled(this.gh, w.repo, w.label, LIST_LIMIT);
      // The newest are all taken and stay open: older ones wait behind them.
      if (listed.length >= LIST_LIMIT && listed.filter((i) => !this.watches.seen(w.repo, i.number)).length < MAX_NEW_PER_POLL) listed = await listLabelled(this.gh, w.repo, w.label, LIST_ALL);
      this.noteGh("ok", "");
    } catch (e) {
      const err = e instanceof IssueError ? e : new IssueError(502, (e as Error).message, "error");
      const state: GhState = err.state === "closed" || err.state === "pull-request" || err.state === "invalid" ? "error" : err.state;
      if (state === "missing" || state === "signed-out" || state === "rate-limited") this.noteGh(state, err.message);
      return finish(state, err.message);
    }
    for (const item of listed) {
      if (this.watches.seen(w.repo, item.number)) continue;
      const mine = this.opts.store.topicByIssue(w.repo, item.number);
      if (mine) {
        this.watches.markSeen(w.repo, item.number, mine.id, "opened by the person", this.now());
        continue;
      }
      if (result.opened.length >= MAX_NEW_PER_POLL) {
        result.waiting++;
        continue;
      }
      try {
        const r = await this.fromIssue({ issue: `${w.repo}#${item.number}`, plan: w.plan, ...(w.to ? { to: w.to } : {}) }, "issue");
        this.watches.markSeen(w.repo, item.number, r.topic.id, r.created ? "" : "had a topic", this.now());
        if (r.created) result.opened.push({ number: item.number, topic: r.topic.id });
      } catch (e) {
        if (e instanceof IssueError && (e.state === "closed" || e.state === "pull-request" || e.state === "not-found")) {
          this.watches.markSeen(w.repo, item.number, null, e.message, this.now());
          result.skipped.push({ number: item.number, reason: e.message });
          continue;
        }
        const state: GhState = e instanceof IssueError && (e.state === "missing" || e.state === "signed-out" || e.state === "rate-limited") ? e.state : "error";
        // Refused by the orders service (a member disabled since, …): the watch says why; the issue is taken up again.
        const message = e instanceof IssueError || e instanceof OrdersError ? e.message : String((e as Error).message ?? e);
        return finish(state, `${issueLabel({ repo: w.repo, number: item.number })}: ${message}`);
      }
    }
    return finish("ok");
  }
}

type WatchBody = { repo?: string; label?: string; plan?: boolean; to?: string | null; every?: number; enabled?: boolean };

/** A watch's fields, checked; `repo` only when adding. */
function watchBody(raw: unknown, adding: boolean): WatchBody {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new IssueError(400, "the body must be JSON { repo, label?, plan?, to?, every?, enabled? }");
  const b = raw as Record<string, unknown>;
  const allowed = adding ? ["repo", "label", "plan", "to", "every", "enabled"] : ["label", "plan", "to", "every", "enabled"];
  const extra = Object.keys(b).filter((k) => !allowed.includes(k));
  if (extra.length) throw new IssueError(400, `unknown field ${extra.join(", ")}`);
  const out: WatchBody = {};
  if (adding) {
    const repo = typeof b.repo === "string" ? parseRepo(b.repo.replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "").replace(/\/+$/, "")) : undefined;
    if (!repo) throw new IssueError(400, "repo must be a GitHub repository, owner/name");
    out.repo = repo;
  }
  if (b.label !== undefined) {
    if (typeof b.label !== "string" || !b.label.trim() || b.label.trim().length > 50 || /[,\p{Cc}]/u.test(b.label)) throw new IssueError(400, "label must be one GitHub label name, 1 to 50 characters, no comma");
    out.label = b.label.trim();
  }
  if (b.plan !== undefined) {
    if (typeof b.plan !== "boolean") throw new IssueError(400, "plan must be true or false");
    out.plan = b.plan;
  }
  if (b.to !== undefined) {
    if (b.to !== null && (typeof b.to !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(b.to))) throw new IssueError(400, "to must be the role of a team member, or null for the Director");
    out.to = b.to === "director" ? null : (b.to as string | null);
  }
  if (b.every !== undefined) {
    if (typeof b.every !== "number" || !Number.isInteger(b.every) || b.every < MIN_EVERY_MINUTES || b.every > MAX_EVERY_MINUTES) throw new IssueError(400, `every must be whole minutes from ${MIN_EVERY_MINUTES} to ${MAX_EVERY_MINUTES}`);
    out.every = b.every;
  }
  if (b.enabled !== undefined) {
    if (typeof b.enabled !== "boolean") throw new IssueError(400, "enabled must be true or false");
    out.enabled = b.enabled;
  }
  return out;
}

/** A watch as the routes answer it: instants as UTC ISO strings, the interval in minutes. */
export function watchView(w: IssueWatch, seen: number) {
  const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
  return { id: w.id, repo: w.repo, label: w.label, plan: w.plan, to: w.to, every: Math.round(w.everyMs / 60_000), enabled: w.enabled, createdAt: new Date(w.createdAt).toISOString(), lastAt: iso(w.lastAt), nextAt: w.enabled ? iso(w.nextAt) : null, state: w.state, error: w.error, opened: w.opened, seen };
}
