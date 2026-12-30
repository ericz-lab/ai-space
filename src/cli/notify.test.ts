import { expect, test } from "bun:test";
import { parseNotifyArgs } from "./notify.ts";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

test("parseNotifyArgs builds the request body from flags and text", () => {
  expect(parseNotifyArgs(["--level", "warn", "--title", "Backup", "--channel", "ops", "--key", "bk", "--wait", "Restore", "check", "failed"], { SPACE_APP: "my-app" })).toEqual({
    app: "my-app",
    level: "warn",
    title: "Backup",
    channels: ["ops"],
    key: "bk",
    wait: true,
    text: "Restore check failed",
  });
  expect(parseNotifyArgs(["--app", "other", "hi"], { SPACE_APP: "my-app" })).toEqual({ app: "other", text: "hi" });
  expect(() => parseNotifyArgs(["hi"], {})).toThrow(/--app is required/);
  expect(() => parseNotifyArgs(["--app", "a"], {})).toThrow(/text is required/);
  expect(() => parseNotifyArgs(["--app", "a", "--title"], {})).toThrow(/needs a value/);
  expect(() => parseNotifyArgs(["--app", "a", "--loud", "x"], {})).toThrow(/unknown option/);
});

test("notify send presents the app token inside a task and keeps the older flags", async () => {
  const r = await runCli(["notify", "send", "--level", "warn", "--title", "T", "hello", "there"], (t) => t.scripted.reply({ status: 202, body: { ok: true, notification: { id: "n1", deliveries: [{ channel: "default", status: "queued" }] } } }), { env: { SPACE_HOME: "/nonexistent/x", SPACE_APP: "demo", SPACE_APP_TOKEN: "sat_1", SPACE_API_TOKEN: "op" } });
  expect(r.code).toBe(0);
  expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8700/api/notify", headers: { authorization: "Bearer sat_1" }, body: { app: "demo", level: "warn", title: "T", text: "hello there" } });
  expect(r.err[0]).toBe("notify: n1 default=queued");
  // Still queued under --wait (the channel cannot be reached now): not delivered, and it says so.
  const queued = await runCli(["notify", "send", "--app", "demo", "--wait", "hi"], (t) => t.scripted.reply({ status: 200, body: { ok: true, notification: { id: "n5", deliveries: [{ channel: "default", status: "queued", error: "network: offline" }] } } }));
  expect([queued.code, queued.err.join("\n")]).toEqual([1, expect.stringContaining("default=queued (network: offline)")]);
  const alias = await runCli(["notify", "--app", "demo", "hi"], (t) => t.scripted.reply({ status: 202, body: { ok: true, notification: { id: "n2", deliveries: [] } } }));
  expect(alias.calls[0]).toMatchObject({ body: { app: "demo", text: "hi" } });
  // --url after `notify send` is the notification's link, never the address the token is sent to.
  const link = await runCli(["notify", "send", "--app", "demo", "--url", "https://example.test/r/1", "hi"], (t) => t.scripted.reply({ status: 202, body: { ok: true, notification: { id: "n3", deliveries: [] } } }));
  expect(link.calls[0]).toMatchObject({ url: "http://127.0.0.1:8700/api/notify", body: { app: "demo", text: "hi", url: "https://example.test/r/1" } });
  const both = await runCli(["--url", "http://127.0.0.1:8701", "notify", "--app", "demo", "--url=https://example.test/r/2", "hi"], (t) => t.scripted.reply({ status: 202, body: { ok: true, notification: { id: "n4", deliveries: [] } } }));
  expect(both.calls[0]).toMatchObject({ url: "http://127.0.0.1:8701/api/notify", body: { url: "https://example.test/r/2" } });
  const noApp = await runCli(["notify", "send", "hi"]);
  expect(noApp.code).toBe(EXIT.usage);
  expect(noApp.err[0]).toContain("--app is required");
});

test("notify send keeps the undelivered text on stderr when nothing answers", async () => {
  const r = await runCli(["notify", "send", "--app", "demo", "lost"], (t) => t.scripted.reply(new Error("ECONNREFUSED")));
  expect(r.code).toBe(EXIT.unreachable);
  expect(r.err[0]).toContain("undelivered message from demo: lost");
});
