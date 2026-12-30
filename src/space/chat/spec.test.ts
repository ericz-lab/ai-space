import { describe, expect, test } from "bun:test";
import { parseScope, parseTitle, parseTurnInput } from "./spec.ts";

/**
 * The chat API's validation, table by table: every field's cases at and past each limit, each with
 * the exact reason the API answers. A turn is parsed with one field set at a time, then with every
 * pair of valid fields together, so one field's rule never depends on another's.
 */

const outcome = (f: () => unknown): { ok: unknown } | { error: string } => {
  try {
    return { ok: f() };
  } catch (e) {
    return { error: (e as Error).message };
  }
};

const s = (n: number) => "a".repeat(n);
const ok = <T,>(v: T) => ({ ok: v });
const error = (e: string) => ({ error: e });

test("scope: every character, first and later, and every length around the limit", () => {
  const allowedFirst = /[a-z0-9]/i;
  const allowedLater = /[a-z0-9:._/-]/i;
  for (let c = 32; c < 127; c++) {
    const ch = String.fromCharCode(c);
    expect([ch, outcome(() => parseScope(`${ch}x`))]).toEqual([ch, allowedFirst.test(ch) ? ok(`${ch}x`) : error("scope must match [a-z0-9][a-z0-9:._/-]{0,127}")]);
    expect([ch, outcome(() => parseScope(`x${ch}`))]).toEqual([ch, allowedLater.test(ch) ? ok(`x${ch}`) : error("scope must match [a-z0-9][a-z0-9:._/-]{0,127}")]);
  }
  for (const n of [0, 1, 127, 128, 129]) expect([n, "ok" in outcome(() => parseScope(s(n)))]).toEqual([n, n >= 1 && n <= 128]);
  for (const raw of [undefined, null, 5, ["a"], { a: 1 }]) expect(outcome(() => parseScope(raw))).toEqual(error("scope must match [a-z0-9][a-z0-9:._/-]{0,127}"));
});

test("title: trimmed and cut at 80 characters; anything but a string is refused", () => {
  for (const n of [0, 1, 79, 80, 81, 200]) expect([n, parseTitle(`  ${s(n)}  `)]).toEqual([n, s(Math.min(n, 80))]);
  for (const raw of [undefined, null, 5, ["t"]]) expect(outcome(() => parseTitle(raw))).toEqual(error("title must be a string"));
});

/** Each field's cases: the raw value and what the parsed turn holds for it, or the API's reason. */
type Case = [raw: unknown, want: { ok: Record<string, unknown> } | { error: string }];
const DEFAULTS = { message: "hi", attachments: [], tools: [], timeoutMs: 300_000 };

const FIELDS: Record<string, Case[]> = {
  message: [
    ["x", ok({ message: "x" })],
    [s(40_000), ok({ message: s(40_000) })],
    [s(40_001), error("message is longer than 40000 characters")],
    ["", error("message is required")],
    ["  \n", error("message is required")],
    [5, error("message is required")],
    [undefined, error("message is required")],
  ],
  context: [
    [{}, ok({ context: {} })],
    [{ system: "be brief", text: "", ack: "" }, ok({ context: { system: "be brief", text: "", ack: "" } })],
    [{ system: s(200_000) }, ok({ context: { system: s(200_000) } })],
    [{ system: s(200_001) }, error("context.system is longer than 200000 characters")],
    [{ system: "" }, error("context.system must be a non-empty string")],
    [{ system: "  " }, error("context.system must be a non-empty string")],
    [{ system: 5 }, error("context.system must be a non-empty string")],
    [{ text: s(500_000) }, ok({ context: { text: s(500_000) } })],
    [{ text: s(500_001) }, error("context.text is longer than 500000 characters")],
    [{ text: 5 }, error("context.text must be a string")],
    [{ ack: s(2_000) }, ok({ context: { ack: s(2_000) } })],
    [{ ack: s(2_001) }, error("context.ack is longer than 2000 characters")],
    [{ ack: null }, error("context.ack must be a string")],
    [null, error("context must be an object")],
    [[], error("context must be an object")],
    ["text", error("context must be an object")],
  ],
  attachments: [
    [[], ok({ attachments: [] })],
    [[3, 1, 3], ok({ attachments: [3, 1] })],
    [[1, 2, 3, 4], ok({ attachments: [1, 2, 3, 4] })],
    [[1, 1, 2, 2, 3, 3, 4, 4], ok({ attachments: [1, 2, 3, 4] })],
    [[1, 2, 3, 4, 5], error("at most 4 attachments per message")],
    [[0], error("attachments must be an array of ids")],
    [[-1], error("attachments must be an array of ids")],
    [[1.5], error("attachments must be an array of ids")],
    [["1"], error("attachments must be an array of ids")],
    [1, error("attachments must be an array of ids")],
  ],
  model: [
    ["sonnet", ok({ model: "sonnet" })],
    ["openai/gpt-5.5", ok({ model: "openai/gpt-5.5" })],
    ["or/anthropic/claude-sonnet-4.5", ok({ model: "or/anthropic/claude-sonnet-4.5" })],
    ["", error("model must be a model alias or id (letters, digits, . _ : -; after a / also / @ +)")],
    ["two words", error("model must be a model alias or id (letters, digits, . _ : -; after a / also / @ +)")],
    [5, error("model must be a model alias or id (letters, digits, . _ : -; after a / also / @ +)")],
  ],
  tools: [
    [[], ok({ tools: [] })],
    [["Read", " Read ", "", "WebFetch", "WebSearch"], ok({ tools: ["Read", "WebFetch", "WebSearch"] })],
    [["Bash"], error("tool not available in a chat: Bash")],
    [["Read(x)"], error("tool not available in a chat: Read(x)")],
    [["bad tool"], error("tool not available in a chat: bad tool")],
    [[5], error("tools must be an array of strings")],
    ["Read", error("tools must be an array of strings")],
  ],
  thinking: [
    [0, ok({ thinking: 0 })],
    [1, ok({ thinking: 1 })],
    [128_000, ok({ thinking: 128_000 })],
    [128_001, ok({ thinking: 128_000 })],
    [-1, error("thinking must be a non-negative integer (0 turns thinking off)")],
    [1.5, error("thinking must be a non-negative integer (0 turns thinking off)")],
    ["1", error("thinking must be a non-negative integer (0 turns thinking off)")],
  ],
  timeoutMs: [
    [1, ok({ timeoutMs: 1 })],
    [1.4, ok({ timeoutMs: 1 })],
    [1_800_000, ok({ timeoutMs: 1_800_000 })],
    [1_800_001, ok({ timeoutMs: 1_800_000 })],
    [0, error("timeoutMs must be a positive number")],
    [-5, error("timeoutMs must be a positive number")],
    [Number.POSITIVE_INFINITY, error("timeoutMs must be a positive number")],
    [Number.NaN, error("timeoutMs must be a positive number")],
    ["5", error("timeoutMs must be a positive number")],
  ],
  requestId: [
    [s(8), ok({ requestId: s(8) })],
    [`A1._:-${s(74)}`, ok({ requestId: `A1._:-${s(74)}` })],
    [s(7), error("requestId must be 8 to 80 letters, digits, . _ : -")],
    [s(81), error("requestId must be 8 to 80 letters, digits, . _ : -")],
    [`-${s(8)}`, error("requestId must be 8 to 80 letters, digits, . _ : -")],
    ["", error("requestId must be 8 to 80 letters, digits, . _ : -")],
  ],
};

describe("parseTurnInput", () => {
  test("every case of every field, alone", () => {
    expect(parseTurnInput({ message: "hi" })).toEqual(DEFAULTS);
    for (const [field, cases] of Object.entries(FIELDS)) {
      for (const [raw, want] of cases) {
        const body = { message: "hi", [field]: raw };
        const got = outcome(() => parseTurnInput(body));
        expect([field, raw, got]).toEqual([field, raw, "ok" in want ? ok({ ...DEFAULTS, ...want.ok }) : want]);
      }
    }
  });

  test("every pair of valid cases together is the two cases merged", () => {
    const valid = Object.entries(FIELDS).flatMap(([field, cases]) => cases.filter(([, w]) => "ok" in w).map(([raw, w]) => ({ field, raw, parsed: (w as { ok: Record<string, unknown> }).ok })));
    for (const a of valid) {
      for (const b of valid) {
        if (a.field === b.field) continue;
        const got = parseTurnInput({ message: "hi", [a.field]: a.raw, [b.field]: b.raw });
        expect([a.field, b.field, got]).toEqual([a.field, b.field, { ...DEFAULTS, ...a.parsed, ...b.parsed }]);
      }
    }
  });
});
