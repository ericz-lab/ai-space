import { expect, test } from "bun:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { InboxItem, InboxReplyView } from "./api.ts";
import { LangContext } from "./i18n.ts";
import { InboxActions, InboxThread, replyWords, resultWords, stepOf } from "./InboxThread.tsx";
import { type Key, translate } from "./messages.ts";

const item = (over: Partial<InboxItem> = {}): InboxItem => ({
  thread: "k:space:orders:1", app: "space", level: "warn", title: "Waiting for you: Clean up", text: "Run rm -rf old/", notificationId: "n_1",
  count: 1, firstAt: "2026-12-09T10:00:00Z", lastAt: "2026-12-09T10:00:00Z", action: true, unread: false, done: false, ...over,
});
const render = (el: ReturnType<typeof h>, lang: "en" | "zh" = "en") => renderToStaticMarkup(h(LangContext.Provider, { value: lang }, el));
const reply = (over: Partial<InboxReplyView>): InboxReplyView => ({ id: 1, kind: "text", text: "go", ok: true, result: "", at: "2026-12-09T10:01:00Z", ...over });

test("declared actions are buttons in the reader's language; a notification without any shows none", () => {
  const actions = [{ id: "retry", label: "Retry", zh: "重试" }, { id: "later", label: "Later" }];
  expect(render(h(InboxActions, { item: item({ actions }), onDone: () => {} }))).toContain(">Retry</button>");
  const zh = render(h(InboxActions, { item: item({ actions }), onDone: () => {} }), "zh");
  expect(zh).toContain(">重试</button>");
  expect(zh).toContain(">Later</button>");
  expect(render(h(InboxActions, { item: item(), onDone: () => {} }))).toBe("");
});

test("a thread with a reply target names it before it is read; one with actions only has no target line", () => {
  expect(render(h(InboxThread, { item: item({ reply: { kind: "topic", topic: 1 } }), appTitle: "Space", onChange: () => {}, draft: "", onDraft: () => {} }))).toContain("Topic: #1");
  expect(render(h(InboxThread, { item: item({ reply: { kind: "session", agent: "my-app/helper", session: "sess-0001" } }), appTitle: "Space", onChange: () => {}, draft: "", onDraft: () => {} }), "zh")).toContain("对话：my-app/helper");
  expect(render(h(InboxThread, { item: item({ actions: [{ id: "retry", label: "Retry" }] }), appTitle: "Space", onChange: () => {}, draft: "", onDraft: () => {} }))).toBe(`<div class="inbox-thread"></div>`);
});

test("a waiting request is drawn as the chat's approval or question card", () => {
  expect(stepOf({ run: "r1", id: "a1", tool: "Bash", title: "rm -rf old/", detail: "cleanup" })).toEqual({ id: "approval:a1", kind: "approval", name: "Bash", text: "rm -rf old/", output: "cleanup", state: "waiting" });
  expect(stepOf({ run: "r1", id: "a2", tool: "Write", title: "a.txt", body: "text", detail: "" }).body).toBe("text");
  const q = stepOf({ run: "r1", id: "q1", tool: "", title: "Ask", detail: "", questions: [{ id: "w", header: "", question: "Which?", options: [], multiSelect: false }] });
  expect(q.name).toBe("tool");
  expect(q.questions).toHaveLength(1);
});

test("what was sent and how it went, in both languages", () => {
  for (const lang of ["en", "zh"] as const) {
    const t = (key: Key, vars?: Record<string, string | number>) => translate(lang, key, vars);
    const it = item({ actions: [{ id: "go", label: "Deploy", zh: "部署" }] });
    expect(replyWords(reply({ kind: "answer", text: "allow" }), it, lang, t)).toBe(lang === "en" ? "allowed" : "已允许");
    expect(replyWords(reply({ kind: "answer", text: "B, C" }), it, lang, t)).toBe(lang === "en" ? "answered: B, C" : "已回答：B, C");
    expect(replyWords(reply({ kind: "action", text: "go" }), it, lang, t)).toBe(lang === "en" ? "pressed Deploy" : "点了「部署」");
    expect(replyWords(reply({ text: "and the logs" }), it, lang, t)).toBe("and the logs");
    expect(resultWords(reply({ how: "order", order: 7, result: "order #7" }), "Space", t)).toBe(lang === "en" ? "sent as order #7" : "已作为口谕 #7 发出");
    expect(resultWords(reply({ how: "steer" }), "Space", t)).toBe(lang === "en" ? "added to the running turn" : "已加入正在进行的回合");
    expect(resultWords(reply({ how: "event" }), "Feed", t)).toBe(lang === "en" ? "sent to Feed" : "已发给 Feed");
    expect(resultWords(reply({ ok: false, result: "the topic is a group" }), "Space", t)).toBe(lang === "en" ? "Not sent: the topic is a group" : "未发出：the topic is a group");
    // A result a newer Server describes in a way this panel does not know is shown as it came.
    expect(resultWords(reply({ result: "queued" }), "Space", t)).toBe("queued");
  }
});

test("develop/fix-ui: Allow for this session shows exactly when the request offers it; its answer reads back", async () => {
  const { ApprovalStep } = await import("./ChatWork.tsx");
  const p = { run: "r1", id: "a1", tool: "Bash", title: "rm -rf old/", detail: "" };
  const withScope = render(h(ApprovalStep, { step: stepOf({ ...p, scopes: ["session"] }), sessionScope: true, onAnswer: async () => null }));
  expect(withScope.match(/<button/g)).toHaveLength(3);
  expect(withScope).toContain(">Allow for this session</button>");
  const without = render(h(ApprovalStep, { step: stepOf(p), onAnswer: async () => null }));
  expect(without.match(/<button/g)).toHaveLength(2);
  expect(without).not.toContain("this session");
  expect(render(h(ApprovalStep, { step: stepOf(p), sessionScope: true, onAnswer: async () => null }), "zh")).toContain(">本会话内都允许</button>");
  const t = (key: Key, vars?: Record<string, string | number>) => translate("en", key, vars);
  expect(replyWords(reply({ kind: "answer", text: "allow:session" }), item(), "en", t)).toBe("allowed for this session");
  // ai-space's own question (docs/permissions.md#asking) offers "always" instead.
  const own = render(h(ApprovalStep, { step: stepOf({ ...p, scopes: ["always"] }), onAnswer: async () => null }));
  expect(own).toContain(">Always allow</button>");
  expect(own).not.toContain("this session");
  // Its words are ai-space's, so they come in the person's language.
  const zh = stepOf({ ...p, scopes: ["always"], zh: { title: "升级宝石匣", detail: "来自应用目录" } });
  expect(render(h(ApprovalStep, { step: zh, onAnswer: async () => null }), "zh")).toMatch(/升级宝石匣.*来自应用目录.*总是允许/s);
  expect(render(h(ApprovalStep, { step: zh, onAnswer: async () => null }))).not.toContain("升级");
  expect(replyWords(reply({ kind: "answer", text: "allow:always" }), item(), "en", t)).toBe("always allowed");
});
