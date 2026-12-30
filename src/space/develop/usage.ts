import { fieldsOrNull } from "../decode.ts";
import { type Totals, equals, growth, holds, totalsOf, usageOf } from "../runtimes/claude-figures.ts";
import type { Usage } from "../runtimes/types.ts";

/**
 * What a Developer turn's runtime reported about its usage and its limits (docs/develop.md#usage-and-status),
 * read from the run's event lines. Pure: no state, tested in status.test.ts with recorded lines.
 *
 * - Claude Code: each `result` line carries `usage` (the four token kinds of that turn), and
 *   `total_cost_usd` and `modelUsage` (per model: tokens, `costUSD`, `contextWindow`) summed over
 *   everything the CLI process answered so far, subagents included, which `usage` leaves out. The
 *   runtime adds the turn's own share (`turn_cost_usd`, `turn_usage`, runtimes/claude-figures.ts);
 *   where it could not, at the first turn of a resumed process, `turnShare` takes it out of the
 *   totals when it can tell. Each `assistant` line's `message.usage`
 *   is one request, so the last one says how full the context is; a `rate_limit_event` line
 *   (`rate_limit_info`: `status`, `rateLimitType`, `resetsAt` in unix seconds, `utilization`) says how
 *   a limit window stands when one is near or hit.
 * - Codex: the `result` line ai-space writes carries `usage` in the same shape and `context`
 *   (`{ tokens, window }`) when Codex reported token counts during the turn, and `requests`, what each
 *   request used as `[input, cache read, cache write, output]` (codex-live.ts).
 * - DeepSeek Harness and Antigravity: a `result` line with no usage; nothing is known.
 *
 * Nothing is estimated: a figure the lines do not carry stays absent.
 */

/** A limit window as the runtime reported it. */
export type LimitReport = {
  /** The runtime's name for the window: `five_hour`, `seven_day`, `seven_day_opus`, … */
  window: string;
  /** `allowed`, `warning` (near the limit) or `rejected` (hit). */
  status: "allowed" | "warning" | "rejected";
  /** How much of the window is used, 0 to 1, when the runtime says. */
  utilization: number | null;
  /** When the window starts again, unix milliseconds, when the runtime says. */
  resetsAt: number | null;
};

/** A result line's figures: the turn's own usage, and the process's running totals (Claude Code). */
export type ResultFigures = { usage?: Usage; /** The turn's own share, subagents included, as the runtime took it out (runtimes/claude-figures.ts) or the model gateway's trace says (claude-code.ts). */ turnCostUsd?: number; turnUsage?: Usage; totals?: Totals };

export type TurnReport = {
  /** The four token kinds, summed over the turn's result lines, with its subagents' where the runtime could tell; absent when none carried usage. */
  usage?: Usage;
  /** What each request of the turn used, where the runtime says (Codex); they may leave out some of `usage`. */
  requests?: Usage[];
  /** The turn ran subagents. */
  subagents?: boolean;
  /** Each result line's figures, oldest first. */
  results: ResultFigures[];
  /** The model that answered (the conversation's own, else the one `modelUsage` spent most on). */
  model?: string;
  /** Tokens in the context after the turn (its last request's prompt), and the model's window. */
  contextTokens?: number;
  contextWindow?: number;
  /** The answer's length, for the ledger row's `outputChars`. */
  outputChars?: number;
  /** The limit windows the turn heard about, the last word on each. */
  limits: LimitReport[];
  /** The runtime's own id of the turn, when its stream named one (Codex: `system`/`runtime_turn`, codex-live.ts). */
  runtimeTurn?: string;
};

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** The kinds of line this reads; the others (text deltas, tool calls) are skipped before parsing. */
const WANTED = /"type"\s*:\s*"(result|assistant|rate_limit_event)"|"subtype"\s*:\s*"runtime_turn"/;

function parse(line: string): Record<string, unknown> | null {
  if (!WANTED.test(line)) return null;
  try {
    return fieldsOrNull(JSON.parse(line) as unknown);
  } catch {
    return null;
  }
}

const addUsage = (a: Usage | undefined, b: Usage): Usage =>
  a ? { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0), cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0) } : b;

/** A result line's `requests`; one that does not read is left out, and so counts with the sum alone. */
const requestsOf = (raw: unknown): Usage[] =>
  (Array.isArray(raw) ? raw : []).flatMap((r: unknown) => {
    const [inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens] = Array.isArray(r) ? r.map(num) : [];
    return inputTokens === undefined || cacheReadTokens === undefined || cacheWriteTokens === undefined || outputTokens === undefined ? [] : [{ inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }];
  });

/** A rate limit line's window, or undefined for one that does not say which. */
export function limitOf(ev: Record<string, unknown>): LimitReport | undefined {
  const info = fieldsOrNull(ev.rate_limit_info);
  if (!info) return undefined;
  const window = typeof info.rateLimitType === "string" && /^[a-z0-9_]{1,40}$/.test(info.rateLimitType) ? info.rateLimitType : undefined;
  if (!window) return undefined;
  const status = info.status === "rejected" ? "rejected" : info.status === "allowed_warning" ? "warning" : "allowed";
  const resets = num(info.resetsAt);
  const used = num(info.utilization);
  // The CLI's instants are unix seconds.
  return { window, status, utilization: used === undefined ? null : Math.min(1, used > 1 ? used / 100 : used), resetsAt: resets === undefined ? null : resets * 1000 };
}

/** Read a turn's lines, oldest first. */
export function turnReport(lines: Iterable<string>): TurnReport {
  let usage: Usage | undefined;
  const results: ResultFigures[] = [];
  const requests: Usage[] = [];
  let lastAssistant: Record<string, unknown> | undefined;
  let byModel: Record<string, unknown> | undefined;
  let context: { tokens?: number; window?: number } = {};
  let outputChars: number | undefined;
  const limits = new Map<string, LimitReport>();
  let runtimeTurn: string | undefined;
  let subagents = false;
  for (const line of lines) {
    const ev = parse(line);
    if (!ev) continue;
    if (ev.type === "system" && ev.subtype === "runtime_turn" && typeof ev.turn_id === "string" && /^[A-Za-z0-9._:-]{1,100}$/.test(ev.turn_id)) runtimeTurn = ev.turn_id;
    else if (ev.type === "assistant") {
      if (ev.parent_tool_use_id) subagents = true;
      else lastAssistant = ev;
    }
    else if (ev.type === "rate_limit_event") {
      const l = limitOf(ev);
      if (l) limits.set(l.window, l);
    } else if (ev.type === "result") {
      const u = usageOf(ev.usage);
      const whole = usageOf(ev.turn_usage);
      if (whole ?? u) usage = addUsage(usage, (whole ?? u)!);
      requests.push(...requestsOf(ev.requests));
      const m = fieldsOrNull(ev.modelUsage);
      if (m && Object.keys(m).length) byModel = m;
      const totals = totalsOf(ev);
      const own = num(ev.turn_cost_usd);
      if ((num(fieldsOrNull(ev.subagent_stats)?.spawned) ?? 0) > 0) subagents = true;
      results.push({ ...(u ? { usage: u } : {}), ...(own !== undefined ? { turnCostUsd: own } : {}), ...(whole ? { turnUsage: whole } : {}), ...(totals ? { totals } : {}) });
      const ctx = fieldsOrNull(ev.context);
      if (ctx) context = { tokens: num(ctx.tokens), window: num(ctx.window) };
      if (typeof ev.result === "string" && ev.result) outputChars = ev.result.length;
    }
  }
  const report: TurnReport = { results, limits: [...limits.values()] };
  if (usage) report.usage = usage;
  if (requests.length) report.requests = requests;
  if (subagents) report.subagents = true;
  if (outputChars !== undefined) report.outputChars = outputChars;
  if (runtimeTurn) report.runtimeTurn = runtimeTurn;
  // The model: the conversation's own, though a subagent on another one may have spent more. `modelUsage` may name it with its variant (`[1m]`).
  const message = fieldsOrNull(lastAssistant?.message);
  const said = typeof message?.model === "string" && message.model ? message.model : undefined;
  if (byModel) {
    const ranked = Object.entries(byModel).map(([name, v]) => ({ name, cost: num(fieldsOrNull(v)?.costUSD) ?? 0, window: num(fieldsOrNull(v)?.contextWindow) })).sort((a, b) => b.cost - a.cost);
    const main = ranked.find((m) => m.name.replace(/\[[^\]]*\]$/, "") === said?.replace(/\[[^\]]*\]$/, "")) ?? ranked[0];
    if (main) {
      report.model = main.name;
      if (main.window) report.contextWindow = main.window;
    }
  }
  if (!report.model && said) report.model = said;
  const last = usageOf(message?.usage);
  if (last) report.contextTokens = last.inputTokens + (last.cacheReadTokens ?? 0) + (last.cacheWriteTokens ?? 0);
  if (context.tokens !== undefined) report.contextTokens = context.tokens;
  if (context.window !== undefined) report.contextWindow = context.window;
  return report;
}

/** All the tokens of a usage, as the usage window and the budgets count them. */
export const tokensOf = (u: Usage | undefined): number => (u ? u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0) : 0);

/**
 * The turn's own cost and tokens. The runtime mostly says them; where it could not, the result line
 * is the first of a process that resumed the conversation, and `before`, the conversation's totals
 * as last seen here, tells what was spent before the turn. That holds when the growth since then is
 * the main conversation's tokens exactly, or more of them in a turn that ran subagents (`usage`
 * leaves those out). Anything else, an unknown start above all, gives no cost. `after` is the
 * totals to compare the next turn with.
 */
export function turnShare(report: Pick<TurnReport, "results" | "subagents">, before: Totals | undefined): { costUsd?: number; usage?: Usage; after?: Totals } {
  let prev = before;
  let cost: number | undefined = report.results.length ? 0 : undefined;
  let usage: Usage | undefined;
  for (const r of report.results) {
    let share: Usage | undefined = r.turnUsage;
    let own = r.turnCostUsd;
    if (own === undefined && r.totals && r.usage) {
      const grown = equals(r.totals, r.usage) ? r.totals : prev && growth(r.totals, prev);
      if (grown && (equals(grown, r.usage) || (report.subagents && holds(grown, r.usage)))) {
        const { costUsd, ...tokens } = grown;
        own = costUsd;
        share = tokens;
      }
    }
    if (share ?? r.usage) usage = addUsage(usage, (share ?? r.usage)!);
    cost = cost === undefined || own === undefined ? undefined : cost + own;
    prev = r.totals ?? prev;
  }
  return { ...(cost !== undefined ? { costUsd: cost } : {}), ...(usage ? { usage } : {}), ...(prev && prev !== before ? { after: prev } : {}) };
}
