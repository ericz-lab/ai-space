import { activePrices } from "../prices/book.ts";
import { costOf, pricedAnswer } from "../prices/price.ts";
import { addUsage, zeroUsage } from "./loop.ts";
import type { Totals } from "./protocol.ts";
import type { TokenUsage } from "./types.ts";

/** Whose list prices a model without a provider in its name has, by how its name starts. */
const VENDORS: [RegExp, string][] = [
  [/^deepseek/i, "deepseek"],
  [/^claude/i, "anthropic"],
  [/^(gpt|o\d|codex)/i, "openai"],
  [/^minimax/i, "minimax"],
];

/** What one answer cost at list price (docs/prices.md); undefined when the model has none: never a guess. */
export function answerCost(model: string, u: TokenUsage): number | undefined {
  const slash = model.indexOf("/");
  const name = slash < 0 ? model : model.slice(slash + 1);
  const vendors = new Set([...(slash < 0 ? [] : [model.slice(0, slash)]), ...VENDORS.flatMap(([re, v]) => (re.test(name) ? [v] : []))]);
  for (const vendor of vendors) {
    const found = activePrices().forVendor(vendor, name);
    if (found) return costOf(found.price, pricedAnswer(`${vendor}/${name}`, { inputTokens: u.input_tokens, outputTokens: u.output_tokens, cacheReadTokens: u.cache_read_input_tokens, cacheWriteTokens: u.cache_creation_input_tokens }));
  }
  return undefined;
}

/** What the process has spent, its subagents, side questions and compactions included. */
export class Bill {
  readonly usage = zeroUsage();
  /** Undefined once an answer had no price: a sum that leaves one out would be too low. */
  private cost: number | undefined = 0;
  private readonly models = new Map<string, { usage: TokenUsage; costUsd: number; contextWindow: number; maxOutput: number }>();

  constructor(private readonly limits: (model: string) => { contextWindow: number; maxOutput: number }) {}

  add(model: string, u: TokenUsage): void {
    addUsage(this.usage, u);
    const known = this.models.get(model) ?? { usage: zeroUsage(), costUsd: 0, ...this.limits(model) };
    addUsage(known.usage, u);
    const cost = answerCost(model, u);
    known.costUsd += cost ?? 0;
    this.models.set(model, known);
    this.cost = cost === undefined || this.cost === undefined ? undefined : this.cost + cost;
  }

  /** Undefined when some of it has no price. */
  get costUsd(): number | undefined {
    return this.cost;
  }

  totals(): Totals {
    const models = Object.fromEntries([...this.models].map(([m, t]) => [m, { ...t, usage: { ...t.usage } }]));
    return { costUsd: Object.values(models).reduce((n, m) => n + m.costUsd, 0), models };
  }
}
