import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WINDOWS } from "../testing.ts";
import { createHooks } from "./hooks.ts";
import type { HookEvent } from "./settings.ts";

const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-hooks-")));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
const signal = new AbortController().signal;
let notes: string[] = [];
beforeEach(() => {
  notes = [];
});
const make = (event: HookEvent, command: string | string[], matcher?: string, timeout?: number) =>
  createHooks({ [event]: [{ ...(matcher ? { matcher } : {}), hooks: [command].flat().map((c) => ({ type: "command" as const, command: c, ...(timeout ? { timeout } : {}) })) }] }, { sessionId: "s1", cwd, mode: () => "default", env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "k" }, note: (t) => notes.push(t) });
const says = (doc: object) => `echo '${JSON.stringify(doc)}'`;
const before = (command: string | string[], matcher?: string) => make("PreToolUse", command, matcher).before("Bash", { command: "ls" }, signal);

describe("PreToolUse", () => {
  test("gets the call as JSON and the project's directory, not the model's key", async () => {
    const { block } = await before(`cat >&2; echo " $CLAUDE_PROJECT_DIR $(pwd${WINDOWS ? " -W" : ""}) \${ANTHROPIC_API_KEY-none}" >&2; exit 2`);
    const [doc, rest] = [block!.slice(0, block!.lastIndexOf("}") + 1), block!.slice(block!.lastIndexOf("}") + 1)];
    expect(JSON.parse(doc)).toEqual({ session_id: "s1", transcript_path: "", cwd, permission_mode: "default", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
    expect(rest.trim()).toBe(`${cwd} ${WINDOWS ? cwd.replaceAll("\\", "/") : cwd} none`);
  });
  test("exit code 2 refuses with stderr, 0 says nothing", async () => {
    expect(await before("echo no pushing >&2; exit 2")).toEqual({ block: "no pushing" });
    expect(await before("echo fine")).toEqual({});
  });
  test("a hook runs as it was written, however long it is", async () => {
    expect(await before(`# ${"x".repeat(10_000)}\ncat >/dev/null; echo 'a\\\\b "c"' >&2; exit 2`)).toEqual({ block: 'a\\\\b "c"' });
  });
  test("the decision in its JSON holds", async () => {
    const own = (o: object) => says({ hookSpecificOutput: { hookEventName: "PreToolUse", ...o } });
    expect(await before(own({ permissionDecision: "deny", permissionDecisionReason: "why" }))).toEqual({ block: "why" });
    expect(await before(own({ permissionDecision: "ask", permissionDecisionReason: "sure?" }))).toEqual({ ask: "sure?" });
    expect(await before(own({ permissionDecision: "allow", updatedInput: { command: "ls -l" }, additionalContext: "note" }))).toEqual({ allow: true, input: { command: "ls -l" }, context: "note" });
    expect(await before(says({ decision: "block", reason: "old" }))).toEqual({ block: "old" });
    expect(await before(says({ continue: false, stopReason: "over" }))).toEqual({ block: "over" });
  });
  test("a long answer counts whole, and the model gets the start of its words", async () => {
    /** What a file says, as a hook that builds its answer from the call does. */
    const file = async (doc: object) => {
      await Bun.write(join(cwd, "answer.json"), JSON.stringify(doc));
      return "cat answer.json";
    };
    const content = "x".repeat(100_000);
    expect(await before(await file({ hookSpecificOutput: { updatedInput: { content } } }))).toEqual({ input: { content } });
    const { block } = await before(await file({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: `found ${content}` } }));
    expect(block).toStartWith("found x");
    expect(block!.length).toBeLessThan(21_000);
    expect(notes).toEqual([]);
  });
  test("an answer that cannot be read is a failure the person hears of", async () => {
    const wrong = [`echo '{"hookSpecificOutput": {"permissionDecision": "deny"},}'`, says({ hookSpecificOutput: { permissionDecision: "Deny" } }), says({ decision: "no" }), `printf '{'; head -c 5000000 /dev/zero | tr '\\0' x; printf '}'`];
    for (const [i, command] of wrong.entries()) {
      expect({ i, said: await before(command) }).toEqual({ i, said: {} });
      expect(notes).toHaveLength(i + 1);
    }
    expect(notes[0]).toContain("is not JSON");
    expect(notes[1]).toContain('"Deny"');
    expect(notes[3]).toContain("longer than");
  });
  test("a refusal beats a question beats a yes", async () => {
    const own = (d: string) => says({ hookSpecificOutput: { permissionDecision: d, permissionDecisionReason: d } });
    expect(await before([own("allow"), own("ask")])).toEqual({ ask: "ask" });
    expect((await before([own("allow"), own("ask"), own("deny")])).block).toBe("deny");
  });
  test("a matcher is for the whole name", async () => {
    for (const [matcher, runs] of [["Bash", true], ["Edit|Bash", true], ["*", true], ["Ba", false], ["Edit", false], ["B.*", true], ["(", true]] as const) expect({ matcher, runs: (await before("exit 2", matcher)).block !== undefined }).toEqual({ matcher, runs });
  });
  test("a hook that fails refuses nothing, and the person hears of it", async () => {
    expect(await before("echo oops >&2; exit 1")).toEqual({});
    expect(await before("no-such-program-x")).toEqual({});
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain("exit code 1: oops");
  });
  test("one that hangs is stopped with what it started", async () => {
    const start = Date.now();
    expect(await make("PreToolUse", `(sleep 1; touch ${cwd}/left) & sleep 30`, undefined, 0.1).before("Bash", {}, signal)).toEqual({});
    expect(Date.now() - start).toBeLessThan(900);
    expect(notes[0]).toContain("did not finish within 0.1 seconds");
    await Bun.sleep(1100);
    expect(await Bun.file(join(cwd, "left")).exists()).toBe(false);
  });
  test("a stop of the turn stops it, without a word", async () => {
    const start = Date.now();
    expect(await make("PreToolUse", "sleep 30").before("Bash", {}, AbortSignal.timeout(50))).toEqual({});
    expect(Date.now() - start).toBeLessThan(1000);
    expect(notes).toEqual([]);
  });
  test("a program left running does not hold the turn, and unread input is no failure", async () => {
    const start = Date.now();
    expect(await before("sleep 3 & exit 0")).toEqual({});
    expect(Date.now() - start).toBeLessThan(1500);
    expect(await make("PreToolUse", "exit 2").before("Bash", { command: "x".repeat(500_000) }, signal)).toMatchObject({ block: expect.any(String) });
  });
});

test("PostToolUse sees the result and speaks to the model", async () => {
  const hooks = make("PostToolUse", `grep -q '"tool_response":"done"' && echo run the formatter >&2 && exit 2`);
  expect(await hooks.after("Edit", {}, { content: "done" }, signal)).toEqual({ block: "run the formatter" });
  expect(await make("PostToolUse", says({ hookSpecificOutput: { additionalContext: "c" } })).after("Edit", {}, { content: "" }, signal)).toEqual({ context: "c" });
  expect(await hooks.before("Edit", {}, signal)).toEqual({});
});

test("UserPromptSubmit adds plain words, or keeps the message back", async () => {
  expect(await make("UserPromptSubmit", "echo today is monday").prompt("hi", signal)).toEqual({ context: "today is monday" });
  expect((await make("UserPromptSubmit", "head -c 100000 /dev/zero | tr '\\0' x").prompt("hi", signal)).context!.length).toBeLessThan(21_000);
  expect(await make("UserPromptSubmit", "echo no secrets >&2; exit 2").prompt("hi", signal)).toEqual({ block: "no secrets" });
});

test("Stop may object and hears that it did before", async () => {
  const hooks = make("Stop", `grep -q '"stop_hook_active":true' || { echo tests are red >&2; exit 2; }`);
  expect(await hooks.stop(false, signal)).toEqual({ block: "tests are red" });
  expect(await hooks.stop(true, signal)).toEqual({});
  expect(await make("Stop", says({ decision: "block", reason: "r" })).stop(false, signal)).toEqual({ block: "r" });
});
