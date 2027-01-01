import { expect, test } from "bun:test";
import { micSays, type MicTrouble, micRefused, troubleOf } from "./mic.ts";

test("a refusal is told by where the page runs and what the browser said; a closed prompt is not told", () => {
  expect(troubleOf("Permission dismissed", { client: false, window: false })).toBeNull();
  expect(troubleOf("Permission denied", { client: false, window: false })).toEqual({ kind: "browser", system: false, window: false });
  expect(troubleOf("Permission denied by system", { client: true, window: false })).toEqual({ kind: "client", system: true });
  expect(troubleOf("Permission denied", { client: false, phone: true, window: false })).toEqual({ kind: "phone" });
});

test("each case has one thing to do, and only one that works there", () => {
  const client: MicTrouble = { kind: "client", system: false };
  expect(micSays(client, "denied", true)).toEqual({ text: "mic.system", act: "open" });
  expect(micSays(client, "restart", true)).toEqual({ text: "mic.restart", act: "restart" });
  expect(micSays(client, "ok", true)).toEqual({ text: "mic.on" });
  // The switch is on and the system still refuses this process.
  expect(micSays({ kind: "client", system: true }, "ok", false)).toEqual({ text: "mic.restart", act: "restart" });
  // A client that cannot open the page gets words, not a button.
  expect(micSays(client, null, false)).toEqual({ text: "mic.older" });
  expect(micSays({ ...client, app: true }, null, false)).toEqual({ text: "mic.update" });
  expect(micSays({ kind: "browser", system: false }, null, false)).toEqual({ text: "mic.browser" });
  expect(micSays({ kind: "browser", system: false, window: true }, null, false)).toEqual({ text: "mic.window" });
  expect(micSays({ kind: "browser", system: true }, null, false)).toEqual({ text: "mic.browserSystem" });
  expect(micSays({ kind: "off", app: "Notes" }, null, false)).toEqual({ text: "mic.off", act: "change" });
});

test("in a phone's client the way is the phone's own settings: a button where the client takes it, words where it does not", () => {
  const phone: MicTrouble = { kind: "phone" };
  expect(micSays(phone, null, false)).toEqual({ text: "mic.phone" });
  expect(micSays(phone, "denied", true)).toEqual({ text: "mic.system", act: "open" });
  // Refused before the client said why.
  expect(micSays(phone, "ok", false)).toEqual({ text: "mic.system", act: "open" });
  expect(micSays(phone, "ok", true)).toEqual({ text: "mic.on" });
  // No phone client takes the link that starts it again.
  expect(micSays(phone, "restart", true).act).toBe("open");
});

test("a page without the notice says a refusal itself", () => {
  expect(micRefused("Permission denied")).toBe(false);
});
