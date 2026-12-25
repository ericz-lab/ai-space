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

test("in an agent's turn the commands that change apps go with its run token", async () => {
  const env = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_URL: "http://127.0.0.1:8711", SPACE_API_TOKEN: "op-token", SPACE_RUN_TOKEN: "srt_turn" };
  const refused = { status: 403, body: { ok: false, error: "the person said no" } };
  for (const argv of [["create", "notes"], ["build", "notes"], ["install", "gems"], ["upgrade", "gems"]]) {
    const r = await runCli(["app", ...argv], (t) => t.scripted.reply(refused), { env });
    expect(r.code).toBe(1);
    expect(r.calls[0]!.headers.authorization).toBe("Bearer srt_turn");
    expect(r.err.at(-1)).toContain("the person said no");
  }
  // The same Space by another name of this machine is still held to the switch.
  const alias = await runCli(["app", "build", "notes", "--url", "http://localhost:8711"], (t) => t.scripted.reply(refused), { env });
  expect(alias.calls.map((c) => [c.url, c.headers.authorization])).toEqual([["http://127.0.0.1:8711/api/studio/apps/notes/build", "Bearer srt_turn"]]);
  // The turn is over: no operator token to look for.
  const late = await runCli(["app", "build", "notes"], (t) => t.scripted.reply({ status: 401, body: { ok: false, error: "this turn has ended" } }), { env });
  expect(late.err.at(-1)).toContain("this turn has ended");
  expect(late.err.at(-1)).not.toContain("operator token");
});

test("in an agent's turn another Space is changed only once the turn's own Space allows it", async () => {
  const env = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_URL: "http://127.0.0.1:8711", SPACE_API_TOKEN: "op-token", SPACE_RUN_TOKEN: "srt_turn" };
  const argv = ["app", "build", "notes", "--url", "http://david:8700"];
  const refused = await runCli(argv, (t) => t.scripted.reply({ status: 403, body: { ok: false, error: "the person said no" } }), { env });
  expect(refused.code).toBe(1);
  expect(refused.calls.map((c) => c.url)).toEqual(["http://127.0.0.1:8711/api/permissions/elsewhere"]);
  const allowed = await runCli(argv, (t) => {
    t.scripted.reply({ status: 200, body: { ok: true } });
    t.scripted.reply({ status: 200, body: { ok: true, build: { app: "notes", version: "1.0.1", action: "upgraded" } } });
  }, { env });
  expect(allowed.code).toBe(0);
  expect(allowed.calls.map((c) => [c.url, c.headers.authorization])).toEqual([
    ["http://127.0.0.1:8711/api/permissions/elsewhere", "Bearer srt_turn"],
    ["http://david:8700/api/studio/apps/notes/build", "Bearer op-token"],
  ]);
});
