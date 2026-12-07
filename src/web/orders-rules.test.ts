import { expect, test } from "bun:test";
import type { DelegationView } from "../space/agents/delegation-view.ts";
import type { ChatStep } from "./chat-steps.ts";
import { defaultTopic, firstWords, orderDelegations, resolveSelection, resultLine, runningDelegations, stepLine, topicGroups, type TopicView } from "./orders-rules.ts";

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
