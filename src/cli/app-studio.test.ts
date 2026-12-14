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
