import { describe, expect, test } from "bun:test";
import type { DelegationView } from "../space/agents/delegation-view.ts";
import type { ChatStep } from "../space/agents/steps.ts";
import { canFinish, groupLine, insertMention, mentionOptions, mentionQuery, searchGroups, type GroupMemberView, type GroupView, plainWords, isInterruptMark, steeredOrders, parseBrief, missingSays, atMatches, delegateLabel, memberName, atQuery, boardCards, boardCounts, defaultTopic, elapsed, emptySeen, endedSplit, featuresOf, firstWords, isUnread, leadRuntime, liveKeys, markSeen, memberOff, memberState, neighbourTopic, nextNeedsYou, orderDelegations, parseSeen, pickableAt, resolveSelection, resultLine, runningDelegations, searchTopics, SEEN_MAX, sendWhen, slashMatches, slashQuery, slashWithText, stepLine, topicGroups, topicLine, type TopicView } from "./orders-rules.ts";

let next = 0;
const dlg = (over: Partial<DelegationView> = {}): DelegationView => ({
  id: ++next, label: `Delegation #${next}`, from: { agent: "space/director", session: "s1" },
  to: { agent: "space/engineer", role: "engineer", title: "Engineer", machine: "", session: null, runId: `run-${next}` },
  state: "running", permission: "edit", orderId: null, continued: null, createdAt: "2026-12-01T10:00:00Z", endedAt: null,
  notes: [], delivered: null, asking: [], unreachableSince: null, ...over,
});
const topic = (id: number, state: TopicView["state"], lastActiveAt: string, delegations?: DelegationView[]): TopicView => ({
  id, title: `Topic ${id}`, sessionId: null, runId: null, state, summary: "", createdAt: "2026-12-01T09:00:00Z", lastActiveAt, archived: false, delegations,
});
const step = (kind: ChatStep["kind"], name: string, text: string): ChatStep => ({ id: `${kind}:${++next}`, kind, name, text, output: "", state: "completed" });

test("topics are grouped needs you, working, ended, most recently active first, without empty groups", () => {
  const groups = topicGroups([
    topic(1, "done", "2026-12-01T10:00:00Z"),
    topic(2, "working", "2026-12-01T09:00:00Z"),
    topic(3, "failed", "2026-12-01T12:00:00Z"),
    topic(4, "working", "2026-12-01T11:00:00Z"),
  ]);
  expect(groups.map((g) => [g.group, g.topics.map((tp) => tp.id)])).toEqual([["working", [4, 2]], ["ended", [3, 1]]]);
  expect(topicGroups([topic(5, "needs-you", "2026-12-01T08:00:00Z")])[0]!.group).toBe("needs");
  expect(topicGroups([])).toEqual([]);
});

test("Done is offered on a topic that waits for the person or failed, while nothing of it runs or asks", () => {
  expect(canFinish(topic(1, "needs-you", "2026-12-01T10:00:00Z"), false)).toBe(true);
  expect(canFinish(topic(1, "failed", "2026-12-01T10:00:00Z"), false)).toBe(true);
  expect(canFinish(topic(1, "done", "2026-12-01T10:00:00Z"), false)).toBe(false);
  expect(canFinish(topic(1, "working", "2026-12-01T10:00:00Z"), false)).toBe(false);
  // The lead's turn still runs (an approval open), or the topic waits on an approval or a delegate.
  expect(canFinish(topic(1, "needs-you", "2026-12-01T10:00:00Z"), true)).toBe(false);
  expect(canFinish({ ...topic(1, "needs-you", "2026-12-01T10:00:00Z"), asking: ["Run rm"] }, false)).toBe(false);
  expect(canFinish(topic(1, "needs-you", "2026-12-01T10:00:00Z", [dlg({ state: "waiting" })]), false)).toBe(false);
  expect(canFinish(topic(1, "needs-you", "2026-12-01T10:00:00Z", [dlg({ state: "done" })]), false)).toBe(true);
});

test("a wide window opens the first topic that needs the person, else the first working one, else the most recent", () => {
  expect(defaultTopic([])).toBeNull();
  expect(defaultTopic([topic(1, "done", "2026-12-01T10:00:00Z"), topic(2, "done", "2026-12-01T11:00:00Z")])).toBe(2);
  expect(defaultTopic([topic(1, "done", "2026-12-01T12:00:00Z"), topic(2, "working", "2026-12-01T09:00:00Z")])).toBe(2);
  expect(defaultTopic([topic(1, "working", "2026-12-01T12:00:00Z"), topic(2, "needs-you", "2026-12-01T09:00:00Z")])).toBe(2);
});

test("a topic's delegations: waiting first, then running newest first, then ended by when they ended", () => {
  const oldRun = dlg({ createdAt: "2026-12-01T09:00:00Z" });
  const newRun = dlg({ createdAt: "2026-12-01T11:00:00Z" });
  const wait = dlg({ state: "waiting", createdAt: "2026-12-01T08:00:00Z" });
  const doneEarly = dlg({ state: "done", createdAt: "2026-12-01T12:00:00Z", endedAt: "2026-12-01T12:10:00Z" });
  const failedLate = dlg({ state: "error", createdAt: "2026-12-01T07:00:00Z", endedAt: "2026-12-01T13:00:00Z" });
  expect(orderDelegations([oldRun, doneEarly, failedLate, newRun, wait]).map((d) => d.id)).toEqual([wait.id, newRun.id, oldRun.id, failedLate.id, doneEarly.id]);
  // Only those not ended nest under the topic's row.
  expect(runningDelegations(topic(1, "working", "2026-12-01T10:00:00Z", [doneEarly, oldRun, wait])).map((d) => d.id)).toEqual([wait.id, oldRun.id]);
  expect(runningDelegations(topic(1, "done", "2026-12-01T10:00:00Z"))).toEqual([]);
});

test("a selection whose topic left the list closes; a delegation no longer listed falls back to its topic", () => {
  const d = dlg();
  const topics = [topic(1, "working", "2026-12-01T10:00:00Z", [d])];
  expect(resolveSelection(null, topics)).toBeNull();
  expect(resolveSelection({ kind: "new" }, [])).toEqual({ kind: "new" });
  expect(resolveSelection({ kind: "topic", topic: 1 }, topics)).toEqual({ kind: "topic", topic: 1 });
  expect(resolveSelection({ kind: "topic", topic: 2 }, topics)).toBeNull();
  expect(resolveSelection({ kind: "delegation", topic: 1, delegation: d.id }, topics)).toEqual({ kind: "delegation", topic: 1, delegation: d.id });
  expect(resolveSelection({ kind: "delegation", topic: 1, delegation: 9999 }, topics)).toEqual({ kind: "topic", topic: 1 });
  expect(resolveSelection({ kind: "delegation", topic: 2, delegation: d.id }, topics)).toBeNull();
});

test("a running delegate's latest step as one line", () => {
  expect(stepLine([])).toBe("");
  expect(stepLine([step("text", "", "Reading the header."), step("tool", "Bash", "ls -la")])).toBe("Bash");
  expect(stepLine([step("tool", "Bash", "ls"), step("text", "", "\n## Found it\nThe header is in app.tsx")])).toBe("Found it");
  expect(stepLine([step("text", "", "Asking."), step("approval", "Edit", "app.tsx")])).toBe("Edit");
  // A step with nothing to say falls back to the one before it.
  expect(stepLine([step("text", "", "Checking the logs"), step("text", "", "  \n "), step("delegation", "", "")])).toBe("Checking the logs");
  expect(stepLine([step("steer", "", "also the footer")])).toBe("also the footer");
});

test("an ended delegation's result as one line", () => {
  expect(resultLine(dlg({ state: "done" }))).toBe("");
  const d = dlg({ state: "done", notes: [
    { seq: 1, at: "2026-12-01T10:00:00Z", kind: "brief", text: "Goal: fix it" },
    { seq: 2, at: "2026-12-01T10:05:00Z", kind: "result", text: "first try" },
    { seq: 3, at: "2026-12-01T10:09:00Z", kind: "result", text: "\n- Fixed **both** headers.\n- Deployed." },
  ] });
  expect(resultLine(d)).toBe("Fixed both headers.");
  expect(firstWords("> quoted\nnext")).toBe("quoted");
});

const at = (iso: string) => Date.parse(iso);

test("unread: a topic is unread when it changed after it was last seen, or after the record began", () => {
  const seen = emptySeen(at("2026-12-01T10:00:00Z"));
  const a = { id: 1, lastActiveAt: "2026-12-01T09:00:00Z" };
  const b = { id: 2, lastActiveAt: "2026-12-01T11:00:00Z" };
  // The first visit does not mark everything: only what moved since the record began.
  expect(isUnread(seen, a)).toBe(false);
  expect(isUnread(seen, b)).toBe(true);
  const after = markSeen(seen, b);
  expect(isUnread(after, b)).toBe(false);
  expect(isUnread(after, { id: 2, lastActiveAt: "2026-12-01T12:00:00Z" })).toBe(true);
  // Marking it again as it is changes nothing.
  expect(markSeen(after, b)).toBe(after);
  // A broken record starts a new one; the record keeps at most SEEN_MAX topics, dropping the oldest seen.
  expect(parseSeen("{nope", at("2026-12-02T00:00:00Z")).since).toBe("2026-12-02T00:00:00.000Z");
  expect(parseSeen(JSON.stringify(after))).toEqual(after);
  let big = seen;
  for (let i = 0; i <= SEEN_MAX; i++) big = markSeen(big, { id: i, lastActiveAt: new Date(at("2026-12-01T00:00:00Z") + i * 1000).toISOString() });
  expect(Object.keys(big.topics)).toHaveLength(SEEN_MAX);
  expect(big.topics["0"]).toBeUndefined();
});

test("ended topics split into today (since local midnight) and earlier", () => {
  const now = new Date(2026, 11, 7, 15, 0).getTime();
  const today = topic(1, "done", new Date(2026, 11, 7, 1, 0).toISOString());
  const yesterday = topic(2, "failed", new Date(2026, 11, 6, 23, 0).toISOString());
  expect(endedSplit([today, yesterday], now)).toEqual({ today: [today], earlier: [yesterday] });
});

test("search matches every word in the title, the summary or the lead's name, any case", () => {
  const ts = [{ ...topic(1, "done", "2026-12-01T10:00:00Z"), title: "Budget sheet", summary: "Two files" }, { ...topic(2, "done", "2026-12-01T10:00:00Z"), title: "Notes", lead: { agent: "space/assistant", role: "researcher", title: "Researcher", i18n: { zh: { title: "研究员" } }, permission: "ask" as const } }];
  expect(searchTopics(ts, "").map((t) => t.id)).toEqual([1, 2]);
  expect(searchTopics(ts, "budget FILES").map((t) => t.id)).toEqual([1]);
  expect(searchTopics(ts, "研究").map((t) => t.id)).toEqual([2]);
  expect(searchTopics(ts, "budget notes")).toEqual([]);
});

test("Alt+arrows move through the list in its order; Alt+A goes to the next topic that needs the person, wrapping", () => {
  const ts = [topic(1, "done", "2026-12-01T12:00:00Z"), topic(2, "needs-you", "2026-12-01T08:00:00Z"), topic(3, "working", "2026-12-01T09:00:00Z"), topic(4, "needs-you", "2026-12-01T07:00:00Z")];
  // List order: needs you (2, 4), working (3), ended (1).
  expect(neighbourTopic(ts, null, 1)).toBe(2);
  expect(neighbourTopic(ts, null, -1)).toBe(1);
  expect(neighbourTopic(ts, 4, 1)).toBe(3);
  expect(neighbourTopic(ts, 1, 1)).toBeNull();
  expect(neighbourTopic([], null, 1)).toBeNull();
  expect(nextNeedsYou(ts, null)).toBe(2);
  expect(nextNeedsYou(ts, 2)).toBe(4);
  expect(nextNeedsYou(ts, 4)).toBe(2);
  expect(nextNeedsYou(ts, 3)).toBe(2);
  expect(nextNeedsYou([topic(5, "done", "2026-12-01T07:00:00Z")], null)).toBeNull();
});

test("a row's second line: what it asks, who works on it, or how it ended", () => {
  expect(topicLine({ ...topic(1, "needs-you", "2026-12-01T10:00:00Z"), asking: ["Which file?"], summary: "x" }, "en")).toEqual({ kind: "asking", text: "Which file?" });
  expect(topicLine(topic(2, "working", "2026-12-01T10:00:00Z", [dlg()]), "en")).toEqual({ kind: "working", text: "Engineer is on it" });
  expect(topicLine(topic(3, "working", "2026-12-01T10:00:00Z"), "zh").text).toBe("总管 正在处理");
  expect(topicLine({ ...topic(4, "done", "2026-12-01T10:00:00Z"), summary: "## Done\nAll good." }, "en")).toEqual({ kind: "ended", text: "Done" });
  expect(topicLine({ ...topic(4, "done", "2026-12-01T10:00:00Z"), summary: "Done", notRead: 1 }, "en")).toEqual({ kind: "asking", text: "Not read before the work ended: 1" });
});

test("the elapsed time of a running turn", () => {
  const now = at("2026-12-07T12:00:00Z");
  expect(elapsed(now - 65_000, now)).toBe("1:05");
  expect(elapsed(now - 3_725_000, now)).toBe("1:02:05");
  expect(elapsed(now + 5000, now)).toBe("0:00");
});

test("the lead's runtime: the conversation's, the chosen model's, the member's, the Director's, the agent's", () => {
  expect(leadRuntime({ topicRuntime: "codex", chosenModel: "claude/basic" })).toBe("codex");
  expect(leadRuntime({ chosenModel: "claude/basic", memberModel: "codex/basic" })).toBe("claude");
  expect(leadRuntime({ memberModel: "deepseek/basic", director: true, directorRuntime: "claude" })).toBe("deepseek");
  expect(leadRuntime({ director: true, directorRuntime: "claude", agentRuntime: "codex" })).toBe("claude");
  expect(leadRuntime({ agentRuntime: "agy" })).toBe("agy");
  expect(leadRuntime({})).toBeNull();
  const caps = { deepseek: { plan: false, effort: false, steer: false } };
  expect(featuresOf(caps, "deepseek")).toEqual({ plan: false, effort: false, steer: false });
  // Unknown or none: everything offered, the server decides.
  expect(featuresOf(caps, "claude")).toEqual({ plan: true, effort: true, steer: true });
  expect(featuresOf(undefined, null)).toEqual({ plan: true, effort: true, steer: true });
});

test("while a turn runs Enter steers and Alt+Enter queues; a runtime that cannot steer queues on Enter", () => {
  expect(sendWhen(false, true, true)).toBe("now");
  expect(sendWhen(true, true, false)).toBe("now");
  expect(sendWhen(true, true, true)).toBe("queue");
  expect(sendWhen(true, false, false)).toBe("queue");
});

test("the `/` commands depend on where the box is; `/cmd words` and `@` are read", () => {
  const where = { inTopic: false, running: false, effort: true };
  expect(slashMatches("/", where)).toEqual(["new", "plan", "model", "effort", "to", "queue", "schedule", "board", "settings", "help"]);
  expect(slashMatches("/", { inTopic: true, running: true, effort: false })).toEqual(["new", "plan", "model", "stop", "queue", "schedule", "rename", "archive", "board", "settings", "help"]);
  expect(slashMatches("/s", where)).toEqual(["schedule", "settings"]);
  expect(slashMatches("/d", { inTopic: true, running: false, effort: false, canFinish: true })).toEqual(["done"]);
  expect(slashMatches("/d", { inTopic: true, running: false, effort: false, canFinish: false })).toEqual([]);
  expect(slashMatches("/d", { ...where, canFinish: true })).toEqual([]);
  expect(slashMatches("/zz", where)).toEqual([]);
  expect(slashQuery("/sch")).toBe("/sch");
  expect(slashQuery("/sch x")).toBeNull();
  expect(slashWithText("/schedule every day at 9 sum up")).toEqual({ command: "schedule", rest: "every day at 9 sum up" });
  expect(slashWithText("/nope words")).toBeUndefined();
  expect(atQuery("@eng")).toBe("eng");
  expect(atQuery("@eng fix")).toBeNull();
  const members = [{ role: "engineer", title: "Engineer", enabled: true }, { role: "researcher", title: "Researcher", i18n: { zh: { title: "研究员" } }, enabled: true }, { role: "off", title: "Off", enabled: false }];
  expect(atMatches(members, "").map((m) => m.role)).toEqual(["engineer", "researcher"]);
  expect(atMatches(members, "res").map((m) => m.role)).toEqual(["researcher"]);
  expect(atMatches(members, "研究").map((m) => m.role)).toEqual(["researcher"]);
});

test("the keyboard passes over a member on another machine", () => {
  const off = [{ director: true }, { machine: "seoul" }, { machine: null }].map(memberOff);
  expect(off).toEqual([false, true, false]);
  expect(pickableAt(off, 0)).toBe(0);
  expect(pickableAt(off, 1, 1)).toBe(2);
  expect(pickableAt(off, 1, -1)).toBe(0);
  expect(pickableAt(off, -1, -1)).toBe(2);
  expect(pickableAt(off, 3)).toBe(0);
  expect(pickableAt([true, false], 0)).toBe(1);
  expect(pickableAt([true], 0)).toBe(-1);
});

test("the board: delegations by state, a topic's lead turn only when no delegation says it, done within 24 h", () => {
  const now = at("2026-12-07T12:00:00Z");
  const waiting = dlg({ state: "waiting", createdAt: "2026-12-07T11:00:00Z" });
  const running = dlg({ state: "running", createdAt: "2026-12-07T11:30:00Z", to: { agent: "space/engineer", role: "engineer", title: "Engineer", machine: "david", session: null, runId: "r" } });
  const doneNew = dlg({ state: "done", createdAt: "2026-12-07T08:00:00Z", endedAt: "2026-12-07T09:00:00Z" });
  const doneOld = dlg({ state: "done", createdAt: "2026-12-05T08:00:00Z", endedAt: "2026-12-05T09:00:00Z" });
  const ts = [
    topic(1, "needs-you", "2026-12-07T11:00:00Z", [waiting]), // the delegation says why: no lead card
    topic(2, "needs-you", "2026-12-07T11:50:00Z"), // the lead asks
    topic(3, "working", "2026-12-07T11:40:00Z", [running, doneNew]), // the delegation is the work
    topic(4, "working", "2026-12-07T11:45:00Z"), // the lead works
    topic(5, "done", "2026-12-07T10:00:00Z", [doneOld]),
    topic(6, "failed", "2026-12-05T10:00:00Z"),
  ];
  const cards = boardCards(ts, now);
  expect(cards.needs.map((c) => c.key)).toEqual(["t2", `d${waiting.id}`]);
  expect(cards.working.map((c) => c.key)).toEqual(["t4", `d${running.id}`]);
  expect(cards.done.map((c) => c.key)).toEqual(["t5", `d${doneNew.id}`]);
  expect(boardCounts(cards)).toEqual({ needs: 2, working: 2, done: 2 });
  // A remote delegate is known by its machine too.
  expect(cards.working[1]!.agent).toBe("david/space/engineer");
  expect(memberState("space/engineer", cards)).toEqual({ state: "needs", n: 1 });
  expect(memberState("david/space/engineer", cards)).toEqual({ state: "working", n: 1 });
  expect(memberState("space/director", cards)).toEqual({ state: "needs", n: 1 });
  expect(memberState("space/nobody", cards)).toEqual({ state: "idle", n: 0 });
  expect([...liveKeys(cards, 1)]).toEqual(["t4"]);
});

test("a member's name is the current team's, localized, by role; else the stored title", () => {
  const team = [{ role: "engineer", title: "Engineer", i18n: { zh: { title: "工程师" } } }];
  expect(memberName("zh", team, "engineer", "Engineer")).toBe("工程师");
  expect(memberName("en", team, "engineer", "Old name")).toBe("Engineer");
  expect(memberName("zh", team, "gone", "Gone")).toBe("Gone");
  expect(memberName("zh", team, "", "Nobody")).toBe("Nobody");
  expect(delegateLabel("zh", team, dlg())).toBe("工程师");
  expect(delegateLabel("zh", [], dlg())).toBe("Engineer");
  expect(delegateLabel("zh", [], dlg({ to: { agent: "space/x", role: "", title: "", machine: "", session: null, runId: null } }))).toBe("space/x");
  expect(topicLine(topic(9, "working", "2026-12-01T10:00:00Z", [dlg()]), "zh", team).text).toBe("工程师 正在处理");
});

test("orders added to a running turn, which the transcript lacks, are placed after the message that started it", () => {
  const order = (id: number, text: string, runId: string | null, over: Record<string, unknown> = {}) => ({ id, label: `Order #${id}`, topic: 2, text, via: "type", createdAt: "2026-12-01T10:00:00Z", routedBy: "person", waiting: false, runId, ...over });
  const history = [
    { role: "user" as const, text: "〔Order #7〕\nRun the ping" }, { role: "ai" as const, text: "finished steered" },
    { role: "user" as const, text: "Reply one.\n\nReply two." }, { role: "ai" as const, text: "one two" },
  ];
  const orders = [order(7, "Run the ping", "r1"), order(8, "Also say steered", "r1"), order(9, "Reply one.", "r2"), order(10, "Reply two.", "r2"), order(11, "Lost", "r9"), order(15, "Never read", "r1", { notRead: true }), order(12, "Still queued", null, { waiting: true, queued: true })];
  const s = steeredOrders(history, orders);
  expect([...s.after.entries()].map(([i, os]) => [i, os.map((o) => o.id)])).toEqual([[0, [8]]]);
  expect(s.live).toEqual([]);
  // The turn running now: its added orders, not the one that started it.
  const live = steeredOrders(history.slice(0, 2), [...orders.slice(0, 2), order(13, "Start", "r3"), order(14, "Steer now", "r3")], { runId: "r3", message: "Start" });
  expect(live.live.map((o) => o.id)).toEqual([14]);
});

test("the runtime's stop marker is not the person's message", () => {
  expect(isInterruptMark("[Request interrupted by user for tool use]")).toBe(true);
  expect(isInterruptMark("[Request interrupted by user]")).toBe(true);
  expect(isInterruptMark("Please [Request interrupted by user] this")).toBe(false);
});

test("a Markdown plan as a question reads as plain words", () => {
  expect(plainWords("# Plan: add a line\n\n## Context\nThe **request** is `x`.\n- one\n- two")).toBe("Plan: add a line Context The request is x. one two");
  expect(topicLine({ ...topic(1, "needs-you", "2026-12-01T10:00:00Z"), asking: ["# Plan ## Context more"] }, "en").text).toBe("Plan Context more");
});

test("a delegate's session: the brief under its header is the delegator's; a message without one is the person's", () => {
  expect(parseBrief("〔Delegation #3 · from the Director〕\nGoal: fix the header.\nDone when: it shows.")).toEqual({ id: 3, from: "the Director", text: "Goal: fix the header.\nDone when: it shows." });
  // A note the platform put first is left out.
  expect(parseBrief("The page changed since your last turn.\n\n〔Delegation #12 · from space/director〕\nGo on")).toEqual({ id: 12, from: "space/director", text: "Go on" });
  expect(parseBrief("please also fix the footer")).toBeUndefined();
  expect(parseBrief("see 〔Delegation #3 · from the Director〕 above")).toBeUndefined();
});

test("added messages the transcript or the live run does not hold are drawn by the page", () => {
  const notes = [
    { kind: "brief", text: "Goal: fix the header." },
    { kind: "say", text: "also the label" },
    { kind: "say", text: "and  the\nfooter" },
    { kind: "say", text: "  " },
  ];
  expect(missingSays(notes, ["〔Delegation #3 · from the Director〕\nGoal: fix the header."]).map((n) => n.text)).toEqual(["also the label", "and  the\nfooter"]);
  // Held when a user message or a steer step carries it, whitespace aside.
  expect(missingSays(notes, ["Note: also the label", "and the footer"])).toEqual([]);
  expect(missingSays(notes, [])).toHaveLength(2);
});

describe("groups", () => {
  const m = (role: string, title: string, over: Partial<GroupMemberView> = {}): GroupMemberView => ({ role, agent: `space/${role}`, title, permission: "ask", status: "idle", sessionId: null, lead: false, ...over });
  const g = (over: Partial<GroupView> = {}): GroupView => ({ id: 3, kind: "group", title: "Launch", state: "done", summary: "Director: **Done**, shipped.", createdAt: "", lastActiveAt: "", archived: false, lead: "director", messages: 2, members: [m("director", "Director", { lead: true, i18n: { zh: { title: "总管" } } }), m("engineer", "Engineer")], ...over });

  test("the @ at the caret: after a space or at the start, no space after it", () => {
    expect(mentionQuery("@", 1)).toEqual({ start: 0, typed: "" });
    expect(mentionQuery("hi @eng", 7)).toEqual({ start: 3, typed: "eng" });
    expect(mentionQuery("hi @eng more", 12)).toBeNull();
    expect(mentionQuery("mail a@b", 8)).toBeNull();
    expect(mentionQuery("请（@工程", 5)).toEqual({ start: 2, typed: "工程" });
  });

  test("a picked member replaces what was typed, with a space after it and the caret there", () => {
    expect(insertMention("hi @eng please", { start: 3, typed: "eng" }, "Engineer")).toEqual({ text: "hi @Engineer please", caret: 13 });
    expect(insertMention("@", { start: 0, typed: "" }, "all")).toEqual({ text: "@all ", caret: 5 });
  });

  test("mention options: a name with a space is inserted as its role; everyone in the language", () => {
    const opts = mentionOptions([m("designer", "Web Designer")], "", "zh");
    expect(opts.map((o) => o.insert)).toEqual(["designer", "所有人"]);
    expect(mentionOptions([m("designer", "Designer")], "zz", "en")).toEqual([]);
  });

  test("a group's row line: what it asks, who works, or its last words; search by members", () => {
    expect(groupLine(g(), "en")).toEqual({ kind: "ended", text: "Director: Done, shipped." });
    expect(groupLine(g({ state: "working", members: [m("director", "Director"), m("engineer", "Engineer", { status: "working" })] }), "zh")).toEqual({ kind: "working", text: "Engineer 正在处理" });
    expect(groupLine(g({ state: "needs-you", asking: ["Engineer: **Approve** rm?"] }), "en")).toEqual({ kind: "asking", text: "Engineer: Approve rm?" });
    expect(searchGroups([g()], "engineer").length).toBe(1);
    expect(searchGroups([g()], "总管").length).toBe(1);
    expect(searchGroups([g()], "zebra")).toEqual([]);
  });

  test("an open group stays open while the list has it", () => {
    expect(resolveSelection({ kind: "group", group: 3 }, [], [g()])).toEqual({ kind: "group", group: 3 });
    expect(resolveSelection({ kind: "group", group: 4 }, [], [g()])).toBeNull();
    expect(resolveSelection({ kind: "newGroup" }, [], [])).toEqual({ kind: "newGroup" });
  });
});
