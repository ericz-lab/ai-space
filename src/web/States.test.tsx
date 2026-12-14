import { expect, test } from "bun:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EmptyState, Loading, Notice, Spinner } from "./States.tsx";

const noop = () => {};

test("an empty state: centred title, an optional icon, hint and small action; small drops the icon", () => {
  const full = renderToStaticMarkup(h(EmptyState, { icon: h("svg"), title: "No notifications yet", hint: "Apps write here.", action: { label: "Add one", onClick: noop } }));
  expect(full).toContain('class="empty-state"');
  expect(full).toContain('<span class="empty-state-icon" aria-hidden="true"><svg></svg></span>');
  expect(full).toContain('<p class="empty-state-title">No notifications yet</p>');
  expect(full).toContain('<p class="empty-state-hint">Apps write here.</p>');
  expect(full).toContain('<button type="button" class="btn2 sm">Add one</button>');
  const small = renderToStaticMarkup(h(EmptyState, { icon: h("svg"), title: "Nothing", small: true, className: "x" }));
  expect(small).toContain('class="empty-state small x"');
  expect(small).not.toContain("empty-state-icon");
  expect(small).not.toContain("<button");
});

test("one spinner in three sizes, hidden from screen readers; Loading is a status with an optional word", () => {
  expect(renderToStaticMarkup(h(Spinner))).toBe('<span class="spin" aria-hidden="true"></span>');
  expect(renderToStaticMarkup(h(Spinner, { size: "sm" }))).toBe('<span class="spin sm" aria-hidden="true"></span>');
  expect(renderToStaticMarkup(h(Spinner, { size: "lg", className: "desk-spin" }))).toBe('<span class="spin lg desk-spin" aria-hidden="true"></span>');
  expect(renderToStaticMarkup(h(Loading))).toBe('<div class="loading" role="status"><span class="spin" aria-hidden="true"></span></div>');
  expect(renderToStaticMarkup(h(Loading, { label: "Loading…", small: true }))).toBe('<div class="loading small" role="status"><span class="spin" aria-hidden="true"></span><span>Loading…</span></div>');
});

test("a notice: muted by default; danger is an alert with its Retry as a link button", () => {
  expect(renderToStaticMarkup(h(Notice, null, "Saved."))).toBe('<p class="notice muted"><span class="notice-text">Saved.</span></p>');
  expect(renderToStaticMarkup(h(Notice, { tone: "warning", children: "Old data" }))).toBe('<p class="notice warning"><span class="notice-text">Old data</span></p>');
  const danger = renderToStaticMarkup(h(Notice, { tone: "danger", action: { label: "Retry", onClick: noop }, children: "Couldn't load this: 502" }));
  expect(danger).toBe('<p class="notice danger" role="alert"><span class="notice-text">Couldn&#x27;t load this: 502</span><button type="button" class="linkbtn">Retry</button></p>');
});
