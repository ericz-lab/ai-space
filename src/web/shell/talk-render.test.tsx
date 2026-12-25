import { expect, test } from "bun:test";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DelegationView } from "../../space/agents/delegation-view.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import type { AgentInfo, ModelChoice } from "../api.ts";
import type { DevStep } from "../develop/develop-turns.ts";
import { TranscriptContext, noop } from "../develop/transcript/context.ts";
import { LangContext } from "../i18n.ts";
import { ShellContext, type ShellApi } from "./context.ts";
import { Ask, Child, Result } from "./TalkBlocks.tsx";
import TalkComposer from "./TalkComposer.tsx";
import { modelItems, modelNow } from "./ModelPill.tsx";

const agents: AgentInfo[] = [{ id: "space/engineer", app: "space", name: "engineer", title: "Engineer", i18n: { zh: { title: "工程师" } }, avatar: "", appIcon: "", runtime: "claude" }];
const shell: ShellApi = { route: { at: "start" }, go: noop, apps: [], agents, conversations: [], machines: [], dashboards: [], rail: [], setRail: async () => {}, reload: noop, openTab: noop, appUrl: () => undefined };
const render = (el: ReactElement, lang: "en" | "zh" = "en") =>
  renderToStaticMarkup(h(LangContext.Provider, { value: lang }, h(ShellContext.Provider, { value: shell }, h(TranscriptContext.Provider, { value: { cwd: "/w/app", onOpenFile: noop, onReview: noop } }, el))));
const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
type Approval = Extract<DevStep, { kind: "approval" }>;
const ask = (over: Partial<Approval> = {}): Approval => ({ kind: "approval", id: "r1", name: "Edit", title: "/w/app/src/a.ts", detail: "Edit a.ts", state: "waiting", scopes: [], ...over });
const conv: ConversationView = { id: "c1", machine: null, source: "chat", agent: "space/engineer", sid: "s", ref: null, app: null, title: "The week view", state: "needs-you", runId: "r", unread: false, pinned: false, archived: false, parentId: "p", createdAt: 1, lastActiveAt: 1 };

test("a request: the question, the file as the project names it, two answers; how long only when it offers one", () => {
  const plain = render(h(Ask, { step: ask(), onAnswer: async () => null }));
  expect(words(plain)).toBe("Change this file? src/a.ts Refuse Allow");
  expect(plain).not.toContain('aria-haspopup="menu"');
  expect(render(h(Ask, { step: ask({ scopes: ["session"] }), onAnswer: async () => null }))).toContain('aria-label="Allow for longer"');
});

test("a child is one block with who works on it and how it stands, in the person's language", () => {
  const html = render(h(Child, { parent: { ...conv, id: "p" }, conversation: conv }), "zh");
  expect(words(html)).toBe("工 工程师 The week view");
  expect(html).toContain("tk-state needs-you");
  expect(html).toContain('aria-label="打开工程师"');
});

test("work given away unfolds here only when the list has no conversation to open for it", () => {
  const d: DelegationView = { id: 4, label: "Delegation #4", from: { agent: "space/director", session: "p" }, to: { agent: "space/engineer", role: "engineer", title: "Engineer", machine: "", session: null, runId: "r" }, state: "running", permission: "ask", orderId: null, continued: null, createdAt: "2026-12-24T00:00:00Z", endedAt: null, notes: [], delivered: null, asking: [], unreachableSince: null };
  const html = (conversations: ConversationView[]) => render(h(ShellContext.Provider, { value: { ...shell, conversations } }, h(Child, { parent: { ...conv, id: "p" }, delegation: d })));
  expect(html([])).toContain('aria-label="Details"');
  expect(html([conv])).not.toContain('aria-label="Details"');
});

test("a result handed to the agent is folded under who it came from", () => {
  const html = render(h(Result, { text: "〔Delegation #4 · engineer · done〕\nAll good." }));
  expect(html).toContain("<details");
  expect(words(html)).toContain("All good.");
  expect(html).toContain("Result from Engineer");
  expect(html).not.toContain("〔");
});

const box = (running: boolean, agent = agents[0]!) => render(h(TalkComposer, { session: { id: "c1", sid: "s", missing: false, runtime: "claude" }, develop: null, settings: { model: null, permission: "ask", effort: null }, agent, running, placeholder: "Reply", onSend: async () => null, onSettings: noop }));

test("the box: one permission, one model, and one round button that is stop while a turn runs", () => {
  expect(words(box(false))).toBe("Ask first Model");
  expect(box(false).match(/class="chat-send[^"]*"/g)).toEqual(['class="chat-send"']);
  expect(box(true).match(/class="chat-send[^"]*"/g)).toEqual(['class="chat-send orders-stop"']);
});

const models: ModelChoice[] = [{ value: "claude/opus", runtime: "claude", model: "opus", tier: "advanced" }, { value: "codex/sol", runtime: "codex", model: "sol", tier: "intermediate" }];

test("the box names the model that answers: the person's pick, else the session's, else the default", () => {
  const session = { runtime: "codex", model: "sol" };
  expect(modelNow(models, "claude/opus", session, "codex/sol")).toBe("claude/opus");
  expect(modelNow(models, null, session, "claude/opus")).toBe("codex/sol");
  // One the session began with that no tier names any more.
  expect(modelNow(models, null, { runtime: "codex", model: "old" }, "claude/opus")).toBe("codex/old");
  expect(modelNow(models, null, null, "claude/opus")).toBe("claude/opus");
  expect(words(box(false, { ...agents[0]!, defaultModel: "codex/sol", modelOptions: models }))).toBe("Ask first sol");
});

test("the models: the default is marked, one in force but not offered is there, and another kind cannot take over", () => {
  const rows = (now: string, locked: string | null) => modelItems(models, now, "codex/sol", locked, (k) => k, noop).map((i) => [i.label, i.hint, !!i.disabled, !!i.selected]);
  expect(rows("codex/sol", null)).toEqual([["opus", "claude · modelTier.advanced", false, false], ["sol", "codex · modelTier.intermediate · talk.default", false, true]]);
  expect(rows("claude/old", "claude")).toEqual([["old", undefined, false, true], ["opus", "claude · modelTier.advanced", false, false], ["sol", "codex · modelTier.intermediate · talk.default", true, false]]);
});
