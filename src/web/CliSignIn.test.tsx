import { expect, test } from "bun:test";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CliLogin } from "../space/runtimes/login.ts";
import CliSignIn, { SignInRefused } from "./CliSignIn.tsx";
import { followed } from "./cli-follow.ts";
import { LangContext } from "./i18n.ts";

const nothing = async () => {};
const page = (what: ReactElement) => renderToStaticMarkup(h(LangContext.Provider, { value: "zh" }, what));
const html = (login: CliLogin, over: { error?: string; there?: string } = {}) =>
  page(h(CliSignIn, { now: { logins: [login], failed: over.error ? { kind: login.kind, error: over.error } : null, start: nothing, code: nothing, cancel: nothing }, login, there: over.there ?? "" }));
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
});

test("where the page may not begin one, it says why and gives the command", () => {
  const no = words(page(h(SignInRefused, { failed: { kind: "codex-cli", error: "unauthorized" } })));
  expect(no).toContain("SPACE_AUTH=builtin");
  expect(no).toContain("codex login");
  expect(no).not.toContain("unauthorized");
  expect(words(page(h(SignInRefused, { failed: { kind: "codex-cli", error: "it was not found" } })))).toBe("it was not found");
});

test("two sign-ins are followed side by side, each to its own end", () => {
  // Codex was begun on another device; an old failure that nobody here saw is left alone.
  expect(followed([claude], [claude, codex])).toEqual({ steps: [claude, codex], done: [] });
  expect(followed([], [{ ...codex, state: "failed" }, claude])).toEqual({ steps: [claude], done: [] });
  expect(followed([claude, codex], [{ ...claude, state: "done" }, { ...codex, state: "failed" }])).toMatchObject({ steps: [{ kind: "codex-cli", state: "failed" }], done: [{ kind: "claude-code" }] });
  // Given up on another page.
  expect(followed([claude, codex], [codex])).toEqual({ steps: [codex], done: [] });
});
