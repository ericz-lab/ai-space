import { expect, test } from "bun:test";
import { runCli } from "./testing.ts";

test("event emit passes the body through", async () => {
  const r = await runCli(["event", "emit", "ping", "--app", "demo", "--data", '{"x":1}'], (t) => t.scripted.reply({ status: 202, body: { ok: true, event: { id: 1, name: "demo/ping", app: "demo", at: "x" }, matched: ["demo/tick"] } }));
  expect(r.calls[0]).toMatchObject({ method: "POST", body: { name: "ping", app: "demo", data: { x: 1 } } });
  expect(r.out[0]).toBe("demo/ping #1: matched demo/tick");
});
