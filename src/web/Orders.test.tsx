import { expect, test } from "bun:test";
import { createElement as h, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DelegationView } from "../space/agents/delegation-view.ts";
import { LangContext } from "./i18n.ts";
import { OrdersLayout } from "./Orders.tsx";
import { translate } from "./messages.ts";
import { DelegationCentre, ModelMenu, NewCentre, OrderBox, TopicCentre, type ModelsView } from "./OrdersConversation.tsx";
import OrdersList from "./OrdersList.tsx";
import OrdersRail from "./OrdersRail.tsx";
import type { Selection, TopicView } from "./orders-rules.ts";

const view = (id: number, over: Partial<DelegationView> = {}): DelegationView => ({
  id, label: `Delegation #${id}`, from: { agent: "space/director", session: "s1" },
  to: { agent: "space/engineer", role: "engineer", title: "Engineer", machine: "", session: "sess", runId: `run-${id}` },
  state: "running", permission: "edit", orderId: null, continued: null, createdAt: "2026-12-01T10:00:00Z", endedAt: null,
  notes: [{ seq: 1, at: "2026-12-01T10:00:00Z", kind: "brief", text: "Goal: fix the header." }], delivered: null, asking: [], unreachableSince: null, ...over,
});
const topic = (id: number, title: string, state: TopicView["state"], lastActiveAt: string, delegations: DelegationView[] = [], over: Partial<TopicView> = {}): TopicView => ({
  id, title, sessionId: `s${id}`, runId: null, state, summary: "", createdAt: "2026-12-01T09:00:00Z", lastActiveAt, archived: false, delegations, ...over,
});
const topics = [
  topic(1, "Header fix", "working", "2026-12-01T10:00:00Z", [view(1), view(2, { state: "done", endedAt: "2026-12-01T10:30:00Z", notes: [{ seq: 1, at: "2026-12-01T10:30:00Z", kind: "result", text: "## Fixed the header" }] })], { orders: 3, full: true }),
  topic(2, "Logs", "needs-you", "2026-12-01T08:00:00Z", [view(3, { state: "waiting", asking: ["Bash: rm -rf build"], to: { agent: "space/engineer", role: "designer", title: "", machine: "david", session: null, runId: "run-3" } })]),
  topic(3, "Old work", "failed", "2026-12-01T11:00:00Z"),
];
const render = (node: ReactNode, lang: "en" | "zh" = "en") => renderToStaticMarkup(h(LangContext.Provider, { value: lang }, node));
const list = (selection: Selection, lang: "en" | "zh" = "en", over: Record<string, unknown> = {}) =>
  render(h(OrdersList, { topics, err: "", selection, onSelect: () => {}, archived: false, onArchived: () => {}, sorting: 2, settingsOn: false, onSettings: () => {}, onClose: () => {}, ...over }), lang);

test("the left column groups the topics needs you, working, ended and nests the delegations that have not ended", () => {
  const html = list(null);
  const heads = [...html.matchAll(/orders-group-head">([^<]+)</g)].map((m) => m[1]);
  expect(heads).toEqual(["Needs you", "Working", "Ended"]);
  const rows = [...html.matchAll(/orders-nav-name">([^<]+)</g)].map((m) => m[1]);
  // Each topic, then its running or waiting delegates; the ended one is not nested.
  expect(rows).toEqual(["Logs", "designer", "Header fix", "Engineer", "Old work"]);
  expect(html).toContain("orders-sub waiting");
  expect(html).toContain("orders-sub-machine\">david<");
  expect(html).toContain("×3");
  expect(html).toContain("full-mark");
  expect(html).toContain("orders-failed\">Failed<");
  expect(html).toContain("2 being sorted");
  expect(html).toContain("New order");
  expect(html).not.toContain("aria-current");
  expect(list(null, "zh")).toContain("等你");
  expect(list(null, "zh")).toContain("新口谕");
});

test("the selected row is marked current: a topic, a nested delegation, or New order", () => {
  const onTopic = list({ kind: "topic", topic: 1 });
  expect(onTopic.match(/aria-current="true"/g)).toHaveLength(1);
  expect(onTopic).toMatch(/orders-topic working on" aria-current="true" title="Header fix"/);
  const onDelegation = list({ kind: "delegation", topic: 2, delegation: 3 });
  expect(onDelegation).toMatch(/orders-sub waiting on" aria-current="true"/);
  expect(onDelegation).not.toMatch(/orders-topic[^"]* on"/);
  expect(list({ kind: "new" })).toMatch(/orders-new on" aria-current="true"/);
  // With Settings open nothing in the list is current but Settings itself.
  const settings = list({ kind: "topic", topic: 1 }, "en", { settingsOn: true });
  expect(settings).not.toContain("aria-current");
  expect(settings).toContain(`aria-pressed="true"`);
});

const centre = (d: DelegationView, lang: "en" | "zh" = "en") =>
  render(h(DelegationCentre, { topic: topics[0]!, d, focusAt: null, onTopic: () => {}, onChanged: () => {}, head: { onBack: () => {}, rail: { on: true, toggle: () => {} } } }), lang);

test("a running delegation opens with its topic, the way back and the box that steers its own run", () => {
  const html = centre(view(1), "zh");
  expect(html).toContain("Header fix");
  expect(html).toContain("Engineer");
  expect(html).toContain("回到话题");
  expect(html).toContain("chat-delegation running");
  expect(html).toContain(`aria-label="给它补一句…"`);
  expect(html).toContain("详情");
  expect(html).not.toContain("这项委派已结束");
});

test("an ended delegation has no box, only the line that further work goes through the Director", () => {
  const html = centre(view(2, { state: "done", endedAt: "2026-12-01T10:30:00Z" }));
  expect(html).not.toContain("Add a line for it");
  expect(html).not.toContain("<textarea");
  expect(html).toContain("This delegation has ended; further work goes through the Director.");
  expect(html.match(/Back to topic/g)).toHaveLength(2);
  // A delegation without a run of its own yet has no box either.
  expect(centre(view(4, { to: { ...view(4).to, runId: null } }))).not.toContain("Add a line for it");
});

test("the rail lists the topic's delegations as cards, waiting first, and the topic's actions", () => {
  const tp = topics[0]!;
  const html = render(h(OrdersRail, { topic: tp, delegations: [view(2, { state: "done", endedAt: "2026-12-01T10:30:00Z", notes: [{ seq: 1, at: "2026-12-01T10:30:00Z", kind: "result", text: "## Fixed the header" }] }), view(5, { state: "waiting" })], orders: [], picked: 2, onPick: () => {}, act: () => {}, onChanged: () => {}, err: "", onHide: () => {} }));
  expect([...html.matchAll(/chat-dlg-id"[^>]*>#(\d+)</g)].map((m) => m[1])).toEqual(["5", "2"]);
  expect(html).toContain(`orders-card done on" aria-pressed="true"`);
  expect(html).toContain("Fixed the header");
  expect(html).toContain("Open in chat");
  expect(html).toContain("Archive");
  // No delegations, no section.
  expect(render(h(OrdersRail, { topic: tp, delegations: [], orders: [], picked: null, onPick: () => {}, act: () => {}, onChanged: () => {}, err: "", onHide: () => {} }))).not.toContain("Delegations");
});

test("the frame shows the rail only for an open topic and says which pane a phone shows", () => {
  const frame = (rail: ReactNode) => render(h(OrdersLayout, { pane: "main", railHidden: false, railOver: false, side: h("p", null, "side"), main: h("p", null, "main"), rail }));
  expect(frame(null)).toContain(`class="orders-body pane-main"`);
  expect(frame(null)).not.toContain("orders-rail");
  expect(frame(h("p", null, "rail"))).toContain(`class="orders-body pane-main has-rail"`);
});

const models: ModelsView = {
  options: [
    { value: "claude/advanced", runtime: "claude", tier: "advanced", model: "fable" },
    { value: "claude/basic", runtime: "claude", tier: "basic", model: "haiku" },
    { value: "codex/intermediate", runtime: "codex", tier: "intermediate", model: "sol", unavailable: "signed-out" },
  ],
  director: { model: null, runtime: "claude" },
};
const conversation = (tp: TopicView, lang: "en" | "zh" = "en") =>
  render(h(TopicCentre, { topic: tp, messages: [], imported: null, orders: [], known: [], run: { steps: [], live: false, message: null, error: "" }, stopping: false, onStop: () => {}, err: "", focusAt: null, onSent: () => {}, head: { onBack: () => {} }, models, onModel: async () => {} }), lang);

test("the message box carries the model control: the topic's model, or Default; none in the delegate's box", () => {
  const chosen = conversation(topic(7, "Weather", "done", "2026-12-01T10:00:00Z", [], { model: "claude/basic", runtime: "claude" }));
  expect(chosen).toContain(`class="orders-model-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="Model: haiku"`);
  expect(chosen).toContain(`orders-model-name">haiku<`);
  // Beside the attach button, closed until pressed.
  expect(chosen).toMatch(/orders-composer-tools"><button[^>]*chat-attach[\s\S]*orders-model-btn/);
  expect(chosen).not.toContain("orders-model-menu");
  const plain = conversation(topic(8, "Logs", "done", "2026-12-01T10:00:00Z", [], { model: null }), "zh");
  expect(plain).toContain(`aria-label="模型: 默认"`);
  expect(plain).toContain(`orders-model-name">默认<`);
  // New order too; the delegate's box has none.
  expect(render(h(NewCentre, { empty: null, onSent: () => {}, head: { onBack: () => {} }, models }))).toContain("orders-model-btn");
  expect(centre(view(1))).not.toContain("orders-model");
  // Without the models (the team route not answered yet) there is no control.
  expect(render(h(NewCentre, { empty: null, onSent: () => {}, head: { onBack: () => {} } }))).not.toContain("orders-model");
});

test("the open menu names what Default stands for, greys an unavailable model and says when a change applies", () => {
  const menu = (over: Partial<Parameters<typeof ModelMenu>[0]>, lang: "en" | "zh" = "en") =>
    render(h(ModelMenu, { value: null, onChange: () => {}, options: models.options, defaultName: "claude", notes: ["Applies from the next turn"], initialOpen: true, ...over }), lang);
  const html = menu({});
  expect(html).toContain(`role="listbox"`);
  expect(html).toMatch(/role="option" aria-selected="true" class="orders-model-opt on"><span>Default<\/span><small>claude<\/small>/);
  // Grouped by runtime; the signed-out one is disabled with the reason.
  expect([...html.matchAll(/orders-model-head">([^<]+)</g)].map((m) => m[1])).toEqual(["claude", "codex"]);
  expect(html).toMatch(/disabled="" class="orders-model-opt"><span>sol<\/span><small>Intermediate · not signed in<\/small>/);
  expect(html).toContain(`orders-model-foot">Applies from the next turn<`);
  // A chosen model no longer offered stays shown, marked.
  expect(menu({ value: "gone/basic" })).toMatch(/<span>gone\/basic<\/span><small>not available<\/small>/);
});

test("the message box is named apart from its placeholder, as a new order or as a follow-up, and the icon buttons have names", () => {
  for (const lang of ["en", "zh"] as const) {
    const label = translate(lang, "orders.followUpLabel");
    expect(label).not.toBe(translate(lang, "orders.newOrder"));
    const html = renderToStaticMarkup(h(LangContext.Provider, { value: lang }, h(OrderBox, { label, placeholder: translate(lang, "orders.followUp"), topic: 7, onSent: () => {} })));
    expect(html).toContain(`aria-label="${label}"`);
    expect(html).toContain(`aria-label="${translate(lang, "orders.attach")}"`);
  }
  const html = renderToStaticMarkup(h(LangContext.Provider, { value: "zh" }, h(OrderBox, { label: translate("zh", "orders.newOrder"), placeholder: translate("zh", "orders.placeholder"), onSent: () => {} })));
  expect(html).toMatch(/<textarea[^>]*aria-label="新口谕"/);
});
