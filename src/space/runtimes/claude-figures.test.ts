import { expect, test } from "bun:test";
import { join } from "node:path";
import { TurnShares } from "./claude-figures.ts";

/**
 * A turn's own share of the totals Claude Code's result lines carry (docs/develop.md#usage): of the
 * process, of the conversation it resumed, with and without subagents. The recording is one process
 * answering five times.
 */

const RECORDED = join(import.meta.dir, "fixtures", "claude-background.jsonl");

/** A result line: `own` input tokens of the main conversation, `total` in all so far, the cost so far. */
const line = (own: number, total: number, cost: number) =>
  JSON.stringify({ type: "result", usage: { input_tokens: own, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, total_cost_usd: cost, modelUsage: { a: { inputTokens: total - own, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }, b: { inputTokens: own, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } });
const share = (shares: TurnShares, l: string): { cost: unknown; input: unknown } => {
  const ev = JSON.parse(shares.result(l, JSON.parse(l))) as { turn_cost_usd?: unknown; turn_usage?: { input_tokens: unknown } };
  return { cost: ev.turn_cost_usd, input: ev.turn_usage?.input_tokens };
};
const NONE = { cost: undefined, input: undefined };

test("a new process: the first turn's totals are its own, subagents included; the next ones what the totals grew by", () => {
  const shares = new TurnShares(false);
  expect(share(shares, line(2000, 402_000, 1.5))).toEqual({ cost: 1.5, input: 402_000 });
  expect(share(shares, line(100, 402_100, 1.75))).toEqual({ cost: 0.25, input: 100 });
  expect(share(shares, line(100, 500_000, 2.75))).toEqual({ cost: 1, input: 97_900 });
  // The conversation was cleared: the count starts again.
  expect(share(shares, line(50, 80, 0.5))).toEqual({ cost: 0.5, input: 80 });
});

test("a resumed process: the first turn's share is not guessed, the next ones are known", () => {
  const shares = new TurnShares(true);
  shares.init({ type: "system", subtype: "init", claude_code_version: "2.1.312" });
  expect(share(shares, line(2000, 402_000, 1.5))).toEqual(NONE);
  expect(share(shares, line(100, 412_000, 2))).toEqual({ cost: 0.5, input: 10_000 });
});

test("a resumed process whose totals started at zero: an older CLI's, and totals that are the turn's own tokens", () => {
  const older = new TurnShares(true);
  older.init({ type: "system", subtype: "init", claude_code_version: "2.1.276" });
  expect(share(older, line(2000, 402_000, 1.5))).toEqual({ cost: 1.5, input: 402_000 });
  expect(share(new TurnShares(true), line(2000, 2000, 0.5))).toEqual({ cost: 0.5, input: 2000 });
});

test("the recording: every answer's share adds up to the process's total", async () => {
  const shares = new TurnShares(false);
  const lines = (await Bun.file(RECORDED).text()).split("\n").filter((l) => l.includes('"type":"result"') && l.includes("total_cost_usd"));
  const costs = lines.map((l) => share(shares, l).cost as number);
  expect(costs[1]).toBeCloseTo(0.1053469 - 0.0995355, 7);
  expect(costs.reduce((a, b) => a + b, 0)).toBeCloseTo((JSON.parse(lines.at(-1)!) as { total_cost_usd: number }).total_cost_usd, 7);
});

test("a line without totals goes on as it is", () => {
  const l = '{"type":"result","result":"ok"}';
  expect(new TurnShares(false).result(l, JSON.parse(l))).toBe(l);
});
