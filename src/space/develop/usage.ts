import { fieldsOrNull } from "../decode.ts";
import type { Usage } from "../runtimes/types.ts";

/**
 * What a Developer turn's runtime reported about its usage and its limits (docs/develop.md#usage-and-status),
 * read from the run's event lines. Pure: no state, tested in status.test.ts with recorded lines.
 *
 * - Claude Code: each `result` line carries `usage` (the four token kinds of that turn), and
 *   `total_cost_usd` and `modelUsage` (per model: tokens, `costUSD`, `contextWindow`) summed over
 *   everything the CLI process answered so far, not the turn alone (a recorded live session shows
 *   the second turn's figures holding the first's); `reportedCost` takes the turn's share out of
 *   them when it can tell. Each `assistant` line's `message.usage`
 *   is one request, so the last one says how full the context is; a `rate_limit_event` line
 *   (`rate_limit_info`: `status`, `rateLimitType`, `resetsAt` in unix seconds, `utilization`) says how
 *   a limit window stands when one is near or hit.
 * - Codex: the `result` line ai-space writes carries `usage` in the same shape and `context`
 *   (`{ tokens, window }`) when Codex reported token counts during the turn (codex-live.ts).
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
export type ResultFigures = { usage?: Usage; /** The turn's own cost, from the model gateway's trace (`turn_cost_usd`, runtimes/claude-code.ts). */ turnCostUsd?: number; totalCostUsd?: number; inputTokens?: number; outputTokens?: number };

export type TurnReport = {
  /** The four token kinds, summed over the turn's result lines; absent when none carried usage. */
  usage?: Usage;
  /** Each result line's figures, oldest first. */
  results: ResultFigures[];
  /** The model that answered (the one `modelUsage` spent most on, else the last assistant line's). */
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

function usageOf(raw: unknown): Usage | undefined {
  const u = fieldsOrNull(raw);
  if (!u) return undefined;
  const input = num(u.input_tokens);
  const output = num(u.output_tokens);
  if (input === undefined && output === undefined) return undefined;
  return { inputTokens: input ?? 0, outputTokens: output ?? 0, cacheReadTokens: num(u.cache_read_input_tokens) ?? 0, cacheWriteTokens: num(u.cache_creation_input_tokens) ?? 0 };
}

const addUsage = (a: Usage | undefined, b: Usage): Usage =>
  a ? { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0), cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0) } : b;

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
  let lastAssistant: Record<string, unknown> | undefined;
  let byModel: Record<string, unknown> | undefined;
  let context: { tokens?: number; window?: number } = {};
  let outputChars: number | undefined;
  const limits = new Map<string, LimitReport>();
  let runtimeTurn: string | undefined;
  for (const line of lines) {
    const ev = parse(line);
    if (!ev) continue;
    if (ev.type === "system" && ev.subtype === "runtime_turn" && typeof ev.turn_id === "string" && /^[A-Za-z0-9._:-]{1,100}$/.test(ev.turn_id)) runtimeTurn = ev.turn_id;
    else if (ev.type === "assistant") lastAssistant = ev;
    else if (ev.type === "rate_limit_event") {
      const l = limitOf(ev);
      if (l) limits.set(l.window, l);
    } else if (ev.type === "result") {
      const u = usageOf(ev.usage);
      if (u) usage = addUsage(usage, u);
      const m = fieldsOrNull(ev.modelUsage);
      if (m && Object.keys(m).length) byModel = m;
      const models = m ? Object.values(m).map(fieldsOrNull) : [];
      const sum = (k: string) => (models.length ? models.reduce((n, x) => n + (num(x?.[k]) ?? 0), 0) : undefined);
      const total = num(ev.total_cost_usd);
      const own = num(ev.turn_cost_usd);
      const tin = sum("inputTokens");
      const tout = sum("outputTokens");
      results.push({ ...(u ? { usage: u } : {}), ...(own !== undefined ? { turnCostUsd: own } : {}), ...(total !== undefined ? { totalCostUsd: total } : {}), ...(tin !== undefined ? { inputTokens: tin } : {}), ...(tout !== undefined ? { outputTokens: tout } : {}) });
      const ctx = fieldsOrNull(ev.context);
      if (ctx) context = { tokens: num(ctx.tokens), window: num(ctx.window) };
      if (typeof ev.result === "string" && ev.result) outputChars = ev.result.length;
    }
  }
  const report: TurnReport = { results, limits: [...limits.values()] };
  if (usage) report.usage = usage;
  if (outputChars !== undefined) report.outputChars = outputChars;
  if (runtimeTurn) report.runtimeTurn = runtimeTurn;
  // The model: the one the turn spent most on, as `modelUsage` lists them.
  if (byModel) {
    const ranked = Object.entries(byModel).map(([name, v]) => ({ name, cost: num(fieldsOrNull(v)?.costUSD) ?? 0, window: num(fieldsOrNull(v)?.contextWindow) })).sort((a, b) => b.cost - a.cost);
    if (ranked[0]) {
      report.model = ranked[0].name;
      if (ranked[0].window) report.contextWindow = ranked[0].window;
    }
  }
  const message = fieldsOrNull(lastAssistant?.message);
  if (!report.model && typeof message?.model === "string" && message.model) report.model = message.model;
  const last = usageOf(message?.usage);
  if (last) report.contextTokens = last.inputTokens + (last.cacheReadTokens ?? 0) + (last.cacheWriteTokens ?? 0);
  if (context.tokens !== undefined) report.contextTokens = context.tokens;
  if (context.window !== undefined) report.contextWindow = context.window;
  return report;
}

/** All the tokens of a usage, as the usage window and the budgets count them. */
export const tokensOf = (u: Usage | undefined): number => (u ? u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0) : 0);

/** What a conversation's process had answered by its last result line: its running cost and tokens. */
export type Totals = { costUsd: number; inputTokens: number; outputTokens: number };

/**
 * The turn's own cost from the runtime's running totals: the whole total when the totals are the
 * turn's own tokens (a process that started with this turn), the growth since `before` when the
 * totals grew by exactly the turn's tokens (the same process), otherwise unknown. `after` is the
 * totals to compare the next turn with.
 */
export function reportedCost(results: ResultFigures[], before: Totals | undefined): { costUsd?: number; after?: Totals } {
  let prev = before;
  let cost: number | undefined = 0;
  let any = false;
  for (const r of results) {
    if (r.turnCostUsd !== undefined) {
      any = true;
      if (cost !== undefined) cost += r.turnCostUsd;
      continue;
    }
    if (r.totalCostUsd === undefined || r.inputTokens === undefined || r.outputTokens === undefined || !r.usage) {
      cost = undefined;
      continue;
    }
    any = true;
    const own = r.inputTokens === r.usage.inputTokens && r.outputTokens === r.usage.outputTokens;
    const grew = !!prev && r.inputTokens - prev.inputTokens === r.usage.inputTokens && r.outputTokens - prev.outputTokens === r.usage.outputTokens && r.totalCostUsd >= prev.costUsd;
    const share = own ? r.totalCostUsd : grew ? r.totalCostUsd - prev!.costUsd : undefined;
    cost = cost === undefined || share === undefined ? undefined : cost + share;
    prev = { costUsd: r.totalCostUsd, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
  }
  return { ...(any && cost !== undefined ? { costUsd: cost } : {}), ...(prev && prev !== before ? { after: prev } : {}) };
}
