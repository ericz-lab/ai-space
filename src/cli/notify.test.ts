import { expect, test } from "bun:test";
import { parseNotifyArgs } from "./notify.ts";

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
