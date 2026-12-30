import { expect, test } from "bun:test";
import { createElement as h, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ORDER_VIA } from "../../space/orders/types.ts";
import type { DelegationView } from "../../space/agents/delegation-view.ts";
import { LangContext } from "../i18n.ts";
import { KeepNote, OrdersLayout, ShortcutSheet, isFirstOrder } from "./Orders.tsx";
import { translate } from "../messages.ts";
import { DelegationCentre, NewCentre, TopicCentre, TopicFacts } from "./OrdersConversation.tsx";
import OrdersBoard from "./OrdersBoard.tsx";
import { Composer, ModelMenu, type ComposerProps, type ToOption } from "./OrdersComposer.tsx";
import OrdersSchedules, { type ScheduleView } from "./OrdersSchedules.tsx";
import type { ModelChoice } from "../api.ts";
import OrdersList from "./OrdersList.tsx";
import OrdersRail from "./OrdersRail.tsx";
import { TeamContext } from "../OrdersBits.tsx";
import { GroupCentre, GroupComposer, GroupRail, NewGroupCentre } from "./OrdersGroup.tsx";
import type { GroupMemberView, GroupMessageView, GroupView, Member, Message, Selection, TopicView } from "../orders-rules.ts";
import type { LiveRun } from "../run-follow.ts";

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
  render(h(OrdersList, { topics, err: "", selection, onSelect: () => {}, archived: false, onArchived: () => {}, sorting: 2, settingsOn: false, onSettings: () => {}, ...over }), lang);

const noop = () => {};
const headA = { onBack: noop, rail: { on: true, toggle: noop } };

test("the left column: views, New order, search, topics grouped needs you, working, ended (today and earlier), delegations nested", () => {
  const html = list(null);
  expect(html).toContain(`role="tablist"`);
  expect([...html.matchAll(/role="tab" aria-selected="(true|false)"[^>]*>.*?<span class="seg-label">([^<]+)</g)].map((m) => `${m[2]}:${m[1]}`)).toEqual(["Topics:true", "Board:false", "Scheduled:false"]);
  expect(html).toContain(`type="search"`);
  const heads = [...html.matchAll(/orders-group-head">([^<]+)</g)].map((m) => m[1]);
  expect(heads).toEqual(["Groups", "Needs you", "Working", "Earlier"]);
  const rows = [...html.matchAll(/orders-nav-name">([^<]+)</g)].map((m) => m[1]);
  // Each topic, then its running or waiting delegates; the ended one is not nested.
  expect(rows).toEqual(["Logs", "designer", "Header fix", "Engineer", "Old work"]);
  expect(html).toContain("orders-sub waiting");
  expect(html).toContain(`orders-sub-machine">david<`);
  expect(html).toContain("×3");
  expect(html).not.toContain("full-mark");
  // One glyph set, colour for state only: the failed topic's red dot, the waiting one's question mark.
  expect(html).toContain(`orders-glyph failed`);
  expect(html).toContain(`orders-glyph needs`);
  // Working rows hold still in the column: a static half-filled dot, never the spinner.
  expect(html).toContain(`orders-glyph working still`);
  expect(html).not.toMatch(/orders-glyph working"/);
  expect(html).toContain("2 being sorted");
  expect(html).toContain("New order");
  expect(html).not.toContain("aria-current");
  // No emoji or ad-hoc symbols for the icons.
  expect(html).not.toMatch(/[✕⚙＋📎]/u);
  const zh = list(null, "zh");
  expect(zh).toContain("等你");
  expect(zh).toContain("新口谕");
  expect(zh).toContain("调度台");
  expect(zh).toContain("定时");
});

test("unread rows are bold with a dot; a member-led topic shows its lead; search narrows the rows", () => {
  const led = topic(9, "Notes", "working", "2026-12-01T12:00:00Z", [], { lead: { agent: "space/assistant", role: "researcher", title: "Researcher", i18n: { zh: { title: "研究员" } }, permission: "ask" } });
  const html = list(null, "zh", { topics: [...topics, led], seen: { since: "2026-12-01T09:30:00Z", topics: {} } });
  expect(html).toMatch(/orders-topic working unread" title="Notes"/);
  expect(html).toContain("orders-unread-dot");
  expect(html).not.toMatch(/unread" title="Logs"/);
  expect(html).toMatch(/orders-row-lead">.*研究员/);
  const found = list(null, "en", { query: "header" });
  expect([...found.matchAll(/orders-nav-name">([^<]+)</g)].map((m) => m[1])).toEqual(["Header fix", "Engineer"]);
  expect(list(null, "en", { query: "zzz" })).toContain("No topic matches");
});

test("delegates are named by the current team in the page's language", () => {
  const team = [{ role: "engineer", title: "Engineer", i18n: { zh: { title: "工程师" } }, agent: "space/engineer", summary: "", model: null, permission: "edit" as const, enabled: true, builtin: true, updatedAt: "" }];
  const html = renderToStaticMarkup(h(LangContext.Provider, { value: "zh" }, h(TeamContext.Provider, { value: team },
    h(OrdersList, { topics, err: "", selection: null, onSelect: noop, archived: false, onArchived: noop, sorting: 0, settingsOn: false, onSettings: noop }))));
  const rows = [...html.matchAll(/orders-nav-name">([^<]+)</g)].map((m) => m[1]);
  expect(rows).toEqual(["Logs", "designer", "Header fix", "工程师", "Old work"]);
  expect(html).toContain("工程师 正在处理");
});

test("the selected row is marked current: a topic, a nested delegation, or New order", () => {
  const onTopic = list({ kind: "topic", topic: 1 });
  expect(onTopic.match(/aria-current="page"/g)).toHaveLength(1);
  expect(onTopic).toMatch(/orders-topic working on" aria-current="page" title="Header fix"/);
  const onDelegation = list({ kind: "delegation", topic: 2, delegation: 3 });
  expect(onDelegation).toMatch(/orders-sub waiting on" aria-current="page"/);
  expect(onDelegation).not.toMatch(/orders-topic[^"]* on"/);
  expect(list({ kind: "new" })).toMatch(/btn2 primary orders-new on" aria-current="page"/);
  // With Settings open nothing in the list is current but Settings itself.
  const settings = list({ kind: "topic", topic: 1 }, "en", { settingsOn: true });
  expect(settings).not.toContain("aria-current");
  expect(settings).toContain(`aria-pressed="true"`);
});

test("the title bar of a working topic has no spinner, only its state words; other states keep their glyph", () => {
  const working = render(h(TopicFacts, { topic: topics[0]! }), "zh");
  expect(working).not.toContain("orders-glyph");
  expect(working).toContain(`orders-state working">处理中<`);
  expect(render(h(TopicFacts, { topic: topics[2]! }))).toContain("orders-glyph failed");
});

const idle: LiveRun = { steps: [], live: false, message: null, error: "" };
const centre = (d: DelegationView, lang: "en" | "zh" = "en", over: { messages?: Message[] | null; unread?: boolean; run?: LiveRun } = {}) =>
  render(h(DelegationCentre, { topic: topics[0]!, d, messages: [], unread: false, run: idle, focusAt: null, onTopic: noop, onChanged: noop, head: headA, ...over }), lang);

test("a running delegation opens with its topic, its state, the way back and the box that steers its own run", () => {
  const html = centre(view(1), "zh");
  expect(html).toContain("Header fix");
  expect(html).toContain("Engineer");
  expect(html).toContain(`orders-state working">进行中<`);
  expect(html).toContain("回到话题");
  expect(html).toContain(`aria-label="给它补一句…"`);
  expect(html).toContain("orders-composer-line");
  expect(html).not.toContain("这项委派已结束");
  // Not a card inside a card: no delegation card, no link out, Stop in the live line.
  expect(html).not.toContain("chat-delegation");
  expect(html).not.toContain("打开受托方的对话");
  expect(html).toContain("orders-stop-pill");
  expect(html).not.toContain("full-mark");
  // While the session is read.
  expect(centre(view(1), "en", { messages: null })).toContain('class="loading" role="status"');
});

test("an ended delegation has no box, only the line that further work goes through the Director", () => {
  const html = centre(view(2, { state: "done", endedAt: "2026-12-01T10:30:00Z" }));
  expect(html).not.toContain("Add a line for it");
  expect(html).not.toContain("<textarea");
  expect(html).not.toContain("orders-stop-pill");
  expect(html).toContain("This delegation has ended; further work goes through the Director.");
  // A delegation without a run of its own yet has no box either.
  expect(centre(view(4, { to: { ...view(4).to, runId: null } }))).not.toContain("Add a line for it");
});

test("the delegate's conversation is drawn flat: the brief as the delegator's message, its steps, the added message the transcript lacks before the reply", () => {
  const d = view(3, { state: "done", endedAt: "2026-12-01T10:30:00Z", notes: [
    { seq: 1, at: "2026-12-01T10:00:00Z", kind: "brief", text: "Goal: fix the header." },
    { seq: 2, at: "2026-12-01T10:05:00Z", kind: "say", text: "also the label", taken: true, readAt: "2026-12-01T10:06:00Z" },
    { seq: 3, at: "2026-12-01T10:30:00Z", kind: "result", text: "Fixed the header and the label." },
  ] });
  const messages: Message[] = [
    { role: "user", text: "〔Delegation #3 · from the Director〕\nGoal: fix the header." },
    { role: "ai", text: "", steps: [{ kind: "tool", name: "Bash", input: "bun test", output: "ok", failed: false }, { kind: "text", text: "Fixed the **header** and the label." }] },
    { role: "user", text: "and the colour?" },
    { role: "ai", text: "Blue." },
  ];
  const html = centre(d, "zh", { messages });
  expect(html).not.toContain("chat-delegation");
  expect(html).not.toContain("chat-dlg-run");
  // The brief: the delegator named above it, the header gone.
  expect(html).toMatch(/orders-msg person from"><small>总管 交代的任务<\/small>Goal: fix the header\.<\/div>/);
  expect(html).not.toContain("〔Delegation");
  // The delegate's steps and words as the topic draws its lead's.
  expect(html).toContain("<strong>header</strong>");
  expect(html).toContain("chat-tools");
  // The person's own words in the delegate's chat stay theirs.
  expect(html).toMatch(/orders-msg person">and the colour\?<\/div>/);
  // The added message, not in the transcript, with its fate, before the final reply.
  expect(html).toContain("总管 追加 · ");
  expect(html).toContain("chat-dlg-fate read");
  expect(html.indexOf("also the label")).toBeLessThan(html.indexOf("Blue."));
  expect(html.indexOf("and the colour?")).toBeLessThan(html.indexOf("also the label"));
  // The result note is not repeated: the transcript holds the reply.
  expect(html).not.toContain("Fixed the header and the label.</p>");
});

test("without a transcript the delegation is never blank: the brief, added messages, the result, and a working line while it runs", () => {
  const ended = view(5, { state: "stopped", endedAt: "2026-12-01T10:30:00Z", to: { ...view(5).to, session: null }, notes: [
    { seq: 1, at: "2026-12-01T10:00:00Z", kind: "brief", text: "Goal: fix the header." },
    { seq: 2, at: "2026-12-01T10:05:00Z", kind: "say", text: "also the label", taken: false, reason: "ended" },
    { seq: 3, at: "2026-12-01T10:20:00Z", kind: "stop", text: "", reason: "person" },
    { seq: 4, at: "2026-12-01T10:30:00Z", kind: "result", text: "## Half done" },
  ], delivered: "held" });
  const html = centre(ended);
  expect(html).toMatch(/orders-msg person from"><small>Brief from Director<\/small>Goal: fix the header\.<\/div>/);
  expect(html).toContain("also the label");
  expect(html).toContain("not taken: the delegate&#x27;s turn had ended");
  expect(html).toContain('<h2 dir="auto">Half done</h2>');
  expect(html).toContain("Stopped by you");
  expect(html).toContain("The result is held");
  expect(html).toContain(`orders-state ">Stopped<`);
  // A session that could not be read says so; a running one says it works, with Stop.
  expect(centre(ended, "en", { unread: true })).toContain("The delegate&#x27;s conversation cannot be read here");
  const running = centre(view(6, { to: { ...view(6).to, session: null } }));
  expect(running).toContain("Goal: fix the header.");
  expect(running).toContain("Engineer is working");
  expect(running).toContain("orders-stop-pill");
  const asking = centre(view(7, { state: "waiting", asking: ["Bash: rm -rf build"] }));
  expect(asking).toContain("orders-asking");
  expect(asking).toContain("Engineer waits for your answer above");
});

test("a running delegate's turn is followed in the column: the brief, its steps, the live line with its step and Stop", () => {
  const run: LiveRun = { live: true, message: "〔Delegation #1 · from the Director〕\nGoal: fix the header.", error: "", steps: [
    { id: "tool:1", kind: "tool", name: "Bash", text: "bun test", output: "", state: "running" },
  ] };
  const html = centre(view(1), "en", { messages: [{ role: "user", text: "〔Delegation #1 · from the Director〕\nGoal: fix the header." }], run });
  // The transcript's copy of the running turn is cut: the brief once.
  expect(html.match(/Goal: fix the header\./g)).toHaveLength(1);
  expect(html).toContain("Brief from Director");
  expect(html).toContain("orders-live-foot");
  expect(html).toContain("Engineer is working");
  expect(html).toContain(`orders-live-step">Bash<`);
});

const rail = (over: Record<string, unknown> = {}, lang: "en" | "zh" = "en") =>
  render(h(OrdersRail, { topic: topics[0]!, delegations: [], orders: [], picked: null, onPick: noop, act: noop, onChanged: noop, err: "", onHide: noop, ...over }), lang);

test("the rail: folding cards for the agents, the orders and the topic's facts and actions; Delete asks on a second click", () => {
  const html = rail({ delegations: [view(2, { state: "done", endedAt: "2026-12-01T10:30:00Z", notes: [{ seq: 1, at: "2026-12-01T10:30:00Z", kind: "result", text: "## Fixed the header" }] }), view(5, { state: "waiting" })], picked: 2,
    orders: [{ id: 4, label: "Order #4", topic: 1, text: "Fix the header", via: "schedule", createdAt: "2026-12-01T10:00:00Z", routedBy: "model", waiting: false }, { id: 5, label: "Order #5", topic: 1, text: "And the footer", via: "type", createdAt: "2026-12-01T10:05:00Z", routedBy: "model", waiting: true, queued: true }] });
  expect([...html.matchAll(/chat-dlg-id"[^>]*>#(\d+)</g)].map((m) => m[1])).toEqual(["5", "2"]);
  expect(html).toContain(`orders-card done on" aria-pressed="true"`);
  expect(html).toContain("Fixed the header");
  expect([...html.matchAll(/orders-rail-card-head" aria-expanded="true"[^>]*>.*?<span>([^<]+)</g)].map((m) => m[1])).toEqual(["Agents", "Orders", "Topic"]);
  expect(html).toContain(">scheduled<");
  expect(html).toContain(`orders-order-flag">queued<`);
  expect(html).toContain("Open in chat");
  expect(html).toContain("Rename");
  expect(html).toContain("Archive");
  expect(html).toContain("confirm-btn");
  expect(html).toMatch(/<dt>Lead<\/dt><dd>.*Director/);
  // No delegations, no Agents card.
  expect(rail()).not.toContain(">Agents<");
});

test("the picked delegation's card shows the run the centre follows", () => {
  const pickedRun: LiveRun = { live: true, message: null, error: "", steps: [{ id: "tool:1", kind: "tool", name: "Bash", text: "bun test", output: "", state: "running" }] };
  const html = rail({ delegations: [view(1), view(2)], picked: 1, pickedRun });
  expect(html.match(/orders-card-line/g)).toHaveLength(1);
  expect(html).toContain("Bash");
});

test("the rail's topic card shows Done only when the window says the topic can be marked done, in both languages", () => {
  expect(rail()).not.toContain(">Done<");
  const html = rail({ canFinish: true });
  expect(html).toMatch(/title="Close this topic without answering[^"]*">Done<\/button><button[^>]*>Archive</);
  expect(rail({ canFinish: true }, "zh")).toMatch(/>完成<\/button><button[^>]*>归档</);
});

test("the frame shows the rail only for an open topic and says which pane a phone shows", () => {
  const frame = (rail: ReactNode) => render(h(OrdersLayout, { pane: "main", railHidden: false, railOver: false, side: h("p", null, "side"), main: h("p", null, "main"), rail }));
  expect(frame(null)).toContain(`class="orders-body pane-main"`);
  expect(frame(null)).not.toContain("orders-rail");
  expect(frame(h("p", null, "rail"))).toContain(`class="orders-body pane-main has-rail"`);
});

const options: ModelChoice[] = [
  { value: "claude/advanced", runtime: "claude", tier: "advanced", model: "fable" },
  { value: "claude/basic", runtime: "claude", tier: "basic", model: "haiku" },
  { value: "codex/intermediate", runtime: "codex", tier: "intermediate", model: "sol", unavailable: "signed-out" },
];
const toOptions: ToOption[] = [
  { role: "director", title: "Director", i18n: { zh: { title: "总管" } }, agent: "space/director", machine: "", director: true, enabled: true },
  { role: "engineer", title: "Engineer", agent: "space/engineer", machine: "", director: false, enabled: true },
  { role: "builder", title: "Builder", agent: "david/space/builder", machine: "david", director: false, enabled: true },
];
const box = (over: Partial<ComposerProps> = {}, lang: "en" | "zh" = "en") =>
  render(h(Composer, {
    draftKey: `t${Math.random()}`, label: translate(lang, "orders.newOrder"), placeholder: translate(lang, "orders.placeholder"), onSent: noop,
    to: { value: "director", options: toOptions, onChange: noop },
    mode: { value: null, can: true, onChange: noop },
    model: { value: null, onChange: noop, options, defaultName: "claude", notes: ["Applies from the next turn"] },
    effort: { value: null, onChange: noop },
    permission: { value: "ask", name: "Director", onChange: noop },
    ...over,
  }), lang);

test("the composer: words on top, then attach and the To / Mode / Model / Effort / Permission pills, and Send", () => {
  const html = box();
  expect(html).toMatch(/<textarea[^>]*aria-label="New order"/);
  expect(html).toMatch(/orders-composer-tools"><button[^>]*chat-attach/);
  const pills = [...html.matchAll(/class="orders-pill" aria-haspopup="listbox" aria-expanded="false" aria-label="([^"]+)"/g)].map((m) => m[1]);
  expect(pills).toEqual(["To: Director", "Mode: Default mode", "Model: Default model", "Effort: Default effort", "Permission: Ask"]);
  expect(html).toContain(`aria-label="Send"`);
  expect(html).not.toContain(`role="listbox" aria-label`);
  // Inside a topic the lead is fixed; a runtime without effort drops the pill.
  const inTopic = box({ topic: 7, to: undefined, lead: { agent: "space/director", role: "director", title: "Director", i18n: { zh: { title: "总管" } }, permission: "ask" }, effort: null }, "zh");
  expect(inTopic).toContain("orders-pill fixed");
  expect(inTopic).not.toContain("强度");
  expect(inTopic).not.toContain(`aria-label="To:`);
});

test("each pill opens its menu upward as a listbox with numbered options; Permission says it is the member's setting", () => {
  const to = box({ initialPill: "to" });
  expect(to).toContain(`role="listbox" aria-label="To"`);
  expect(to).toMatch(/role="option" aria-selected="true"[^>]*>.*Director/);
  // A member on another machine is listed greyed.
  expect(to).toMatch(/role="option" aria-selected="false" disabled=""[^>]*>.*Builder/);
  const mode = box({ initialPill: "mode" });
  // The menu names its choices as the pill does.
  expect([...mode.matchAll(/orders-menu-label">([^<]+)</g)].map((m) => m[1])).toEqual(["Default mode", "Plan mode"]);
  const model = box({ initialPill: "model" });
  expect([...model.matchAll(/orders-menu-head">([^<]+)</g)].map((m) => m[1])).toEqual(["claude", "codex"]);
  expect(model).toMatch(/disabled="" class="orders-menu-opt"><span class="orders-menu-label">sol<\/span><small>Intermediate · not signed in<\/small>/);
  expect(model).toContain(`orders-menu-foot">Applies from the next turn<`);
  expect(model).toContain(`<kbd aria-hidden="true">1</kbd>`);
  const effort = box({ initialPill: "effort" });
  for (const e of ["Low", "Medium", "High", "Max"]) expect(effort).toContain(e);
  const perm = box({ initialPill: "perm" }, "zh");
  for (const k of ["先问", "可改文件", "完全"]) expect(perm).toContain(`orders-menu-label">${k}<`);
  expect(perm).toMatch(/orders-menu-foot">这是 Director 在团队里的设置/);
});

test("the model control on its own: a chosen model no longer offered stays shown, marked", () => {
  const html = render(h(ModelMenu, { value: "gone/basic", onChange: noop, options, defaultName: "claude", notes: [], initialOpen: true }));
  expect(html).toMatch(/<span class="orders-menu-label">gone\/basic<\/span><small>not available<\/small>/);
});

test("`/` lists the commands for where the box is and `@` lists the members", () => {
  const slash = box({ initialText: "/" });
  expect(slash).toContain(`class="orders-slash" role="listbox"`);
  const cmds = [...slash.matchAll(/<code>\/([a-z]+)<\/code>/g)].map((m) => m[1]);
  expect(cmds).toEqual(["new", "plan", "model", "effort", "to", "queue", "schedule", "board", "settings", "help"]);
  const at = box({ initialText: "@eng" }, "zh");
  expect(at).toContain(`class="orders-slash" role="listbox"`);
  expect(at).toContain("Engineer");
  expect(at).not.toContain("Builder");
});

test("while the lead's turn runs: Queue beside Send, a hint for the keys, and Stop for an empty box; queued orders wait as chips", () => {
  const queued = [{ id: 9, label: "Order #9", topic: 7, text: "Also the footer", via: "type", createdAt: "2026-12-01T10:00:00Z", routedBy: "model", waiting: true, queued: true }];
  const lead = { agent: "space/director", role: "director", title: "Director", permission: "ask" as const };
  const running = box({ topic: 7, to: undefined, lead, running: { canSteer: true, onStop: noop, stopping: false }, queued, initialText: "and the header" });
  expect(running).toContain("orders-queue-btn");
  expect(running).toContain("orders-hint");
  expect(running).toMatch(/(?:⌥|Alt)\+Enter/); // the key is named as the system names it
  expect(running).toContain("orders-queued");
  expect(running).toContain("Also the footer");
  expect(running).toContain("orders-queued-now");
  const empty = box({ topic: 7, to: undefined, lead, running: { canSteer: true, onStop: noop, stopping: false } });
  expect(empty).toContain("orders-stop");
  // A runtime that cannot take a message queues on Enter: the hint says so.
  const noSteer = box({ topic: 7, to: undefined, lead, running: { canSteer: false, onStop: noop, stopping: false }, initialText: "x" });
  expect(noSteer).not.toEqual(running);
  expect(noSteer).toContain("orders-hint");
});

test("only the first topic there ever was, while it is alone and the Director's, says that Orders can stay in the sidebar", () => {
  const at = "2026-12-01T10:00:00Z";
  const first = topic(1, "Budget", "working", at, []), later = topic(7, "Trip", "working", at, []);
  expect(isFirstOrder([first], 0)).toBe(true);
  expect([isFirstOrder([], 0), isFirstOrder([later], 0), isFirstOrder([first, later], 0), isFirstOrder([first], 1)]).toEqual([false, false, false, false]);
  expect(isFirstOrder([{ ...first, lead: { agent: "space/engineer", role: "engineer", title: "Engineer", permission: "edit" } }], 0)).toBe(false);
  expect(isFirstOrder([{ ...first, state: "failed" }], 0)).toBe(false);
  const html = render(h(KeepNote, { name: "Chief", onKeep: noop, onClose: noop }));
  expect(html).toContain(translate("en", "orders.keep", { name: "Chief" }));
  expect(html).toContain(translate("en", "orders.keepAdd"));
});

test("the topic centre is never blank: without a transcript the orders show as bubbles and the summary as the lead's reply", () => {
  const tp = topic(7, "Budget", "needs-you", "2026-12-01T10:00:00Z", [], { summary: "Which **file**?", asking: ["Which file?"] });
  const html = render(h(TopicCentre, { open: true, topic: tp, messages: [], imported: null, orders: [{ id: 1, label: "Order #1", topic: 7, text: "Sum up the budget", via: "voice", createdAt: "2026-12-01T09:00:00Z", routedBy: "model", waiting: false }], known: [], run: { steps: [], live: false, message: null, error: "" }, stopping: false, onStop: noop, err: "", focusAt: null, head: headA, composer: h("p", null, "BOX") }));
  expect(html).toContain("Sum up the budget");
  expect(html).toContain("<strong>file</strong>");
  expect(html).toContain("orders-asking");
  expect(html).toContain("not available on this machine");
  expect(html).toContain("BOX");
  expect(html).toMatch(/orders-glyph needs/);
  expect(html).toContain("Needs you");
});

test("an order a stopped turn never read says so, with a way to send it again", () => {
  const tp = topic(7, "Port", "done", "2026-12-01T10:00:00Z", [], { notRead: 1 });
  const orders = [{ id: 2, label: "Order #2", topic: 7, text: "Use port 9000", via: "type", createdAt: "2026-12-01T09:00:00Z", routedBy: "person", waiting: false, runId: "r1", notRead: true }];
  const centre = render(h(TopicCentre, { open: true, topic: tp, messages: [{ role: "user", text: "Build the app" }], imported: null, orders, known: [], run: { steps: [], live: false, message: null, error: "" }, stopping: false, onStop: noop, err: "", focusAt: null, head: headA, composer: null }));
  expect(centre).toMatch(/waiting">Use port 9000<small>not read before the work ended<button[^>]*>Send again/);
  expect(centre).not.toContain("added while it worked");
});

test("New order is a hero: the question, the box, the team as quick To chips and example orders", () => {
  const html = render(h(NewCentre, { head: headA, composer: h("p", null, "BOX"), quick: [{ role: "director", name: "总管", on: true }, { role: "engineer", name: "Engineer", on: false }], onQuick: noop, onExample: noop, onSchedule: noop }), "zh");
  expect(html).toContain("orders-hero-title");
  expect(html).toContain("BOX");
  expect(html).toMatch(/orders-hero-to on" aria-pressed="true"[^>]*>.*总管/);
  expect(html.match(/orders-hero-ex"/g)).toHaveLength(4);
  expect(html).toContain(`orders-hero-team-label" aria-hidden="true">交给<`);
});

const members: Member[] = [
  { role: "director", title: "Director", i18n: { zh: { title: "总管" } }, agent: "space/director", summary: "", model: null, permission: "ask", enabled: true, builtin: true, updatedAt: "" },
  { role: "engineer", title: "Engineer", agent: "space/engineer", summary: "", model: null, permission: "full", enabled: true, builtin: true, updatedAt: "" },
];

test("the board: the team strip, the counts and the three columns of cards; Stop on a running card", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const html = render(h(OrdersBoard, { topics, members, head: headA, onOpenTopic: noop, onOpenDelegation: noop, onNewTo: noop, onChanged: noop, now }));
  expect(html).toContain("orders-team-strip");
  expect([...html.matchAll(/orders-member-chip ([a-z]+)"/g)].map((m) => m[1])).toEqual(["idle", "working"]);
  expect([...html.matchAll(/orders-column ([a-z]+)" aria-label="([^"]+)"/g)].map((m) => m[2])).toEqual(["Needs you", "Working", "Done (24 h)"]);
  expect(html).toContain("1 waiting for you · 1 working · 2 done today");
  expect(html).toContain("rm -rf build");
  expect(html).toContain("orders-work-stop");
  const empty = render(h(OrdersBoard, { topics: [], members, head: headA, onOpenTopic: noop, onOpenDelegation: noop, onNewTo: noop, onChanged: noop, now }), "zh");
  expect(empty).toContain("orders-board-empty");
  expect(empty).toContain("调度台");
});

const schedule: ScheduleView = { id: 1, title: "Morning digest", text: "Sum up yesterday", to: null, model: null, schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "Asia/Seoul" }, into: "new", topicId: null, enabled: true, createdAt: "2026-12-01T00:00:00Z", lastAt: null, nextAt: "2026-12-08T00:00:00Z", lastOrderId: null };

test("scheduled: a row says why its order was not given or failed", () => {
  const failed = { lastError: "Engineer (engineer) is disabled on the team", errorAt: "2026-12-07T00:00:00Z" };
  const html = render(h(OrdersSchedules, { members, options, head: headA, onOpenOrder: noop, initial: { schedules: [{ ...schedule, ...failed }, { ...schedule, ...failed, id: 2, enabled: false, nextAt: null, schedule: { kind: "at", at: "2026-12-07T00:00:00Z" } }] }, zone: "UTC" }));
  expect(html.match(/orders-warn-line/g)).toHaveLength(2);
  expect(html).toMatch(/Failed [^:]*: Engineer \(engineer\) is disabled on the team</);
  expect(html).toContain("switch it on to give it at once");
});

test("scheduled: the line in the person's words, the list with switch, cadence and actions, and the form", () => {
  const html = render(h(OrdersSchedules, { members, options, head: headA, onOpenOrder: noop, initial: { schedules: [schedule, { ...schedule, id: 2, title: "Sweep", enabled: false, to: "engineer", schedule: { kind: "every", everyMs: 7_200_000 } }] }, zone: "Asia/Seoul" }));
  expect(html).toContain("orders-sched-say");
  expect(html).toContain("Morning digest");
  expect(html).toContain("Every weekday at 09:00 (Asia/Seoul)");
  expect(html).toContain("Every 2 hours");
  expect(html).toMatch(/role="switch"[^>]*checked=""/);
  expect(html).toContain("orders-sched-row off");
  expect(html).toContain("Run now");
  expect(html).toContain("confirm-btn");
  expect(html).toContain("machine");
  const form = render(h(OrdersSchedules, { members, options, head: headA, onOpenOrder: noop, initial: { schedules: [], draft: { id: null, title: "", text: "Sum up", to: "director", model: "", preset: { kind: "weekdays", time: "09:00" }, into: "new" } }, zone: "Asia/Seoul" }), "zh");
  expect(form).toContain("orders-sched-card form");
  for (const k of ["每天", "工作日", "每周", "小时", "一次"]) expect(form).toContain(k);
  const proposal = render(h(OrdersSchedules, { members, options, head: headA, onOpenOrder: noop, initial: { schedules: [], proposal: { title: "Morning digest", text: "Sum up", schedule: schedule.schedule, nextAt: "2026-12-08T00:00:00Z" } }, zone: "Asia/Seoul" }));
  expect(proposal).toContain("orders-sched-card proposal");
  for (const k of ["Create", "Edit", "Cancel"]) expect(proposal).toContain(`>${k}<`);
});

test("the keys sheet lists the shortcuts in both languages", () => {
  for (const lang of ["en", "zh"] as const) {
    const html = render(h(ShortcutSheet, { onClose: noop }), lang);
    expect(html).toContain(`role="dialog"`);
    expect(html.match(/<kbd>/g)!.length).toBeGreaterThan(8);
  }
});

// ---------------------------------------------------------------- groups (docs/orders.md#groups)

const gm = (role: string, title: string, over: Partial<GroupMemberView> = {}): GroupMemberView => ({ role, agent: `space/${role}`, title, permission: "ask", status: "idle", sessionId: null, lead: false, ...over });
const group = (over: Partial<GroupView> = {}): GroupView => ({
  id: 7, kind: "group", title: "Launch page", state: "working", summary: "Designer: Drawn.", createdAt: "2026-12-01T09:00:00Z", lastActiveAt: "2026-12-01T12:30:00Z", archived: false, lead: "director", messages: 4,
  members: [gm("director", "Director", { i18n: { zh: { title: "总管" } }, lead: true }), gm("engineer", "Engineer", { i18n: { zh: { title: "工程师" } }, status: "working", runId: "run-9", sessionId: "e1" }), gm("designer", "Designer", { status: "queued", permission: "full" })],
  ...over,
});
const said: GroupMessageView[] = [
  { id: 1, speaker: "person", text: "@designer draw it, @engineer build it", status: "said", createdAt: "2026-12-01T12:00:00Z" },
  { id: 2, speaker: "director", text: "We need a **hero**.", status: "done", trigger: "person", cause: 1, createdAt: "2026-12-01T12:00:00Z", endedAt: "2026-12-01T12:01:00Z" },
  { id: 3, speaker: "engineer", text: "", status: "running", trigger: "agent", cause: 2, runId: "run-9", createdAt: "2026-12-01T12:01:00Z" },
  { id: 4, speaker: "designer", text: "", status: "pending", trigger: "person", cause: 1, createdAt: "2026-12-01T12:00:00Z" },
];

test("the left column lists the groups in their own section with New group, their members and what goes on", () => {
  const html = list(null, "en", { groups: [group(), group({ id: 8, title: "Old room", state: "done", summary: "Engineer: Built.", members: [gm("director", "Director"), gm("engineer", "Engineer")] })] });
  expect(html).toMatch(/orders-group groups" aria-label="Groups"/);
  expect(html).toContain("New group");
  const rows = [...html.matchAll(/orders-nav-name">([^<]+)</g)].map((m) => m[1]);
  expect(rows.slice(0, 2)).toEqual(["Launch page", "Old room"]);
  expect(html).toContain("Engineer is on it");
  expect(html).toContain("Engineer: Built.");
  expect(html).toContain("orders-ava-stack");
  expect(list({ kind: "group", group: 7 }, "en", { groups: [group()] })).toMatch(/orders-grouprow working on" aria-current="page" title="Launch page"/);
  expect(list({ kind: "newGroup" }, "en", { groups: [] })).toMatch(/orders-new-group on" aria-current="page"/);
  const zh = list(null, "zh", { groups: [group()] });
  expect(zh).toContain("群聊");
  expect(zh).toContain("新群聊");
  expect(zh).toContain("工程师 正在处理");
});

test("a group's conversation: the person on the right, each member under its name, the running turn with Stop, who is next, a held hand-over", () => {
  const run: LiveRun = { steps: [{ kind: "text", id: "t1", text: "Building the page", state: "running" } as never], live: true, message: null, error: "", startedAt: Date.parse("2026-12-01T12:01:00Z") };
  const html = render(h(GroupCentre, { group: group(), messages: said, run, stopping: false, onStop: noop, err: "", focusAt: null, head: headA, composer: null }), "en");
  expect(html).toContain(`orders-msg person">@designer draw it, @engineer build it<`);
  expect([...html.matchAll(/orders-speaker"><span class="orders-ava sm"[^>]*>.<\/span><b>([^<]+)</g)].map((m) => m[1])).toEqual(["Director", "Engineer"]);
  expect(html).toContain("<strong>hero</strong>");
  expect(html).toContain("from Director");
  expect(html).toContain("Building the page");
  expect(html).toContain("Engineer is working");
  expect(html).toContain("orders-stop-pill");
  expect(html).toContain("Designer is up next");
  const held = render(h(GroupCentre, { group: group({ state: "needs-you" }), messages: [...said.slice(0, 2), { id: 5, speaker: "space", text: "engineer", status: "held", cause: 2, createdAt: "", endedAt: "" }], run: idle, stopping: false, onStop: noop, err: "", focusAt: null, head: headA, composer: null }), "zh");
  expect(held).toContain("已暂停：总管 在连续 4 轮之后交给 工程师。你发一句话就继续。");
  const failed = render(h(GroupCentre, { group: group({ state: "failed" }), messages: [{ id: 6, speaker: "engineer", text: "", status: "error", error: "no runtime", createdAt: "", endedAt: "2026-12-01T12:05:00Z" }], run: idle, stopping: false, onStop: noop, err: "", focusAt: null, head: headA, composer: null }));
  expect(failed).toContain("Engineer could not answer: no runtime");
  expect(render(h(GroupCentre, { group: group({ state: "done" }), messages: [], run: idle, stopping: false, onStop: noop, err: "", focusAt: null, head: headA, composer: null }))).toContain("No messages yet");
});

test("the group's box names members with @ at the caret, everyone last; it says who answers a message that names no one", () => {
  const html = render(h(GroupComposer, { group: group(), onSent: noop, initialText: "thanks @e", initialCaret: 9 }));
  expect(html).toContain(`role="listbox" aria-label="Members"`);
  const options = [...html.matchAll(/role="option"[^>]*>.*?<span>([^<]+)<\/span><small>([^<]+)</g)].map((m) => `${m[1]} ${m[2]}`);
  expect(options).toEqual(["Engineer @engineer", "Director @director", "Designer @designer", "Everyone every member, in turn"]);
  expect(html).toContain("With no @, Director answers.");
  const zh = render(h(GroupComposer, { group: group(), onSent: noop, initialText: "@", initialCaret: 1 }), "zh");
  expect([...zh.matchAll(/role="option"[^>]*>.*?<span>([^<]+)<\/span>/g)].map((m) => m[1])).toEqual(["总管", "工程师", "Designer", "所有人"]);
  expect(zh).toContain("不 @ 时由 总管 回答");
  // No list where the caret is not in a mention; the archived group has no box.
  expect(render(h(GroupComposer, { group: group(), onSent: noop, initialText: "hello", initialCaret: 5 }))).not.toContain("listbox");
  expect(render(h(GroupComposer, { group: group({ archived: true }), onSent: noop }))).not.toContain("<textarea");
  // While a turn runs and the box is empty, Send is Stop.
  expect(render(h(GroupComposer, { group: group(), onSent: noop, running: { onStop: noop, stopping: false } }))).toContain("orders-stop");
});

test("the group's rail: each member's status, the lead, Make lead, its chat, Remove; add from the team; rename and archive", () => {
  const team = [
    { role: "director", title: "Director", i18n: { zh: { title: "总管" } }, agent: "space/director", summary: "", model: null, permission: "ask" as const, enabled: true, builtin: true, updatedAt: "" },
    { role: "researcher", title: "Researcher", agent: "notes/researcher", summary: "", model: null, permission: "ask" as const, enabled: true, builtin: false, updatedAt: "" },
    { role: "remote", title: "Remote", agent: "david/space/engineer", summary: "", model: null, permission: "ask" as const, enabled: true, builtin: false, updatedAt: "" },
  ];
  const html = render(h(GroupRail, { group: group(), team, act: noop, err: "", onHide: noop }));
  expect([...html.matchAll(/orders-gmember (\w+)"/g)].map((m) => m[1])).toEqual(["idle", "working", "queued"]);
  expect(html).toContain(`task-badge">Lead<`);
  expect(html.match(/Make lead/g)).toHaveLength(2);
  expect(html).toContain("/?page=chat&amp;agent=space%2Fengineer&amp;session=e1");
  expect(html).toContain("Up next");
  expect(html).toContain("full-mark");
  // Only local, enabled members not in the group are offered.
  expect(html).toContain("Researcher · @researcher");
  expect(html).not.toContain("@remote");
  expect(html).toContain(">Rename<");
  expect(html).toContain(">Archive<");
  // Two members: none can be removed.
  const two = render(h(GroupRail, { group: group({ members: [gm("director", "Director", { lead: true }), gm("engineer", "Engineer")] }), team, act: noop, err: "", onHide: noop }));
  expect(two).toContain(`title="A group keeps two members at least."`);
});

test("New group: a name, members picked from the team, the lead", () => {
  const team = [
    { role: "director", title: "Director", i18n: { zh: { title: "总管" } }, agent: "space/director", summary: "", model: null, permission: "ask" as const, enabled: true, builtin: true, updatedAt: "" },
    { role: "engineer", title: "Engineer", i18n: { zh: { title: "工程师" } }, agent: "space/engineer", summary: "", model: null, permission: "edit" as const, enabled: true, builtin: true, updatedAt: "" },
    { role: "off", title: "Off", agent: "x/off", summary: "", model: null, permission: "ask" as const, enabled: false, builtin: false, updatedAt: "" },
  ];
  const html = render(h(NewGroupCentre, { head: headA, team, onCreated: noop, initialPicked: ["engineer", "director"] }), "zh");
  expect(html).toContain("新群聊");
  expect([...html.matchAll(/orders-hero-to( on)?" aria-pressed="(true|false)"/g)].map((m) => m[2])).toEqual(["true", "true"]);
  expect(html).not.toContain(">Off<");
  // The Director leads when it is picked.
  expect(html).toMatch(/<option value="director" selected="">总管<\/option>/);
  expect(html).toContain("建群");
});

test("the rail says where an order came from, whatever the origin", () => {
  const order = (via: string) => ({ id: 1, label: "Order #1", text: "go on", via, topic: 1, createdAt: "2026-12-01T10:00:00Z", runId: null, routedBy: null, url: "/#order=1" });
  const said = (via: string, lang: "en" | "zh" = "en") => rail({ orders: [order(via)] }, lang);
  for (const via of ORDER_VIA) expect(said(via)).not.toBe(said("an origin nobody named"));
  expect(said("goal")).toContain(">from the goal<");
  expect(said("goal", "zh")).toContain(">来自目标<");
});
