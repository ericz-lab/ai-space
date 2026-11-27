import { describe, expect, test } from "bun:test";
import { byRecent, filterCounts, groupBy, lastLine, matchesFilter, matchesSearch, plainLines, resendTarget, resultOf, sortTopics, stripStatus, withoutMember, listRows, askWords, failReason } from "./things.ts";
import type { Approval, Topic } from "./types.ts";

const topic = (over: Partial<Topic> & { id: number }): Topic => ({
  title: `T${over.id}`,
  sessionId: null,
  runId: null,
  state: "done",
  summary: "",
  createdAt: "2026-11-26T00:00:00.000Z",
  lastActiveAt: "2026-11-26T00:00:00.000Z",
  archived: false,
  ...over,
});
const approval = (over: Partial<Approval> = {}): Approval => ({ key: "k1", topicId: 1, requestId: "r1", tool: "Bash", title: "要发给 3 个人，确认吗？", detail: "", delegate: false, ...over });

describe("order of the cards", () => {
  test("needs-you, then working, then most recent", () => {
    const sorted = sortTopics([
      topic({ id: 1, state: "done", lastActiveAt: "2026-11-26T10:00:00.000Z" }),
      topic({ id: 2, state: "working", lastActiveAt: "2026-11-20T10:00:00.000Z" }),
      topic({ id: 3, state: "failed", lastActiveAt: "2026-11-26T11:00:00.000Z" }),
      topic({ id: 4, state: "needs-you", lastActiveAt: "2026-11-01T10:00:00.000Z" }),
      topic({ id: 5, state: "working", lastActiveAt: "2026-11-25T10:00:00.000Z" }),
    ]);
    expect(sorted.map((t) => t.id)).toEqual([4, 5, 2, 3, 1]);
  });
  test("items sort by their topic too", () => {
    const items = [{ topic: topic({ id: 1 }), approvals: [] }, { topic: topic({ id: 2, state: "needs-you" }), approvals: [] }];
    expect(sortTopics(items).map((i) => i.topic.id)).toEqual([2, 1]);
  });
});

describe("the status line and the result", () => {
  test("stripped in its forms", () => {
    expect(stripStatus("好了。\n\n〔状态: done〕")).toBe("好了。");
    expect(stripStatus("ok\n[status：needs-you · 负责人: x]\n")).toBe("ok");
    expect(stripStatus("no line")).toBe("no line");
    expect(stripStatus("〔状态: done〕 in the middle\nmore")).toBe("〔状态: done〕 in the middle\nmore");
  });
  test("the last text part of the Director's last reply", () => {
    const r = resultOf([
      { role: "user", text: "q1" },
      { role: "ai", text: "old" },
      { role: "user", text: "q2" },
      { role: "ai", text: "口谕：看一下。\n\n记录查完了。\n〔状态: done〕", steps: [{ kind: "text", text: "口谕：看一下。" }, { kind: "tool", name: "Bash" }, { kind: "text", text: "记录查完了。\n〔状态: done〕" }] },
    ]);
    expect(r).toBe("记录查完了。");
  });
  test("a reply without steps is its text; none at all is null", () => {
    expect(resultOf([{ role: "ai", text: "答案\n〔状态: done〕" }])).toBe("答案");
    expect(resultOf([{ role: "user", text: "x" }])).toBeNull();
    expect(resultOf([{ role: "ai", text: "〔状态: working〕" }, { role: "user", text: "x" }])).toBeNull();
  });
});

describe("plain text of Markdown", () => {
  test("marks, links and tables go", () => {
    expect(plainLines("## 三家对比\n\n| 产品 | 价 |\n|---|---|\n| **A** | ¥29 |\n\n- [官网](https://x)\n```\ncode\n```")).toEqual(["三家对比", "产品  价", "A  ¥29", "· 官网", "code"]);
    expect(plainLines("a\nb\nc", 2)).toEqual(["a", "b"]);
    expect(lastLine("说明。\n\n你选哪个？\n〔状态: needs-you〕")).toBe("你选哪个？");
  });
});

describe("the list's rows", () => {
  const T = (id: number, iso: string, state: Topic["state"] = "done", extra: Partial<Topic> = {}) => topic({ id, state, lastActiveAt: iso, ...extra });
  test("newest first, one ink 确认: the first plain approval of the page", () => {
    const items = [
      { topic: T(1, "2026-11-20T10:00:00Z", "needs-you"), approvals: [approval({ key: "a1" })] },
      { topic: T(2, "2026-11-22T10:00:00Z", "needs-you"), approvals: [approval({ key: "a2" })] },
      { topic: T(3, "2026-11-21T10:00:00Z"), approvals: [] },
    ];
    const rows = listRows(items);
    expect(rows.map((r) => r.id)).toEqual([2, 3, 1]);
    expect(rows.map((r) => [r.action, r.ink])).toEqual([["confirm", true], [null, false], ["confirm", false]]);
    expect(rows[0]!.approval?.key).toBe("a2");
    // filtered to the older one alone, it is the page's first 确认 and takes the ink
    expect(listRows(items, "needs-you", "").filter((r) => r.ink).map((r) => r.id)).toEqual([2]);
  });
  test("a question, or no approval, is 等你回答 with 去回答; several plain ones are 等你确认 with 去确认", () => {
    const q = approval({ questions: [{ id: "q", header: "", question: "哪天？", options: [], multiSelect: false }] });
    const [a, b, c] = listRows([
      { topic: T(1, "2026-11-22T10:00:00Z", "needs-you"), approvals: [q] },
      { topic: T(2, "2026-11-21T10:00:00Z", "needs-you"), approvals: [] },
      { topic: T(3, "2026-11-20T10:00:00Z", "needs-you"), approvals: [approval(), approval({ key: "k2" })] },
    ]);
    expect([a!.status, a!.action]).toEqual(["asking", "answer"]);
    expect([b!.status, b!.action]).toEqual(["asking", "answer"]);
    expect([c!.status, c!.action, c!.ink]).toEqual(["needs-you", "answer", false]);
  });
  test("working shows its step, failed its reason and 再试一次, the quote falls back to the summary", () => {
    const [w, f, d] = listRows([
      { topic: T(1, "2026-11-22T10:00:00Z", "working"), approvals: [], step: { kind: "read", name: "a.md" }, said: "读一下" },
      { topic: T(2, "2026-11-21T10:00:00Z", "failed", { summary: "网银要先登录\n更多" }), approvals: [] },
      { topic: T(3, "2026-11-20T10:00:00Z", "done", { title: " ", summary: "**一打** = 12 个\n〔状态: done〕" }), approvals: [] },
    ]);
    expect(w).toMatchObject({ step: { kind: "read", name: "a.md" }, said: "读一下", action: null });
    expect(f).toMatchObject({ reason: "网银要先登录", action: "retry", status: "failed" });
    expect(d).toMatchObject({ said: "一打 = 12 个", title: "一打 = 12 个" });
    expect(failReason("The Director's turn did not start: x")).toBe("not-started");
  });
  test("search over the words said too", () => {
    const items = [{ topic: T(1, "2026-11-22T10:00:00Z", "done", { title: "高铁" }), approvals: [], said: "查一下下周五去杭州的高铁" }];
    expect(listRows(items, "all", "杭州")).toHaveLength(1);
    expect(listRows(items, "all", "北京")).toHaveLength(0);
    expect(listRows(items, "failed")).toHaveLength(0);
  });
  test("an approval in plain words, never the command", () => {
    expect(askWords(approval({ tool: "Bash", title: "rm -rf ~/x", detail: "删掉旧的缓存" }))).toEqual({ kind: "command", reason: "删掉旧的缓存" });
    expect(askWords(approval({ tool: "Bash", title: "x", detail: '{"a":1}' }))).toEqual({ kind: "command", reason: "" });
    expect(askWords(approval({ tool: "Edit", title: "/Users/me/项目/周报.md", detail: "" }))).toEqual({ kind: "edit", name: "周报.md", reason: "" });
    expect(askWords(approval({ tool: "WebFetch", title: "https://www.example.com/a", detail: "" }))).toMatchObject({ kind: "web", name: "example.com" });
    expect(askWords(approval({ tool: "Mystery", title: "?", detail: "" })).kind).toBe("other");
    expect(withoutMember("Engineer: 可以吗？", [{ id: 1, state: "waiting", to: { agent: "a", role: "engineer", title: "Engineer", machine: "", runId: "r" } }])).toBe("可以吗？");
  });
});

describe("filters, search, groups", () => {
  const ts = [topic({ id: 1, state: "needs-you" }), topic({ id: 2, state: "working" }), topic({ id: 3, state: "failed" }), topic({ id: 4 }), topic({ id: 5 })];
  test("filters and their counts", () => {
    expect(filterCounts(ts)).toEqual({ all: 5, "needs-you": 1, working: 1, failed: 1 });
    expect(ts.filter((t) => matchesFilter(t, "failed")).map((t) => t.id)).toEqual([3]);
    expect(ts.filter((t) => matchesFilter(t, "all"))).toHaveLength(5);
  });
  test("search: every word in title, said or summary, any case and width", () => {
    const tp = topic({ id: 1, title: "杭州高铁", summary: "G7307 最快" });
    expect(matchesSearch(tp, "")).toBe(true);
    expect(matchesSearch(tp, "杭州")).toBe(true);
    expect(matchesSearch(tp, "ｇ７３０７")).toBe(true);
    expect(matchesSearch(tp, "杭州 列个表", "查一下下周五去杭州的高铁，列个表")).toBe(true);
    expect(matchesSearch(tp, "北京")).toBe(false);
  });
  test("grouping keeps the order", () => {
    expect(groupBy([1, 2, 3, 4, 5], (n) => (n % 2 ? "odd" : "even"))).toEqual([{ key: "odd", items: [1, 3, 5] }, { key: "even", items: [2, 4] }]);
    expect(byRecent([topic({ id: 1, lastActiveAt: "2026-11-01T00:00:00Z" }), topic({ id: 2, lastActiveAt: "2026-11-02T00:00:00Z" })]).map((t) => t.id)).toEqual([2, 1]);
  });
  test("what is sent again: a waiting order, else the newest", () => {
    expect(resendTarget([])).toBeNull();
    expect(resendTarget([{ id: 1, waiting: false, createdAt: "2026-11-01T00:00:00Z" }, { id: 2, waiting: false, createdAt: "2026-11-02T00:00:00Z" }])).toBe(2);
    expect(resendTarget([{ id: 1, waiting: true, createdAt: "2026-11-01T00:00:00Z" }, { id: 2, waiting: false, createdAt: "2026-11-02T00:00:00Z" }])).toBe(1);
  });
});
