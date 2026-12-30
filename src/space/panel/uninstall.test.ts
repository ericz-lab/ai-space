import { expect, test } from "bun:test";
import { runStopCommand } from "./uninstall.ts";
import { WINDOWS } from "../testing.ts";

test("a stop command answers with its own exit, whatever it leaves running", async () => {
  const started = Date.now();
  expect(await runStopCommand("sleep 8 & echo stopped {app}", "notes")).toEqual({ ok: true });
  expect(Date.now() - started).toBeLessThan(6_000);
  expect(await runStopCommand("echo no unit {app} >&2; exit 5", "notes")).toEqual({ ok: false, error: "exit 5: no unit notes" });
  expect(await runStopCommand("true", "a;b")).toEqual({ ok: false, error: "invalid app name" });
}, 15_000);

test.skipIf(WINDOWS)("its time limit holds for what it waits on", async () => {
  const started = Date.now();
  const r = await runStopCommand("echo waiting; sleep 8; echo done", "notes", { timeoutMs: 300 });
  expect(r).toEqual({ ok: false, error: "no end after 0.3 s: waiting" });
  expect(Date.now() - started).toBeLessThan(4_000);
}, 15_000);
