import type { Database } from "bun:sqlite";
import { addDays, dateIn, isTimezone } from "../shortcuts/time.ts";
import type { ModelStore } from "./store.ts";

/**
 * Daily budgets (docs/model.md#budgets): a cap per app, or for the whole Space, on the tokens or the
 * cost its calls may spend in one local day. A call an app sends while its budget, or the Space's, is
 * used up is refused before it reaches a runtime (`429 budget exceeded`) and leaves a ledger row that
 * says so. What counts is the ledger: every row of the day but imported history, so the budget and the
 * usage window can never disagree.
 *
 * The day is a calendar day in the zone stored with the budget (docs/time.md): `[start of the local
 * date, start of the next one)`, converted to instants, so a day around a daylight-saving change is
 * 23 or 25 hours long. The zone is given when the budget is set (the panel sends the browser's, the
 * command its own); the Server's process zone is never assumed.
 *
 * The check is made when a call starts, against what the ledger holds: the call that crosses the cap
 * runs to its end, and calls already running are not counted yet. A budget is a stop for the next
 * call, not a meter that cuts one off halfway.
 */

/** A budget's limits; at least one is set. `tokens` counts all four token kinds, as the usage window does. */
export type BudgetLimits = { tokens?: number; costUsd?: number };

/** `app` absent: the Space's budget, over every app's calls. */
export type Budget = BudgetLimits & { app?: string; timezone: string; updatedAt: number };

export type BudgetUse = { tokens: number; costUsd: number; calls: number };

/** A budget with today's figures. */
export type BudgetState = Budget & {
  /** The local date the figures are for, `YYYY-MM-DD` in `timezone`. */
  day: string;
  since: number;
  resetsAt: number;
  used: BudgetUse;
  /** Which limit is reached; absent while the budget has room. */
  exceeded?: "tokens" | "cost";
};

/** Why a call was refused: the budget, with the figures that refused it, and the message the caller gets. */
export type BudgetRefusal = { budget: BudgetState; message: string };

/** The most a budget may name: far above any real day, low enough to stay an exact number. */
export const MAX_BUDGET_TOKENS = 1e12;
export const MAX_BUDGET_USD = 1e6;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS model_budgets (
  scope       TEXT PRIMARY KEY,
  tokens      INTEGER,
  cost_usd    REAL,
  timezone    TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);`;

/** The scope of the Space's own budget; an app name never is empty (APP_PATTERN). */
const SPACE = "";

type Row = { scope: string; tokens: number | null; cost_usd: number | null; timezone: string; updated_at: number };

export class ModelBudgets {
  private readonly db: Database;
  private readonly now: () => number;

  constructor(private readonly store: ModelStore, opts: { now?: () => number } = {}) {
    this.db = store.db;
    this.now = opts.now ?? Date.now;
    this.db.exec(SCHEMA);
  }

  /** Every budget, the Space's first, then by app. */
  list(): Budget[] {
    return this.db.query<Row, []>("SELECT * FROM model_budgets ORDER BY scope").all().map(budgetOf);
  }

  get(app: string | undefined): Budget | undefined {
    const row = this.db.query<Row, [string]>("SELECT * FROM model_budgets WHERE scope = ?").get(app ?? SPACE);
    return row ? budgetOf(row) : undefined;
  }

  /** Set (or replace) a budget. Throws with the reason when the limits or the zone are not valid. */
  set(app: string | undefined, limits: BudgetLimits, timezone: string): Budget {
    checkLimits(limits);
    // An abbreviation (CST, EST) names no one zone, and only some systems know it: a budget takes a region zone or UTC.
    if (!isTimezone(timezone) || !(timezone === "UTC" || timezone.includes("/"))) throw new Error(`timezone must be an IANA zone such as Asia/Seoul or UTC, not ${JSON.stringify(timezone)}`);
    this.db
      .query("INSERT INTO model_budgets (scope, tokens, cost_usd, timezone, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope) DO UPDATE SET tokens = excluded.tokens, cost_usd = excluded.cost_usd, timezone = excluded.timezone, updated_at = excluded.updated_at")
      .run(app ?? SPACE, limits.tokens ?? null, limits.costUsd ?? null, timezone, this.now());
    return this.get(app)!;
  }

  /** Remove a budget; false when there was none. */
  clear(app: string | undefined): boolean {
    return this.db.query("DELETE FROM model_budgets WHERE scope = ?").run(app ?? SPACE).changes > 0;
  }

  /** Every budget with today's figures. */
  states(): BudgetState[] {
    const at = this.now();
    return this.list().map((b) => this.stateOf(b, at));
  }

  state(app: string | undefined): BudgetState | undefined {
    const b = this.get(app);
    return b ? this.stateOf(b, this.now()) : undefined;
  }

  /**
   * Whether a call of `app` may start: undefined when it may, the refusal when its own budget or the
   * Space's is used up (its own first). A forwarded call (`<space>/<app>`) has no budget of its own
   * here and meets the Space's.
   */
  check(app: string): BudgetRefusal | undefined {
    const at = this.now();
    for (const scope of [app, undefined]) {
      const b = this.get(scope);
      if (!b) continue;
      const s = this.stateOf(b, at);
      if (s.exceeded) return { budget: s, message: refusalMessage(s, app) };
    }
    return undefined;
  }

  private stateOf(b: Budget, at: number): BudgetState {
    const { day, since, until } = localDay(at, b.timezone);
    const used = this.store.spent(since, until, b.app);
    const exceeded = b.tokens !== undefined && used.tokens >= b.tokens ? "tokens" : b.costUsd !== undefined && used.costUsd >= b.costUsd ? "cost" : undefined;
    return { ...b, day, since, resetsAt: until, used, ...(exceeded ? { exceeded } : {}) };
  }
}

function budgetOf(r: Row): Budget {
  return {
    ...(r.scope === SPACE ? {} : { app: r.scope }),
    ...(r.tokens !== null ? { tokens: r.tokens } : {}),
    ...(r.cost_usd !== null ? { costUsd: r.cost_usd } : {}),
    timezone: r.timezone,
    updatedAt: r.updated_at,
  };
}

function checkLimits(l: BudgetLimits): void {
  if (l.tokens === undefined && l.costUsd === undefined) throw new Error("a budget needs tokens, costUsd or both");
  if (l.tokens !== undefined && (!Number.isSafeInteger(l.tokens) || l.tokens < 1 || l.tokens > MAX_BUDGET_TOKENS)) throw new Error(`tokens must be a whole number from 1 to ${MAX_BUDGET_TOKENS}`);
  if (l.costUsd !== undefined && (!Number.isFinite(l.costUsd) || l.costUsd <= 0 || l.costUsd > MAX_BUDGET_USD)) throw new Error(`costUsd must be a number above 0 and at most ${MAX_BUDGET_USD}`);
}

/** The words of a refusal: whose budget, what it allows, what was used, and when it starts again. */
export function refusalMessage(s: BudgetState, app: string): string {
  const whose = s.app ? `the daily budget of ${s.app}` : `the daily budget of this Space${app ? ` (all apps, ${app} included)` : ""}`;
  const figures = s.exceeded === "cost" ? `$${round(s.used.costUsd)} of $${round(s.costUsd!)}` : `${s.used.tokens} of ${s.tokens} tokens`;
  return `budget exceeded: ${whose} is used up for ${s.day} (${s.timezone}): ${figures}; it resets at ${new Date(s.resetsAt).toISOString()}`;
}

const round = (n: number) => (Math.round(n * 1000) / 1000).toString();

/**
 * The local date of `at` in `zone`, and its bounds as instants: `[since, until)`, from the first
 * instant of that date to the first instant of the next (docs/time.md#aggregation-and-clocks).
 */
export function localDay(at: number, zone: string): { day: string; since: number; until: number } {
  const day = dateIn(at, zone);
  return { day, since: startOf(day, zone), until: startOf(addDays(day, 1), zone) };
}

/**
 * The first instant whose date in `zone` is `day` or later. A zone's offset is within ±14 h and
 * changes on whole minutes, so a search over the minutes of a window around UTC midnight finds it,
 * also where midnight itself does not exist (a daylight-saving change at 00:00).
 */
function startOf(day: string, zone: string): number {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const utc = Date.UTC(y, m - 1, d);
  let lo = (utc - 15 * 3600_000) / 60_000;
  let hi = (utc + 15 * 3600_000) / 60_000;
  // Invariant: the date at minute `lo` is before `day`, the date at `hi` is `day` or later.
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (dateIn(mid * 60_000, zone) < day) lo = mid;
    else hi = mid;
  }
  return hi * 60_000;
}
