import { expect, test } from "bun:test";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

test("api passes bodies through", async () => {
  const api = await runCli(["api", "post", "/api/x", "-"], (t) => t.scripted.reply({ status: 200, body: { ok: true } }), { stdin: async () => '{"a":1}' });
  expect(api.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8700/api/x", body: { a: 1 } });
  expect(api.out.join("\n")).toBe('{\n  "ok": true\n}');
  const bad = await runCli(["api", "GET", "/api/x"], (t) => t.scripted.reply({ status: 404, body: { ok: false, error: "not found" } }));
  expect(bad.code).toBe(EXIT.failed);
});
