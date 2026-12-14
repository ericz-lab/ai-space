import { expect, test } from "bun:test";
import { panelChatCss, splitSelectors, widgetSelector } from "./panel-css.ts";

test("a selector is kept when every class is one the widget draws", () => {
  expect(widgetSelector(".chat-tool.running .chat-tool-title")).toBe(".chat-tool.running .chat-tool-title");
  expect(widgetSelector(".msg.ai .chat-work")).toBe(".msg.ai .chat-work");
  expect(widgetSelector(".inbox-thread .chat-work")).toBeNull();
  expect(widgetSelector(".chat-body .md")).toBeNull();
  expect(widgetSelector(".chat-side-item")).toBeNull();
  expect(widgetSelector("button")).toBeNull();
  expect(widgetSelector(":root[data-backdrop] .md")).toBeNull();
  expect(widgetSelector(':root[data-theme="dark"] .chat-work')).toBe('.root[data-theme="dark"] .chat-work');
});

test("selector lists split at their top-level commas", () => {
  expect(splitSelectors(".a, .b :is(.c, .d)")).toEqual([".a", " .b :is(.c, .d)"]);
});

test("media blocks and the keyframes the kept rules name come along; the rest does not", () => {
  const css = `/* c */ :root { --x: 1; } .tile { color: red; }
@keyframes spin { to { transform: rotate(1turn); } } @keyframes unused { to { opacity: 0; } }
.chat-tool.running { animation: spin 1s infinite; } .inbox .chat-tool, .chat-tool-row { color: blue; }
@media (max-width: 640px) { .chat-tool { gap: 2px; } .tile { gap: 1px; } }`;
  const out = panelChatCss(css);
  expect(out).toContain("@keyframes spin");
  expect(out).not.toContain("unused");
  expect(out).not.toContain(".tile");
  expect(out).not.toContain("--x");
  expect(out).toContain(".chat-tool-row {color: blue;}");
  expect(out).not.toContain(".inbox");
  expect(out).toMatch(/@media \(max-width: 640px\) \{\n\.chat-tool \{gap: 2px;\}\n\}/);
});

test("from the panel's own stylesheet: the reply's parts, not the panel's layout", async () => {
  const out = panelChatCss(await Bun.file(new URL("../styles.css", import.meta.url)).text());
  for (const sel of [".chat-tool-row", ".chat-approval-actions", ".chat-question-options", ".chat-card", ".md pre", ".btn2.primary"]) expect(out).toContain(sel);
  for (const sel of [".tile", ".win ", ".chat-side", ".omni"]) expect(out).not.toContain(sel);
  expect(out.length).toBeLessThan(60_000);
});
