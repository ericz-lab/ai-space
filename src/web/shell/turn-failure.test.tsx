import { expect, test } from "bun:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { KEY_REFUSED } from "../../space/model/failure.ts";
import { type GatewayChoices, gatewayPick } from "../../space/runtimes/gateway-models.ts";
import { localTime } from "../format.ts";
import { LangContext } from "../i18n.ts";
import { ShellContext, type ShellApi } from "./context.ts";
import TurnFailure from "./TurnFailure.tsx";
import { errorSaid, failureWords, repeatsError, sourceOf } from "./failure-words.ts";

const gateway: GatewayChoices = { models: ["deepseek/chat", "kimi/k3"].map((model) => ({ value: gatewayPick(model), model, vendor: model.startsWith("d") ? "DeepSeek" : "Kimi" })) };
const claude = sourceOf("claude/advanced", gateway);
const deepseek = sourceOf(gatewayPick("deepseek/chat"), gateway);

test("whose model it was: the CLI's account, the gateway's vendor, or the vendor the turn itself ran on", () => {
  expect(claude).toEqual({ name: "Claude", gateway: false });
  expect(sourceOf("codex-2/basic", gateway)).toEqual({ name: "ChatGPT", gateway: false });
  expect(sourceOf("mine/basic", undefined)).toEqual({ name: "mine", gateway: false });
  expect(deepseek).toEqual({ name: "DeepSeek", gateway: true });
  expect(sourceOf(gatewayPick("deepseek/chat"), gateway, "kimi/k3").name).toBe("Kimi");
  // A model that has left the gateway is known by its provider.
  expect(sourceOf(gatewayPick("gone/x"), gateway)).toEqual({ name: "gone", gateway: true });
  expect(sourceOf("", undefined)).toEqual({ name: "", gateway: false });
});

test("each cause has its words and the one thing that helps", () => {
  const act = (error: string, source = claude) => failureWords(error, source).act;
  expect(act("Not logged in · Please run /login")).toBe("sign-in");
  // Claude Code runs the gateway's models, and speaks of its own sign-in when a vendor refuses the key.
  expect(failureWords("Not logged in · Please run /login", deepseek)).toMatchObject({ says: "talk.fail.key", act: "key" });
  expect(act(`API Error: 400 deepseek/chat: ${KEY_REFUSED} (API 401: invalid)`, deepseek)).toBe("key");
  expect(act("API Error: 402 Insufficient Balance", deepseek)).toBe("model");
  expect(act("You've hit your weekly limit")).toBe("model");
  expect(act("429 Too Many Requests")).toBe("retry");
  expect(act("fetch failed")).toBe("retry");
  expect(act("exit code 1")).toBe("retry");
  const back = Date.now() + 3_600_000;
  expect(failureWords(`Claude AI usage limit reached|${Math.floor(back / 1000)}`, claude)).toMatchObject({ says: "talk.fail.quotaUntil", act: "model" });
});

test("an answer that is only the error is one", () => {
  expect(repeatsError("API Error: 402 Insufficient Balance\n", "API Error: 402 Insufficient Balance")).toBe(true);
  expect(repeatsError("It says API Error: 402", "API Error: 402")).toBe(false);
  expect(repeatsError("", "")).toBe(false);
  // What an earlier turn left in the transcript.
  expect(errorSaid("API Error: 402 Insufficient Balance\n")).toBe("API Error: 402 Insufficient Balance");
  expect(errorSaid("Not logged in · Please run /login")).not.toBe("");
  expect(errorSaid("The log says: API Error: 402")).toBe("");
});

const shell: ShellApi = { route: { at: "start" }, go: () => {}, apps: [], agents: [], conversations: [], machines: [], dashboards: [], rail: [], setRail: async () => {}, reload: () => {}, openTab: () => {}, appUrl: () => undefined };
const words = (error: string, over: Partial<Parameters<typeof TurnFailure>[0]> = {}) =>
  renderToStaticMarkup(h(LangContext.Provider, { value: "zh" }, h(ShellContext.Provider, { value: shell }, h(TurnFailure, { error, source: claude, machine: null, acts: { onModel: () => {}, onRetry: () => {} }, ...over })))).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

test("told once, with the original folded; an earlier turn has no button, a peer's names the machine", () => {
  const error = "Not logged in · Please run /login";
  expect(words(error)).toBe(`Claude 的登录已失效，这条没有做完。 重新登录 再试一次 查看原始信息 ${error}`);
  expect(words(error, { acts: undefined })).toBe(`Claude 的登录已失效，这条没有做完。 查看原始信息 ${error}`);
  expect(words(error, { machine: "study" })).toBe(`Claude 的登录已失效，这条没有做完。 请在「study」上重新登录。 再试一次 查看原始信息 ${error}`);
  expect(words("fetch failed")).toBe("连不上 Claude，请检查网络。 再试一次 查看原始信息 fetch failed");
  expect(words("")).toBe("出了点问题，这条没有做完。 再试一次");
});

test("a time is said with its day when that is not today", () => {
  const noon = new Date(2026, 11, 26, 12).getTime();
  expect(localTime(noon + 3 * 3_600_000, "zh", noon)).toBe("15:00");
  expect(localTime(noon + 27 * 3_600_000, "zh", noon)).toContain("12月27日");
});
