import { describe, expect, test } from "bun:test";
import { TurnShares } from "../runtimes/claude-figures.ts";
import { answerCost, Bill } from "./cost.ts";
import { jobReport, Lines, personAnswer, readLine } from "./protocol.ts";
import type { JobView, TokenUsage } from "./types.ts";

const usage = (input: number, output = 0): TokenUsage => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });

describe("what comes in", () => {
  test("a message as text or blocks, pictures too; what the harness cannot use is left out", () => {
    expect(readLine('{"type":"user","message":{"role":"user","content":"hi"}}')).toEqual({ type: "user", content: [{ type: "text", text: "hi" }], raw: "hi" });
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } };
    const line = readLine(JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "see" }, image, { type: "video" }] } }));
    expect(line).toMatchObject({ type: "user", content: [{ type: "text", text: "see" }, image] });
    expect(readLine('{"type":"keep_alive"}')).toEqual({ type: "other" });
    expect(() => readLine("not json")).toThrow();
  });

  test("an answer to a card: allowed with rules for the session, refused with its reason", () => {
    const answer = (response: object) => {
      const line = readLine(JSON.stringify({ type: "control_response", response }));
      return line.type === "control_response" ? personAnswer(line) : null;
    };
    const updatedPermissions = [{ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Bash", ruleContent: "git log:*" }, { toolName: "Read" }] }];
    expect(answer({ subtype: "success", request_id: "1", response: { behavior: "allow", updatedInput: { a: 1 }, updatedPermissions } })).toEqual({ behavior: "allow", updatedInput: { a: 1 }, rules: ["Bash(git log:*)", "Read"] });
    expect(answer({ subtype: "success", request_id: "1", response: { behavior: "deny", message: "not now" } })).toEqual({ behavior: "deny", message: "not now" });
    // Whatever is no clear yes is a no.
    expect(answer({ subtype: "error", request_id: "1", error: "gone" })).toEqual({ behavior: "deny", message: "gone" });
    expect(answer({ subtype: "success", request_id: "1", response: {} })).toMatchObject({ behavior: "deny" });
  });
});

describe("what goes out", () => {
  test("a card says what a command is for; why it asks is added when it tells the person something", () => {
    const lines = new Lines(() => "s1");
    const card = (r: { reason: string; routine?: true }, input: object = { command: "bun test", description: "Run the tests" }) => (lines.canUseTool("1", { tool: "Bash", input, toolUseId: "t", rules: [], ...r }) as unknown as { request: object }).request;
    expect(card({ reason: "bun is not known to only read", routine: true })).toMatchObject({ description: "Run the tests" });
    expect(card({ reason: "bun is not known to only read", routine: true })).not.toHaveProperty("decision_reason");
    expect(card({ reason: "it runs outside the sandbox" })).toMatchObject({ description: "Run the tests · it runs outside the sandbox", decision_reason: "it runs outside the sandbox" });
    const bare = card({ reason: "bun is not known to only read", routine: true }, { command: "bun test" });
    expect("description" in bare || "decision_reason" in bare).toBe(false);
  });

  test("a message said back names its pictures and leaves their bytes out", () => {
    const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
    const back = (raw: unknown) => (new Lines(() => "s1").replay(raw) as unknown as { message: { content: unknown } }).message.content;
    expect(back([{ type: "text", text: "see" }, picture])).toEqual([{ type: "text", text: "see" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "" } }]);
    expect(back("hi")).toBe("hi");
  });

  test("a job's report opens as the note by which clients tell it from the person's words", () => {
    const job: JobView = { id: "bash_1", kind: "bash", description: "build", status: "completed", startedAt: 1, endedAt: 2, summary: "ok", toolUseId: "call_1" };
    const text = jobReport(job, "ok\nall of it");
    expect(text.startsWith("<task-notification>")).toBe(true);
    expect(text).toContain("all of it");
  });

  test("running totals give each turn its share, also in a process that resumes a conversation", () => {
    const bill = new Bill(() => ({ contextWindow: 1000, maxOutput: 100 }));
    const lines = new Lines(() => "s1");
    const shares = new TurnShares(false);
    const turn = (n: number) => {
      bill.add("m", usage(n, 1));
      const line = lines.result({ subtype: "success", text: "", ms: 1, apiMs: 1, turns: 1, stopReason: "end_turn", usage: usage(n, 1), totals: bill.totals(), denials: [] });
      return JSON.parse(shares.result(JSON.stringify(line), JSON.parse(JSON.stringify(line)))) as { turn_usage: TokenUsage };
    };
    expect(turn(100).turn_usage.input_tokens).toBe(100);
    expect(turn(30).turn_usage.input_tokens).toBe(30);
  });
});

describe("the bill", () => {
  test("an answer costs its list price, with or without the provider in the model's name; an unknown model makes the sum unknown", () => {
    const flash = answerCost("deepseek/deepseek-v4-flash", usage(1_000_000));
    expect(flash).toBeGreaterThan(0);
    expect(answerCost("deepseek-v4-flash", usage(1_000_000))).toBe(flash!);
    expect(answerCost("nobody/nothing", usage(1))).toBeUndefined();
    const bill = new Bill(() => ({ contextWindow: 1, maxOutput: 1 }));
    expect(bill.costUsd).toBe(0);
    bill.add("nobody/nothing", usage(5));
    bill.add("nobody/other", usage(6));
    expect(bill.costUsd).toBeUndefined();
    expect(bill.usage.input_tokens).toBe(11);
    expect(Object.keys(bill.totals().models)).toEqual(["nobody/nothing", "nobody/other"]);
  });
});
