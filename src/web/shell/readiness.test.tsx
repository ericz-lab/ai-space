import { expect, test } from "bun:test";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Readiness, ReadinessCli, ReadinessState } from "../../space/model/readiness.ts";
import type { ModelChoice } from "../api.ts";
import { LangContext } from "../i18n.ts";
import { noop } from "../develop/transcript/context.ts";
import { ShellContext, type ShellApi } from "./context.ts";
import { modelToStart, noneUsable, whyNot } from "./ModelPill.tsx";
import { type ReadinessNow, setupRows, setupWords } from "./readiness.ts";
import StartSetup from "./StartSetup.tsx";
import { lackOf, readLater, writeLater } from "./start-rules.ts";

const cli = (name: string, kind: ReadinessCli["kind"], over: Partial<ReadinessCli> = {}): ReadinessCli => ({ cli: name, kind, installed: false, configured: false, ...over });
const CLAUDE = cli("claude", "claude-code"), CODEX = cli("codex", "codex-cli"), AGY = cli("agy", "agy-cli");
const OUT = { installed: true, signedIn: false, configured: true };
const r = (state: ReadinessState, clis: ReadinessCli[], over: Partial<Readiness> = {}): Readiness => ({ machine: "", state, canSend: false, clis, refused: [], ...over });
const keys = (x: Readiness, others = false) => setupRows(x, others).map((row) => `${row.key}:${row.act?.kind ?? "none"}`);

test("what is installed first, then the key, for which nothing is installed, then the subscriptions", () => {
  expect(keys(r("none", [CLAUDE, CODEX, AGY]))).toEqual(["key:settings", "claude:install", "codex:install"]);
  expect(keys(r("signed-out", [CLAUDE, { ...CODEX, ...OUT }]))).toEqual(["codex:command", "key:settings", "claude:install"]);
  expect(keys(r("signed-out", [{ ...CLAUDE, ...OUT }, { ...CODEX, installed: true, signedIn: true }]))).toEqual(["codex:use", "claude:command", "key:settings"]);
  // The harness is signed in to in itself: said last, without a button.
  expect(keys(r("signed-out", [CLAUDE, CODEX, cli("dsh", "deepseek-harness", OUT)]))).toEqual(["key:settings", "claude:install", "codex:install", "dsh:none"]);
  // Whether it is signed in cannot be told: it is offered as it is, not sent to sign in.
  expect(keys(r("signed-out", [{ ...CLAUDE, installed: true }, { ...CODEX, ...OUT }]))).toEqual(["claude:use", "codex:command", "key:settings"]);
  // A lesser CLI is offered when it is there, not advertised.
  expect(keys(r("signed-out", [CLAUDE, CODEX, { ...AGY, ...OUT }]))).toEqual(["agy:command", "key:settings", "claude:install", "codex:install"]);
});

test("one that is here while runtimes.yaml names another path is said, and used only when asked", () => {
  const here = { ...CLAUDE, installed: true, misplaced: ["work"] };
  expect(keys(r("signed-out", [{ ...here, signedIn: false }]))).toEqual(["claude:command", "key:settings"]);
  expect(words(card(r("signed-out", [{ ...here, signedIn: false }])))).toContain("已安装，未登录。runtimes.yaml 里的 work 指向另一个路径，那里没有它。");
  expect(keys(r("signed-out", [{ ...here, signedIn: true }]))).toEqual(["claude:use", "key:settings"]);
});

test("a refused key asks for another; the other ways are one press away", () => {
  const x = r("key-refused", [{ ...CLAUDE, ...OUT }, CODEX], { refused: [{ provider: "deepseek", vendor: "DeepSeek" }] });
  expect(keys(x)).toEqual(["deepseek:settings", "others:others"]);
  expect(keys(x, true)).toEqual(["deepseek:settings", "claude:command", "key:settings", "codex:install"]);
});

test("an older peer's gateway without Claude Code asks for that first, and for no key: there is one", () => {
  expect(keys(r("needs-claude", [CLAUDE, { ...CODEX, ...OUT }]))).toEqual(["claude:install", "codex:command"]);
});

test("for the gateway, Claude Code is a program to install, with no word of an account or a subscription", () => {
  const html = words(card(r("needs-claude", [CLAUDE])));
  expect(html).toBe("还差一步：安装 Claude Code 模型网关的模型由 Claude Code 来运行，不需要登录 Claude。 Claude Code 只需安装，不用登录。用的是模型网关里的模型和密钥。 安装 重新检查 以后再说");
  // Without a gateway it is the account that answers.
  expect(words(card(r("none", [CLAUDE])))).toContain("Claude 订阅 要安装官方的 Claude Code，并登录。 安装并登录");
});

test("installing goes on to the sign-in, except for the gateway's Claude Code; a peer's is done on the peer", () => {
  const act = (x: Readiness) => setupRows(x, false).find((row) => row.key === "claude")!.act;
  expect(act(r("none", [CLAUDE]))).toEqual({ kind: "install", label: "talk.setup.installSignIn", runtime: "claude-code" });
  expect(act(r("needs-claude", [CLAUDE]))).toMatchObject({ kind: "install", label: "talk.setup.installOnly" });
  expect(act(r("none", [CLAUDE], { machine: "书房" }))).toEqual({ kind: "page", label: "talk.setup.install", href: "https://code.claude.com/docs/en/setup" });
});

test("another computer is named, whatever it lacks; a refused key is the vendor's matter", () => {
  expect(setupWords(r("signed-out", []), true).title).toBe("talk.setup.there");
  expect(setupWords(r("signed-out", [{ ...CODEX, ...OUT }]), false).title).toBe("talk.setup.signIn");
  expect(setupWords(r("signed-out", [CLAUDE, cli("dsh", "deepseek-harness", OUT)]), false).title).toBe("talk.setup.connect");
  expect(setupWords(r("key-refused", []), true).title).toBe("talk.setup.key");
});

const shell: ShellApi = { route: { at: "start" }, go: noop, apps: [], agents: [], conversations: [], machines: [], dashboards: [], rail: [], setRail: async () => {}, reload: noop, openTab: noop, appUrl: () => undefined };
const ready: ReadinessNow = { space: "study", now: undefined, checking: false, failed: "", read: async () => undefined, recheck: async () => undefined, use: async () => undefined };
const card = (now: Readiness, over: { there?: boolean; name?: string; open?: boolean; refused?: boolean; anyway?: boolean } = {}) =>
  renderToStaticMarkup(h(LangContext.Provider, { value: "zh" }, h(ShellContext.Provider, { value: shell }, h(StartSetup, { now, ready, there: false, name: "study", open: true, onOpen: noop, refused: false, anyway: false, onAnyway: noop, heading: "想做什么？", ...over }) as ReactElement)));
const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

test("the card: its title, one row for each way, then to look again or put it away", () => {
  expect(words(card(r("signed-out", [{ ...CLAUDE, ...OUT }, CODEX])))).toBe(
    "还差一步：登录 这台电脑上已经装了下面这些，登录一个就能开始。 Claude Code 已安装，未登录 登录 Claude API 密钥 不用安装。DeepSeek、Kimi、智谱等，按用量付费。 填写密钥 ChatGPT 订阅 要安装官方的 Codex，并登录。 安装并登录 重新检查 以后再说",
  );
  expect(words(card(r("none", [CLAUDE]), { open: false }))).toBe("想做什么？ 还没有连上 AI，暂时不能对话。 现在连接");
});

test("a message held after another look can be sent all the same, for what is missing now", () => {
  const out = r("signed-out", [{ ...CLAUDE, ...OUT }]);
  expect(words(card(out))).not.toContain("仍然发送");
  expect(words(card(out, { refused: true }))).toContain("暂时没有能回答的 AI。 它其实能用，仍然发送");
  // Then the page's own question is back, and one line says so.
  expect(words(card(out, { refused: true, anyway: true }))).toBe("想做什么？ 现在可以发送，不再等检查结果。如果没有 AI 回答，对话里会显示错误。");
  expect(lackOf(out)).toBe(":signed-out");
  expect(lackOf({ ...out, canSend: true })).toBe("");
});

test("a peer's key is entered on the peer: said, with no button to this Space's settings", () => {
  const html = words(card(r("signed-out", [{ ...CLAUDE, ...OUT }], { machine: "书房" }), { there: true, name: "书房" }));
  expect(html).toContain("「书房」上还没有能用的 AI");
  expect(html).toContain("在「书房」上打开 AI Space");
  expect(html).not.toContain("填写密钥");
});

test("the model in force says why it cannot answer; with none usable the button asks for one", () => {
  const m = (runtime: string, tier: ModelChoice["tier"], model: string, unavailable?: "signed-out"): ModelChoice => ({ value: `${runtime}/${tier}`, runtime, tier, model, ...(unavailable ? { unavailable } : {}) });
  const models = [m("claude", "junior", "sonnet", "signed-out"), m("codex", "basic", "gpt")];
  const gateway = { models: [{ value: "gateway:ds/x", model: "ds/x", vendor: "DeepSeek", unavailable: "key-refused" as const }] };
  expect(whyNot("claude/junior", models, undefined)).toBe("models.signedOut");
  // A model of that runtime outside its tiers is no better off.
  expect(whyNot("claude/opus-x", models, undefined)).toBe("models.signedOut");
  expect(whyNot("codex/basic", models, undefined)).toBeNull();
  expect(whyNot("agy/basic", models, undefined)).toBe("models.savedMissing");
  expect(noneUsable({ modelOptions: models })).toBe(false);
  expect(noneUsable({ modelOptions: [models[0]!], gateway })).toBe(true);
  expect(noneUsable({ modelOptions: [] })).toBe(true);
  // An older peer lists nothing: nothing is known.
  expect(noneUsable({})).toBe(false);
});

test("the card put away stays away for what was missing then", () => {
  const kept = new Map<string, string>();
  const kv = () => ({ getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) });
  expect(readLater(kv)).toBe("");
  writeLater(":none", kv);
  expect(readLater(kv)).toBe(":none");
  writeLater("", kv);
  expect(readLater(kv)).toBe("");
});

test("a new conversation begins with the pick while it can answer, else the default, else a model that can", () => {
  const m = (value: string, unavailable?: "signed-out") => ({ value, runtime: value.split("/")[0]!, tier: value.split("/")[1] as "basic", model: value, ...(unavailable ? { unavailable } : {}) });
  const agent = { defaultModel: "claude/intermediate", modelOptions: [m("claude/basic"), m("claude/intermediate"), m("codex/basic"), m("codex/intermediate")] };
  expect(modelToStart(agent, "codex/basic")).toBe("codex/basic");
  expect(modelToStart(agent, null)).toBeNull();
  expect(modelToStart(agent, "gone/basic")).toBeNull();
  // Not known yet, or an older peer that lists nothing: as it was picked.
  expect(modelToStart(undefined, "codex/basic")).toBe("codex/basic");
  const out = { ...agent, modelOptions: [m("claude/basic", "signed-out"), m("claude/intermediate", "signed-out"), m("codex/basic"), m("codex/intermediate")] };
  expect(modelToStart(out, "claude/basic")).toBe("codex/intermediate");
  // What stands in where nobody chose is what the page hands over, as Start.tsx does; one that is gone too gives way.
  expect(modelToStart(out, "codex/basic")).toBe("codex/basic");
  expect(modelToStart(out, "gone/basic")).toBe("codex/intermediate");
  expect(modelToStart({ modelOptions: [m("codex/basic"), m("codex/intermediate")] }, null)).toBe("codex/intermediate");
  expect(modelToStart({ defaultModel: "claude/basic", modelOptions: [m("claude/basic", "signed-out")] }, null)).toBeNull();
});
