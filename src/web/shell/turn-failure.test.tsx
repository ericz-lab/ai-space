import { expect, test } from "bun:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { RunSource } from "../../space/agents/run-source.ts";
import { KEY_REFUSED } from "../../space/model/failure.ts";
import { type GatewayChoices, gatewayPick } from "../../space/runtimes/gateway-models.ts";
import { localTime } from "../format.ts";
import { LangContext } from "../i18n.ts";
import { ShellContext, type ShellApi } from "./context.ts";
import TurnFailure from "./TurnFailure.tsx";
import { errorSaid, failureWords, repeatsError, sourceOf } from "./failure-words.ts";

const gateway: GatewayChoices = { models: ["deepseek/chat", "kimi/k3"].map((model) => ({ value: gatewayPick(model), model, vendor: model.startsWith("d") ? "DeepSeek" : "Kimi" })) };
const claude: RunSource = { by: "account", name: "Claude" };
const deepseek: RunSource = { by: "gateway", name: "DeepSeek" };

test("whose account it was: what the run recorded, or the gateway's vendor the turn names; else nobody", () => {
  expect(sourceOf(claude, "claude-opus-5", gateway)).toEqual(claude);
  expect(sourceOf(deepseek, undefined, gateway)).toEqual(deepseek);
  // An older turn, read back from its transcript.
  expect(sourceOf(undefined, "kimi/k3", gateway)).toEqual({ by: "gateway", name: "Kimi" });
  expect(sourceOf(undefined, "claude-opus-5", gateway)).toBeUndefined();
  // A group: the vendor that answered in the end.
  expect(sourceOf({ by: "gateway" }, "kimi/k3", gateway)).toEqual({ by: "gateway", name: "Kimi" });
  expect(sourceOf({ by: "gateway" }, undefined, undefined)).toEqual({ by: "gateway" });
});

test("each cause has its words and the one thing that helps", () => {
  const act = (error: string, source: RunSource | undefined = claude) => failureWords(error, source).act;
  expect(act("Not logged in · Please run /login")).toBe("sign-in");
  // Not known whose: neither a sign-in nor a vendor is blamed.
  expect(failureWords("Not logged in · Please run /login", undefined)).toMatchObject({ says: "talk.fail.auth", act: "model" });
  expect(failureWords(`API Error: 400 a/x: ${KEY_REFUSED} (API 401: invalid)`, undefined)).toMatchObject({ says: "talk.fail.key", act: "key" });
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

test("a conversation that no longer fits: a larger model or a new one, never just the same again", () => {
  for (const e of [
    "Prompt is too long",
    "API Error: 400 prompt is too long: 214000 tokens > 200000 maximum",
    "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.",
    "context_length_exceeded",
    "input length and `max_tokens` exceed context limit: 190000 + 21333 > 200000",
  ]) expect(failureWords(e, claude)).toMatchObject({ says: "talk.fail.tooLong", act: "model" });
  expect(failureWords("the conversation could not be compacted: Conversation too long to summarize", claude)).toMatchObject({ says: "talk.fail.compact", act: "model" });
  expect(failureWords("the conversation could not be compacted", claude)).toMatchObject({ says: "talk.fail.compact", act: "model" });
  expect(failureWords("the conversation could not be compacted: Not enough messages to compact.", claude).says).toBe("talk.fail.compactEarly");
  // One that failed for another reason says that one.
  expect(failureWords("the conversation could not be compacted: API Error: 402 Insufficient Balance", claude).says).toBe("talk.fail.credit");
  expect(failureWords("the request took too long", claude).says).toBe("talk.fail.other");
  expect(errorSaid("Prompt is too long")).not.toBe("");
  expect(words("Prompt is too long")).toBe("这个对话太长，模型装不下了。换一个上下文更大的模型，或者开始一个新对话。 换一个模型 再试一次 查看原始信息 Prompt is too long");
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
  expect(words(error, { source: undefined })).toBe(`模型没有接受所用的登录或密钥，这条没有做完。 换一个模型 再试一次 查看原始信息 ${error}`);
  expect(words("API Error: 402 Insufficient Balance", { source: undefined })).toStartWith("模型 的余额用完了");
  expect(words("")).toBe("出了点问题，这条没有做完。 再试一次");
});

test("a time is said with its day when that is not today", () => {
  const noon = new Date(2026, 11, 26, 12).getTime();
  expect(localTime(noon + 3 * 3_600_000, "zh", noon)).toBe("15:00");
  expect(localTime(noon + 27 * 3_600_000, "zh", noon)).toContain("12月27日");
});
