import { expect, test } from "bun:test";
import { createElement as h, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { roundMessage } from "../../space/orders/goals.ts";
import { turnMessage } from "../../space/orders/prompt.ts";
import { LangContext } from "../i18n.ts";
import { Composer } from "./OrdersComposer.tsx";
import { TopicCentre } from "./OrdersConversation.tsx";
import { GoalCheckNote, GoalStrip } from "./OrdersGoal.tsx";
import { type GoalView, draftOk, parseGoalCheck } from "./orders-goal.ts";
import type { TopicView } from "../orders-rules.ts";

/** A topic's goal on the Orders page (docs/orders.md#goals): the strip, the form, a round in the conversation, the box's Goal pill. */

const render = (node: ReactNode, lang: "en" | "zh" = "en") => renderToStaticMarkup(h(LangContext.Provider, { value: lang }, node));
const noop = () => {};
const goal = (over: Partial<GoalView> = {}): GoalView => ({
  text: "Make the notes tests pass",
  doneWhen: "bun test passes in app-src/notes",
  maxRounds: 3,
  rounds: 2,
  status: "active",
  setAt: "2026-12-09T09:00:00Z",
  checks: [
    { round: 0, at: "2026-12-09T09:05:00Z", verdict: "not-met", reason: "The tests were not run." },
    { round: 1, at: "2026-12-09T09:10:00Z", verdict: "not-met", reason: "Two tests still fail." },
  ],
  ...over,
});

test("a round's message is read back, also behind the Director's order label; nothing else is", () => {
  const words = roundMessage({ text: "g", doneWhen: "d" }, 2, 3, "Two tests still fail.");
  expect(parseGoalCheck(words)).toEqual({ round: 2, max: 3, reason: "Two tests still fail." });
  const director = turnMessage([{ id: 12, text: words, via: "goal", createdAt: Date.parse("2026-12-09T09:10:00Z"), imagePath: null }]);
  expect(director).toStartWith("〔Order #12 · the goal check, not the person · ");
  expect(parseGoalCheck(director)).toEqual({ round: 2, max: 3, reason: "Two tests still fail." });
  expect(parseGoalCheck("Goal check · round 2 of 3")).toBeUndefined();
  expect(draftOk({ text: "a", doneWhen: "b", maxRounds: 3 })).toBe(true);
  expect(draftOk({ text: " ", doneWhen: "b", maxRounds: 3 })).toBe(false);
  expect(draftOk({ text: "a", doneWhen: "b", maxRounds: 11 })).toBe(false);
});

test("the strip: the goal, its round, the last verdict and the earlier ones folded, in both languages", () => {
  const en = render(h(GoalStrip, { topicId: 7, goal: goal(), archived: false, onChanged: noop }));
  expect(en).toContain("Make the notes tests pass");
  expect(en).toContain("bun test passes in app-src/notes");
  expect(en).toMatch(/orders-goal-standing live" role="status">Round 2 of 3</);
  expect(en).toMatch(/aria-label="Last check"><li class="orders-goal-check not-met"><span class="orders-goal-verdict">Not met<\/span><span class="orders-goal-when"[^>]*>After round 1 · /);
  expect(en).toContain("<summary>Checks (2)</summary>");
  expect(en).toContain(">Edit<");
  const zh = render(h(GoalStrip, { topicId: 7, goal: goal({ status: "stalled", rounds: 3 }), archived: false, onChanged: noop }), "zh");
  expect(zh).toContain("orders-goal st-stalled");
  expect(zh).toContain("3 轮后仍未达成");
  expect(render(h(GoalStrip, { topicId: 7, goal: goal({ status: "met", checks: [] }), archived: true, onChanged: noop }))).not.toContain(">Edit<");
  expect(render(h(GoalStrip, { topicId: 7, goal: goal({ status: "unchecked" }), archived: false, onChanged: noop }))).toContain("The check could not run");
  expect(render(h(GoalStrip, { topicId: 7, goal: goal({ rounds: 0, checks: [] }), archived: false, onChanged: noop }))).toContain("Checked when the turn ends");
  // No goal: nothing, until the form is opened.
  expect(render(h(GoalStrip, { topicId: 7, archived: false, onChanged: noop }))).toBe("");
  const form = render(h(GoalStrip, { topicId: 7, archived: false, onChanged: noop, initialEditing: true }), "zh");
  expect(form).toContain("完成标准");
  expect(form).toMatch(/<select class="field sm">(<option value="\d+"[^>]*>\d+<\/option>){10}<\/select>/);
  expect(form).toContain("保存目标");
});

test("in the conversation a round is the goal check, not the person's words; a waiting round too", () => {
  const msg = roundMessage({ text: "g", doneWhen: "d" }, 1, 3, "The tests were not run.");
  expect(render(h(GoalCheckNote, { round: 1, max: 3, reason: "The tests were not run." }), "zh")).toContain("目标检查 · 第 1/3 轮");
  const tp: TopicView = { id: 7, title: "Notes tests", sessionId: "s7", runId: null, state: "done", summary: "", createdAt: "2026-12-09T09:00:00Z", lastActiveAt: "2026-12-09T09:10:00Z", archived: false, goal: goal() };
  const html = render(h(TopicCentre, { open: true,
    topic: tp,
    messages: [{ role: "user", text: "make the tests pass" }, { role: "ai", text: "Changed the parser." }, { role: "user", text: msg }, { role: "ai", text: "Ran them: 2 fail." }],
    imported: null,
    orders: [{ id: 3, label: "Order #3", topic: 7, text: roundMessage({ text: "g", doneWhen: "d" }, 2, 3, "Two tests still fail."), via: "goal", createdAt: "2026-12-09T09:11:00Z", routedBy: "goal", waiting: true }],
    known: [],
    run: { steps: [], live: false, message: null, error: "" },
    stopping: false,
    onStop: noop,
    err: "",
    focusAt: null,
    head: { onBack: noop },
    composer: h("p", null, "BOX"),
  }));
  expect(html).toContain('class="orders-goal st-active"');
  expect(html).toContain("Goal check · round 1 of 3");
  expect(html).toContain("Goal check · round 2 of 3");
  expect(html).not.toContain("〔Goal check");
  expect(html.match(/orders-msg person/g)).toHaveLength(1);
});

test("the box's Goal pill: New order opens the goal's fields in the box; in a topic it opens the strip's form", () => {
  const base = { draftKey: `g${Math.random()}`, label: "New order", placeholder: "Say it", onSent: noop };
  const off = render(h(Composer, { ...base, goal: true }));
  expect(off).toMatch(/class="orders-pill orders-pill-goal" aria-pressed="false" title="Set a goal"/);
  const on = render(h(Composer, { ...base, goal: true, initialGoal: { text: "Ship it", doneWhen: "the page is live", maxRounds: 2 } }), "zh");
  expect(on).toContain("orders-pill orders-pill-goal lit");
  expect(on).toContain('class="orders-goal-form compact"');
  expect(on).toContain('value="Ship it"');
  const inTopic = render(h(Composer, { ...base, topic: 7, goal: { on: true, onOpen: noop } }));
  expect(inTopic).toContain('title="Edit"');
  expect(inTopic).not.toContain("orders-goal-form");
  expect(render(h(Composer, base))).not.toContain("orders-pill-goal");
});
