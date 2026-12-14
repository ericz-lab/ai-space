import { expect, test } from "bun:test";
import { createElement as h, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ARM_MS, ConfirmButton, SearchField, Segmented, Toast, searchEscape, segStep } from "./Controls.tsx";
import { LangContext } from "./i18n.ts";

const noop = () => {};
const render = (node: ReactNode, lang: "en" | "zh" = "en") => renderToStaticMarkup(h(LangContext.Provider, { value: lang }, node));

test("a confirm button: a small button with its label; armed, the question in its place, for 3 s", () => {
  expect(ARM_MS).toBe(3000);
  const idle = render(h(ConfirmButton, { label: "Delete", ask: "Delete it?", onConfirm: noop }));
  expect(idle).toBe('<button type="button" class="btn2 sm confirm-btn">Delete</button>');
  const armed = render(h(ConfirmButton, { label: "Delete", ask: "Delete it?", onConfirm: noop, armed: true, className: "btn2 ghost" }));
  expect(armed).toBe('<button type="button" class="btn2 ghost confirm-btn armed" title="Delete it?" aria-label="Delete it?"><span class="confirm-ask">Delete it?</span></button>');
  // A glyph-only button keeps its name while idle.
  expect(render(h(ConfirmButton, { label: "✕", title: "Close session", ask: "Close?", onConfirm: noop, className: "term-tab-x" }))).toContain('title="Close session" aria-label="Close session"');
});

test("Escape in a search field clears it first, and only an empty one lets the key go on", () => {
  expect(searchEscape("ab")).toBe("clear");
  expect(searchEscape("")).toBe("pass");
  const empty = render(h(SearchField, { value: "", onChange: noop, label: "Search apps" }));
  expect(empty).toContain('class="search lib-search"');
  expect(empty).toContain('type="search"');
  expect(empty).toContain('aria-label="Search apps"');
  expect(empty).not.toContain("search-clear");
  const typed = render(h(SearchField, { value: "mail", onChange: noop, label: "Search apps", className: "store-search" }), "zh");
  expect(typed).toContain('class="search lib-search store-search"');
  expect(typed).toContain('class="icon-btn search-clear" aria-label="清除"');
});

test("a segmented control: a tablist, the chosen tab raised and the only one in the tab order; arrows wrap", () => {
  const html = render(h(Segmented, { label: "Views", value: "b", onChange: noop, items: [{ id: "a", label: "Topics" }, { id: "b", label: "Board" }, { id: "c", label: "Scheduled" }] }));
  expect(html).toContain('<div role="tablist" aria-label="Views" class="seg">');
  expect(html).toContain('<button type="button" role="tab" aria-selected="false" tabindex="-1"><span class="seg-label">Topics</span></button>');
  expect(html).toContain('<button type="button" role="tab" aria-selected="true" tabindex="0" class="on"><span class="seg-label">Board</span></button>');
  // Nothing chosen (another pane is open): the first tab stays reachable.
  expect(render(h(Segmented, { label: "Views", value: "", onChange: noop, items: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }))).toContain('aria-selected="false" tabindex="0"');
  expect(segStep("ArrowRight", 2, 3)).toBe(0);
  expect(segStep("ArrowLeft", 0, 3)).toBe(2);
  expect(segStep("Home", 2, 3)).toBe(0);
  expect(segStep("End", 0, 3)).toBe(2);
  expect(segStep("Enter", 0, 3)).toBeNull();
});

test("a toast is a status, or an alert when it carries an action", () => {
  expect(render(h(Toast, null, "Added"))).toBe('<div class="toast lib-toast" role="status"><span>Added</span></div>');
  expect(render(h(Toast, { action: { label: "Retry", onClick: noop }, children: "Not saved" }))).toBe('<div class="toast lib-toast" role="alert"><span>Not saved</span><button type="button">Retry</button></div>');
});
