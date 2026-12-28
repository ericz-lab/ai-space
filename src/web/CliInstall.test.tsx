import { expect, test } from "bun:test";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CliInstall as Install } from "../space/runtimes/install.ts";
import CliInstall, { InstallRefused } from "./CliInstall.tsx";
import { LangContext } from "./i18n.ts";

const nothing = async () => {};
const page = (what: ReactElement) => renderToStaticMarkup(h(LangContext.Provider, { value: "zh" }, what));
const html = (install: Install) => page(h(CliInstall, { now: { installs: [install], failed: null, start: nothing, cancel: nothing }, install }));
const words = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

test("how it goes, what it does to the computer, and a way to stop it", () => {
  expect(words(html({ kind: "claude-code", state: "downloading" }))).toBe("正在下载 Claude Code… 用的是官方安装程序，装在你的用户目录里，一般需要一两分钟。它可能会把这个目录加进终端的 PATH。 取消");
  expect(words(html({ kind: "codex-cli", state: "installing" }))).toStartWith("正在安装 Codex…");
  expect(html({ kind: "codex-cli", state: "checking" })).not.toContain("<button");
});

test("a failure says why, and offers it again or by hand", () => {
  const f = html({ kind: "codex-cli", state: "failed", problem: "region" });
  expect(words(f)).toBe("Codex 没有装上 官方在那台电脑所在的地区不提供下载。 再试一次 手动安装 取消");
  expect(f).toContain('href="https://developers.openai.com/codex/cli"');
  expect(words(html({ kind: "claude-code", state: "failed", problem: "other", said: "Odd" }))).toContain("它说：Odd");
});

test("where the page may not install, it says why and links the maker's page", () => {
  const no = page(h(InstallRefused, { failed: { kind: "claude-code", error: "unauthorized" } }));
  expect(words(no)).toContain("SPACE_AUTH=builtin");
  expect(words(no)).not.toContain("unauthorized");
  expect(no).toContain('href="https://code.claude.com/docs/en/setup"');
  expect(words(page(h(InstallRefused, { failed: { kind: "claude-code", error: "it is on this machine already" } })))).toBe("it is on this machine already");
});
