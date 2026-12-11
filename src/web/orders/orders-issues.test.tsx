import { expect, test } from "bun:test";
import { createElement as h, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LangContext } from "../i18n.ts";
import { TopicFacts } from "./OrdersConversation.tsx";
import { FromIssue, IssueLink, IssueWatchSection } from "./OrdersIssues.tsx";
import OrdersRail from "./OrdersRail.tsx";
import type { TopicView } from "../orders-rules.ts";

/** Orders from GitHub issues in the panel (docs/orders.md#issues): static renders in both languages. */

const render = (node: ReactNode, lang: "en" | "zh" = "en") => renderToStaticMarkup(h(LangContext.Provider, { value: lang }, node));
const noop = () => {};
const issue = { url: "https://github.com/acme/widgets/issues/12", repo: "acme/widgets", number: 12 };
const topic: TopicView = { id: 7, title: "widgets#12 Export is broken", sessionId: null, runId: null, state: "working", summary: "", createdAt: "2026-12-09T00:00:00Z", lastActiveAt: "2026-12-09T00:00:00Z", archived: false, mode: "plan", issue };

test("a topic's issue is a link to GitHub, in the rail and in the title bar", () => {
  const link = render(h(IssueLink, { issue }));
  expect(link).toContain('href="https://github.com/acme/widgets/issues/12"');
  expect(link).toContain('target="_blank"');
  expect(link).toContain('rel="noopener noreferrer"');
  expect(link).toContain(">acme/widgets#12 <svg");
  const rail = render(h(OrdersRail, { topic, delegations: [], orders: [{ id: 30, label: "Order #30", topic: 7, text: "Work on this GitHub issue", via: "issue", createdAt: "2026-12-09T00:00:00Z", routedBy: "person", waiting: false }], picked: null, onPick: noop, act: noop, onChanged: noop, err: "", onHide: noop }));
  expect(rail).toContain("<dt>Issue</dt>");
  expect(rail).toContain("from a GitHub issue");
  expect(render(h(OrdersRail, { topic, delegations: [], orders: [], picked: null, onPick: noop, act: noop, onChanged: noop, err: "", onHide: noop }), "zh")).toContain("<dt>议题</dt>");
  expect(render(h(TopicFacts, { topic }))).toContain("orders-issue-link");
  expect(render(h(OrdersRail, { topic: { ...topic, issue: undefined }, delegations: [], orders: [], picked: null, onPick: noop, act: noop, onChanged: noop, err: "", onHide: noop }))).not.toContain("<dt>Issue</dt>");
});

test("New order's line and Settings' section say what they do, in both languages", () => {
  const en = render(h(FromIssue, { onOpened: noop }));
  expect(en).toContain("From a GitHub issue");
  expect(en).toContain('placeholder="Issue link or owner/name#12"');
  expect(en).toMatch(/type="checkbox" checked=""/);
  expect(en).toContain("Plan first");
  expect(en).toContain("not as instructions");
  expect(render(h(FromIssue, { onOpened: noop }), "zh")).toContain("从 GitHub 议题开始");
  const settings = render(h(IssueWatchSection));
  expect(settings).toContain("GitHub issues");
  expect(settings).toContain("Nothing runs until a repository is added");
  expect(render(h(IssueWatchSection), "zh")).toContain("添加仓库之前不会运行");
});
