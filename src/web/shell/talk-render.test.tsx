import { expect, test } from "bun:test";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DelegationView } from "../../space/agents/delegation-view.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import { type GatewayChoices, gatewayModelGone } from "../../space/runtimes/gateway-models.ts";
import type { AgentInfo, ModelChoice } from "../api.ts";
import type { DevStep, DevTurn } from "../develop/develop-turns.ts";
import { TranscriptContext, noop } from "../develop/transcript/context.ts";
import { PersonMessage } from "../develop/transcript/Turn.tsx";
import { LangContext } from "../i18n.ts";
import { ShellContext, type ShellApi } from "./context.ts";
import { Who } from "./Start.tsx";
import { Ask, Child, Result } from "./TalkBlocks.tsx";
import TalkComposer from "./TalkComposer.tsx";
import TalkSteps from "./TalkSteps.tsx";
import { harnessNow, modelItems, modelNow, onLastHarness, refusal, whyNot } from "./ModelPill.tsx";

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

test("a request shows the whole of what it asks: a long command, what is written to a file", () => {
  const command = `echo hi\n${"# x\n".repeat(3000)}rm -rf ~/important`;
  expect(render(h(Ask, { step: ask({ name: "Bash", title: command, detail: "" }), onAnswer: async () => null }))).toContain("rm -rf ~/important</pre>");
  expect(render(h(Ask, { step: ask({ name: "Write", body: "first\nsecond" }), onAnswer: async () => null }))).toContain("first\nsecond</pre>");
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

test("what the person writes takes its direction from its words", () => {
  expect(box(false)).toMatch(/<textarea[^>]*dir="auto"/);
  expect(render(h(PersonMessage, { text: "سلام!" }))).toContain('<div class="msg user develop-person" dir="auto">سلام!</div>');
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

const t0 = ((k: string, v?: Record<string, string>) => (v?.name ? `${k} ${v.name}` : k)) as never;

test("the models: the default is marked, one in force but not offered is there, and another kind cannot take over", () => {
  const rows = (now: string, locked: string | null) => modelItems(models, now, "codex/sol", locked, t0, noop).map((i) => [i.label, i.hint, !!i.disabled, !!i.selected]);
  const head = ["talk.subscriptions", undefined, false, false];
  expect(rows("codex/sol", null)).toEqual([head, ["opus", "claude", false, false], ["sol", "codex · talk.default", false, true]]);
  expect(rows("claude/old", "claude")).toEqual([["old", undefined, false, true], head, ["opus", "claude", false, false], ["sol", "codex · talk.default", true, false]]);
});

const pinned = (runtime: string, tier: ModelChoice["tier"], model: string, by: "subscription" | "gateway" | "api", name: string): ModelChoice => ({ value: `${runtime}/${tier}`, runtime, tier, model, from: { by, name } });
const gateway: GatewayChoices = { models: [{ value: "model_gateway/anthropic/claude-opus-5-6", model: "anthropic/claude-opus-5-6", vendor: "Anthropic" }, { value: "model_gateway/router/deepseek/deepseek-chat", model: "router/deepseek/deepseek-chat", vendor: "router" }], runs: { space: "space-harness", space_harness: "space-harness", model_gateway: "claude-code" } };

test("the subscriptions: each model once, a group for each, in one order whatever runtimes.yaml has", () => {
  const list = [pinned("dsh", "basic", "deepseek-flash", "subscription", "DeepSeek"), pinned("dsh", "junior", "deepseek-flash", "subscription", "DeepSeek"), pinned("codex", "basic", "luna", "subscription", "ChatGPT"), pinned("claude", "basic", "haiku", "subscription", "Claude"), pinned("claude", "advanced", "opus", "subscription", "Claude")];
  const rows = (now: string, fallback: string, of = list) => modelItems(of, now, fallback, null, t0, noop).map((i) => [i.key, i.label, i.hint, !!i.selected, !!i.apart]);
  expect(rows("dsh/junior", "claude/basic")).toEqual([
    ["subscriptions", "talk.subscriptions", undefined, false, false],
    ["claude/basic", "haiku", "Claude · talk.default", false, false],
    ["claude/advanced", "opus", "Claude", false, false],
    ["codex/basic", "luna", "ChatGPT", false, true],
    // The tier in force is the row's.
    ["dsh/junior", "deepseek-flash", "DeepSeek", true, true],
  ]);
  const two = [...list, pinned("work", "basic", "haiku", "subscription", "Claude")];
  expect(rows("", "", two).filter((r) => r[1] === "haiku").map((r) => r[2])).toEqual(["Claude (claude)", "Claude (work)"]);
});

test("the API's models are a part of their own: once for each vendor, whichever harness runs them", () => {
  const all = [...models, pinned("space", "basic", "anthropic/claude-opus-5-6", "gateway", "space"), pinned("glm", "basic", "glm-5", "api", "glm")];
  const api = (now: string, locked: string | null = null, of: GatewayChoices = gateway, picked: (v: string) => void = noop) => {
    const items = modelItems(all, now, "space/basic", locked, t0, picked, of, { kind: harnessNow(now, of, null), onPick: noop });
    return items.slice(items.findIndex((i) => i.key === "harness"));
  };
  const rows = (...a: Parameters<typeof api>) => api(...a).map((i) => [i.label, i.hint, !!i.disabled, !!i.selected, !!i.apart]);
  expect(rows("codex/sol")).toEqual([
    ["talk.api", "talk.runWith Claude Code", false, false, false],
    ["claude-opus-5-6", "Anthropic · talk.default", false, false, false],
    ["deepseek/deepseek-chat", "router", false, false, true],
    ["glm-5", "glm", false, false, true],
  ]);
  // A tier of a runtime that goes through the gateway is that model, on that harness.
  expect(rows("space/basic").slice(0, 2).map((r) => [r[1], r[3]])).toEqual([["talk.runWith Space", false], ["Anthropic · talk.default", true]]);
  // A conversation on a subscription keeps to it.
  expect(rows("codex/sol", "codex").map((r) => r[2])).toEqual([false, true, true, true]);
  // Begun on the API: another of its models may take over in the same runtime, and the harness is no choice any more.
  const got: string[] = [];
  const begun = api("space/anthropic/claude-opus-5-6", "space", gateway, (v) => got.push(v));
  expect(begun.map((i) => [!!i.disabled, !!i.selected])).toEqual([[false, false], [false, true], [false, false], [true, false]]);
  expect(begun[0]!.sub).toBeUndefined();
  begun[2]!.onPick!();
  api("space_harness/router/deepseek/deepseek-chat", null, gateway, (v) => got.push(v))[1]!.onPick!();
  api("codex/sol", null, gateway, (v) => got.push(v))[1]!.onPick!();
  // The default on its own harness is followed, not pinned.
  expect(got).toEqual(["space/router/deepseek/deepseek-chat", "space/basic", "model_gateway/anthropic/claude-opus-5-6"]);
  // An older peer names no harness: its own values, and nothing to switch.
  const older = api("codex/sol", null, { models: gateway.models });
  expect(older[0]).not.toHaveProperty("sub");
  expect(older[1]!.key).toBe(gateway.models[0]!.value);
});

test("the harness: the one in force, then the person's last, then the machine's first; one that is missing is to install, not to pick", () => {
  const lacks: GatewayChoices = { ...gateway, models: gateway.models.map((m) => ({ ...m, value: `space_harness/${m.model}` })), missing: "claude-code" };
  expect(harnessNow("codex/sol", gateway, null)).toBe("claude-code");
  expect(harnessNow("codex/sol", gateway, "space-harness")).toBe("space-harness");
  expect(harnessNow("model_gateway/anthropic/claude-opus-5-6", gateway, "space-harness")).toBe("claude-code");
  expect(harnessNow("codex/sol", lacks, "claude-code")).toBe("space-harness");
  expect(onLastHarness(gateway.models[0]!.value, gateway, "space-harness")).toBe("space_harness/anthropic/claude-opus-5-6");
  expect(onLastHarness("codex/sol", gateway, "space-harness")).toBe("codex/sol");
  expect(onLastHarness(lacks.models[0]!.value, lacks, "claude-code")).toBe(lacks.models[0]!.value);

  const page = (of: GatewayChoices) => modelItems([], "", "", null, t0, noop, of, { kind: harnessNow("", of, null), onPick: noop, install: "INSTALL" }).find((i) => i.key === "harness")!.sub!;
  expect(page(gateway).label).toBe("talk.runTitle");
  expect(page(gateway).items.map((i) => [i.label, i.says, !!i.selected, !!i.onPick])).toEqual([["Space", "talk.runBuiltIn", false, true], ["Claude Code", "talk.runKeys", true, true]]);
  const [space, claude] = page(lacks).items;
  expect([space!.selected, claude!.body, claude!.onPick]).toEqual([true, "INSTALL", undefined]);
});

test("a model that only ai-space's own harness can run stays on it, and is not for a conversation in Claude Code", () => {
  const of: GatewayChoices = { ...gateway, models: [...gateway.models, { value: "space_harness/oa/gpt-6-sol", model: "oa/gpt-6-sol", vendor: "OpenAI", only: "space-harness" }] };
  const gpt = "space_harness/oa/gpt-6-sol";
  const got: string[] = [];
  const items = (now: string, locked: string | null = null) => modelItems([], now, "", locked, t0, (v) => got.push(v), of, { kind: harnessNow(now, of, "claude-code"), onPick: noop });
  items("model_gateway/anthropic/claude-opus-5-6").at(-1)!.onPick!();
  expect(got).toEqual([gpt]);
  expect(items("model_gateway/anthropic/claude-opus-5-6", "model_gateway").map((i) => !!i.disabled)).toEqual([false, false, false, true]);
  expect(items("space_harness/anthropic/claude-opus-5-6", "space_harness").at(-1)!.disabled).toBe(false);
  expect(items(gpt).find((i) => i.key === "harness")!.sub!.items.map((i) => [i.says, !!i.disabled, !!i.selected])).toEqual([["talk.runBuiltIn", false, true], ["talk.runNotThis", true, false]]);
  expect(onLastHarness(gpt, of, "claude-code")).toBe(gpt);
  // Listed first, it does not choose the harness of the others.
  expect(harnessNow("", { ...of, models: of.models.toReversed() }, null)).toBe("claude-code");
  expect(whyNot("model_gateway/oa/gpt-6-sol", [], of)).toBe("models.savedMissing");
  expect(whyNot(gpt, [], of)).toBeNull();
});

test("with nothing but a key there is no part for subscriptions", () => {
  expect(modelItems([], "", "", null, t0, noop, gateway).filter((i) => i.head).map((i) => i.label)).toEqual(["talk.api"]);
});

test("a gateway's model that is gone is named, marked, and does not become another", () => {
  const session = { runtime: "model_gateway", model: "minimax/MiniMax-M3" };
  const now = modelNow(models, null, session, "codex/sol");
  expect(now).toBe("model_gateway/minimax/MiniMax-M3");
  expect(modelItems(models, now, "codex/sol", "model_gateway", (k) => k, noop, gateway)[0]).toMatchObject({ label: "MiniMax-M3", hint: "models.savedMissing", selected: true });
  const pill = (model: string, of?: GatewayChoices) => words(render(h(TalkComposer, { session: { id: "c1", sid: "s", missing: false, runtime: "model_gateway" }, develop: null, settings: { model, permission: "ask", effort: null }, agent: { ...agents[0]!, modelOptions: models, ...(of ? { gateway: of } : {}) }, running: false, placeholder: "Reply", onSend: async () => null, onSettings: noop }), "zh"));
  expect(pill(now, gateway)).toBe("先问我 MiniMax-M3 不可用");
  expect(pill(gateway.models[0]!.value, gateway)).toBe("先问我 claude-opus-5-6");
  expect(pill(gateway.models[0]!.value, { models: [], problem: "no-claude" })).toContain("不可用");
  const t = ((k: string, v?: Record<string, string>) => `${k} ${v?.model ?? ""}`) as never;
  expect(refusal(gatewayModelGone("minimax/MiniMax-M3"), t)).toBe("talk.modelGone MiniMax-M3");
  expect(refusal("exited with 1", t)).toBe("exited with 1");
});

test("who answers is a name while there is nobody else to choose, and a menu once there is", () => {
  const all: AgentInfo[] = ["assistant", "director"].map((name) => ({ id: `space/${name}`, app: "space", name, title: name, avatar: "", appIcon: "", runtime: "claude" }));
  const who = (rail: string[], over: Partial<Parameters<typeof Who>[0]> = {}) =>
    renderToStaticMarkup(h(LangContext.Provider, { value: "en" }, h(Who, { agents: all, rail, talks: [], who: { agent: "space/assistant", machine: null }, developer: false, info: all[0], fixed: false, onWho: () => {}, ...over })));
  expect(who([])).toContain('aria-label="Who answers: assistant"');
  expect(who([])).not.toContain("<button");
  expect(who(["agent:space/director"])).toContain("<button");
  // Reached by an address: the way back to the assistant is there.
  expect(who([], { who: { agent: "space/director", machine: null }, info: all[1] })).toContain("<button");
  // A copy stays with who answered.
  expect(who(["agent:space/director"], { fixed: true })).not.toContain("<button");
});

test("the steps of a turn: open while it runs, then one line that says how far it got", () => {
  const items = (done: number, of = 3) => Array.from({ length: of }, (_, i) => ({ text: `Step ${i + 1}`, status: i < done ? ("done" as const) : i === done ? ("active" as const) : ("pending" as const) }));
  const html = (done: number, end: DevTurn["end"], lang?: "zh", of?: number) => render(h(TalkSteps, { items: items(done, of), end }), lang);
  expect(words(html(1, "running"))).toBe("Step 1 Step 2 Step 3");
  expect(html(1, "running")).not.toContain("<button");
  expect(words(html(3, "done"))).toBe("3 steps done");
  expect(html(3, "done")).toContain('aria-expanded="false"');
  expect(words(html(1, "done", undefined, 1))).toBe("1 step done");
  expect(words(html(2, "done"))).toBe("2 of 3 steps done");
  expect(words(html(1, "interrupted"))).toBe("Stopped with 1 of 3 steps done");
  expect(words(html(1, "failed"))).toBe("Did not finish: 1 of 3 steps done");
  expect([html(3, "done", "zh"), html(1, "interrupted", "zh"), html(1, "failed", "zh")].map(words)).toEqual(["3 步已完成", "停下时完成了 1 步，共 3 步", "没有做完：完成了 1 步，共 3 步"]);
});
