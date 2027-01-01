import { expect, test } from "bun:test";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

/** `space app exec` (docs/model-machines.md#the-app-there-the-conversation-here): the turn's run token carries one command to the app's machine. */

const env = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_URL: "http://127.0.0.1:8711", SPACE_RUN_TOKEN: "srt_turn" };
const answer = (body: Record<string, unknown>) => ({ status: 200, body: { ok: true, code: 0, stdout: "", stderr: "", ...body } });

test("the command goes as it was written, its output and exit code come back as this command's", async () => {
  const r = await runCli(["app", "exec", "board@hub", "--timeout", "5m", "--", "bun", "cli.ts", "add", "--json", "-q", "a b"], (t) => t.scripted.reply(answer({ code: 4, stdout: "one\ntwo\n", stderr: "careful\n" })), { env });
  expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/away/exec", headers: { authorization: "Bearer srt_turn" }, body: { app: "board@hub", command: ["bun", "cli.ts", "add", "--json", "-q", "a b"], timeoutMs: 300_000 } });
  expect(r.code).toBe(4);
  expect(r.err).toEqual(["careful"]);
});

test("a long text goes as standard input, only when asked", async () => {
  const r = await runCli(["app", "exec", "board@hub", "--stdin", "--", "cat"], (t) => t.scripted.reply(answer({ stdout: "x", cut: true, timedOut: true })), { env, stdin: async () => "long" });
  expect(r.calls[0]!.body).toEqual({ app: "board@hub", command: ["cat"], stdin: "long" });
  expect(r.err).toHaveLength(2);
});

test("it needs a command, and a turn", async () => {
  expect((await runCli(["app", "exec", "board@hub"], () => {}, { env })).code).toBe(EXIT.usage);
  const r = await runCli(["app", "exec", "board@hub", "--", "ls"], () => {}, { env: { ...env, SPACE_RUN_TOKEN: "" } });
  expect(r.code).toBe(EXIT.usage);
  expect(r.calls).toHaveLength(0);
});
