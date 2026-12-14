import { expect, test } from "bun:test";
import { buildAssistantScript, messagesSubset } from "./build.ts";

test("both bundles build; main carries the panel's chat rules and only some of its words", async () => {
  const build = buildAssistantScript();
  const loader = await build("loader");
  const main = await build("main");
  expect(loader.js).toContain("/_space/assistant/main.js");
  expect(loader.js).not.toContain("createRoot");
  expect(main.js).toContain(".chat-tool-row");
  expect(main.js).toContain("Allow");
  expect(main.js).not.toContain("packages.runtime.static");
  expect(loader.etag).toMatch(/^"[0-9a-f]+"$/);
  expect(await build("loader")).toBe(loader); // cached
  expect(loader.js.length).toBeLessThan(40_000);
}, 60_000);

test("the words main carries: the reply's families in both languages", () => {
  const src = messagesSubset();
  expect(src).toContain('"chat.approval.allow"');
  expect(src).toContain('"dlg.state.done"');
  expect(src).not.toContain('"settings.');
});
