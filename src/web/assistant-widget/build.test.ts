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

test("the model menu is placed against the composer's controls row, never wider than it, so it stays inside the drawer", async () => {
  const css = await Bun.file(new URL("./widget.css", import.meta.url)).text();
  const rule = (sel: string) => css.match(new RegExp(`^${sel.replace(".", "\\.")} \\{([^}]*)\\}`, "m"))?.[1] ?? "";
  expect(rule(".controls")).toContain("position: relative");
  expect(rule(".chip-wrap")).not.toContain("position");
  expect(rule(".menu")).toContain("left: 0");
  expect(rule(".menu")).toContain("width: min(340px, 100%)");
});
