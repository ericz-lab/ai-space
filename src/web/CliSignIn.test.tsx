import { expect, test } from "bun:test";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CliLogin } from "../space/runtimes/login.ts";
import CliSignIn from "./CliSignIn.tsx";
import { LangContext } from "./i18n.ts";

const nothing = async () => {};
const html = (login: CliLogin | null, over: { error?: string; there?: string } = {}) =>
  renderToStaticMarkup(h(LangContext.Provider, { value: "zh" }, h(CliSignIn, { now: { login, error: over.error ?? "", start: nothing, code: nothing, cancel: nothing }, there: over.there ?? "" }) as ReactElement));
const words = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const claude: CliLogin = { kind: "claude-code", state: "waiting", here: true, url: "https://claude.ai/oauth/authorize?a=1", takesCode: true };
const codex: CliLogin = { kind: "codex-cli", state: "waiting", here: false, url: "https://auth.openai.com/codex/device", code: "OO9E-T9FE3" };

test("at the computer itself: the page is open, and nothing is to be typed", () => {
  expect(words(html(claude))).toBe("请在刚打开的浏览器页面里完成登录 登录成功后这里会自动继续。 没有打开？点这里打开 取消");
  expect(html(claude)).not.toContain("<input");
  expect(words(html({ ...codex, here: true, code: undefined }))).toContain("改用一次性代码");
});

test("from another computer: Claude's page gives a code to bring back, Codex's takes one", () => {
  const c = html({ ...claude, here: false });
  expect(words(c)).toBe("打开登录页 登录后页面会给出一段代码，把它贴到这里。 打开登录页 取消 继续");
  expect(c).toContain('href="https://claude.ai/oauth/authorize?a=1" target="_blank" rel="noreferrer"');
  expect(words(html(codex))).toBe("打开登录页，输入这个代码 OO9E-T9FE3 复制 代码 15 分钟内有效，不要给别人。 打开登录页 取消");
  expect(words(html({ ...claude, here: false, problem: "code-incomplete" }))).toContain("代码不完整");
});

test("what failed says why, and how to do it in a terminal, on the right computer", () => {
  expect(words(html({ kind: "codex-cli", state: "failed", here: false, problem: "network" }, { there: "书房" }))).toBe("登录没有完成 连不上服务商。请检查运行 AI Space 的那台电脑的网络或代理。 也可以在「书房」的终端里运行： codex login 复制 再试一次 取消");
  expect(words(html({ kind: "claude-code", state: "failed", here: true, problem: "other", said: "Odd" }))).toContain("它说：Odd");
  expect(html(null)).toBe("");
  expect(words(html(null, { error: "unauthorized" }))).toBe("unauthorized");
});
