import { fieldsOrNull } from "../decode.ts";
import type { Usage } from "./types.ts";

/**
 * What a turn of Claude Code used, from its `result` lines (docs/develop.md#usage). `usage` is the
 * turn's own but leaves out its subagents; `total_cost_usd` and `modelUsage` count them, and are
 * running totals: of the process, plus what the conversation had spent before when the process
 * resumed one (since Claude Code 2.1.277; an older one starts at zero). So a turn's share is the
 * growth since the process's result line before it, and only the process's owner knows where it began.
 */

/** What a conversation or a process had spent by a result line. */
export type Totals = { costUsd: number } & Required<Usage>;
const KINDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
const ZERO: Totals = { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** A result line's running totals; undefined when it carries none. */
export function totalsOf(ev: Record<string, unknown>): Totals | undefined {
  const costUsd = num(ev.total_cost_usd);
  const models = fieldsOrNull(ev.modelUsage);
  if (costUsd === undefined || !models) return undefined;
  const sum = (k: string) => Object.values(models).reduce<number>((n, m) => n + (num(fieldsOrNull(m)?.[k]) ?? 0), 0);
  return { costUsd, inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), cacheReadTokens: sum("cacheReadInputTokens"), cacheWriteTokens: sum("cacheCreationInputTokens") };
}

/** `now` less `before`; undefined when a figure went down, so the two do not belong to one count. */
export function growth(now: Totals, before: Totals): Totals | undefined {
  if (now.costUsd < before.costUsd || KINDS.some((k) => now[k] < before[k])) return undefined;
  return { costUsd: now.costUsd - before.costUsd, inputTokens: now.inputTokens - before.inputTokens, outputTokens: now.outputTokens - before.outputTokens, cacheReadTokens: now.cacheReadTokens - before.cacheReadTokens, cacheWriteTokens: now.cacheWriteTokens - before.cacheWriteTokens };
}

/** Whether a share holds at least the main conversation's tokens (`least`), and whether it is exactly them. */
export const holds = (share: Usage, least: Usage): boolean => KINDS.every((k) => (share[k] ?? 0) >= (least[k] ?? 0));
export const equals = (share: Usage, own: Usage): boolean => KINDS.every((k) => (share[k] ?? 0) === (own[k] ?? 0));

/** A usage object of the API's shape (`input_tokens`, …). */
export function usageOf(raw: unknown): Required<Usage> | undefined {
  const u = fieldsOrNull(raw);
  if (!u) return undefined;
  const input = num(u.input_tokens);
  const output = num(u.output_tokens);
  if (input === undefined && output === undefined) return undefined;
  return { inputTokens: input ?? 0, outputTokens: output ?? 0, cacheReadTokens: num(u.cache_read_input_tokens) ?? 0, cacheWriteTokens: num(u.cache_creation_input_tokens) ?? 0 };
}

/** Claude Code 2.1.277 and later count on from what the resumed conversation had spent; undefined when the version is not known. */
function restoresTotals(version: string | undefined): boolean | undefined {
  const [, major, minor, patch] = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "") ?? [];
  if (!major) return undefined;
  const at = Number(major) * 1e8 + Number(minor) * 1e4 + Number(patch);
  return at >= 200_010_277;
}

/**
 * One process's result lines, each with the turn's own share added: `turn_cost_usd` and `turn_usage`
 * (the four kinds, subagents included). Give it every result line handed on, once and in order; what
 * was spent up to one that was not handed on counts with the next. The first line of a process that
 * resumed a conversation goes on as it is when it cannot be told what was spent before: whoever
 * remembers the conversation's totals can (develop/usage.ts).
 */
export class TurnShares {
  private before: Totals | undefined;
  private version: string | undefined;

  /** `resumed`: the process goes on with a conversation (or a copy of one). */
  constructor(private readonly resumed: boolean) {
    if (!resumed) this.before = ZERO;
  }

  /** The process's `system` `init` line names its version. */
  init(ev: Record<string, unknown>): void {
    if (ev.subtype === "init" && typeof ev.claude_code_version === "string") this.version = ev.claude_code_version;
  }

  result(line: string, ev: Record<string, unknown>): string {
    const now = totalsOf(ev);
    if (!now) return line;
    const own = usageOf(ev.usage);
    if (!this.before && this.resumed && (restoresTotals(this.version) === false || (own && equals(now, own)))) this.before = ZERO;
    // Totals that went down were counted anew: the conversation was cleared.
    const share = this.before && (growth(now, this.before) ?? now);
    this.before = now;
    if (!share) return line;
    const { costUsd, ...tokens } = share;
    const usage = !own || holds(tokens, own) ? { turn_usage: { input_tokens: tokens.inputTokens, output_tokens: tokens.outputTokens, cache_read_input_tokens: tokens.cacheReadTokens, cache_creation_input_tokens: tokens.cacheWriteTokens } } : {};
    return JSON.stringify({ ...ev, turn_cost_usd: costUsd, ...usage });
  }
}
