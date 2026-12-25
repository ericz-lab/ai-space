import { expect, test } from "bun:test";
import { runCli } from "./testing.ts";

test("create and build announce themselves on stderr before the request", async () => {
  const build = { app: "notes", version: "1.0.1", action: "upgraded" };
  const created = await runCli(["app", "create", "notes"], (t) => t.scripted.reply({ status: 200, body: { ok: true, dir: "/ws/app-src/notes", build } }));
  expect(created.err).toEqual(["creating notes: making its source, packing and installing it..."]);
  const built = await runCli(["app", "build", "notes"], (t) => t.scripted.reply({ status: 200, body: { ok: true, build } }));
  expect(built.err).toEqual(["building notes: packing and installing it..."]);
  expect(built.out).toEqual(["notes 1.0.1 upgraded"]);
});

test("in an agent's turn the commands that change apps go with its run token, to the Space that started it only", async () => {
  const env = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_URL: "http://127.0.0.1:8711", SPACE_API_TOKEN: "op-token", SPACE_RUN_TOKEN: "srt_turn" };
  const refused = { status: 403, body: { ok: false, error: "the person said no" } };
  for (const argv of [["create", "notes"], ["build", "notes"], ["install", "gems"], ["upgrade", "gems"]]) {
    const r = await runCli(["app", ...argv], (t) => t.scripted.reply(refused), { env });
    expect(r.code).toBe(1);
    expect(r.calls[0]!.headers.authorization).toBe("Bearer srt_turn");
    expect(r.err.at(-1)).toContain("the person said no");
  }
  const elsewhere = await runCli(["app", "build", "notes", "--url", "http://127.0.0.1:9999"], (t) => t.scripted.reply(refused), { env });
  expect(elsewhere.calls[0]!.headers.authorization).toBe("Bearer op-token");
  // The turn is over: no operator token to look for.
  const late = await runCli(["app", "build", "notes"], (t) => t.scripted.reply({ status: 401, body: { ok: false, error: "this turn has ended" } }), { env });
  expect(late.err.at(-1)).toContain("this turn has ended");
  expect(late.err.at(-1)).not.toContain("operator token");
});
