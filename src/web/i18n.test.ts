import { describe, expect, test } from "bun:test";
import { LANGS, MESSAGES, detectLang, localized, searchKeyText, searchText, translate, withLang } from "./i18n.ts";
import { matches } from "./screens.ts";

describe("dictionaries", () => {
  test("every language has every key of English and no empty text", () => {
    const keys = Object.keys(MESSAGES.en).sort();
    for (const { code } of LANGS) {
      expect(Object.keys(MESSAGES[code]).sort()).toEqual(keys);
      for (const [k, v] of Object.entries(MESSAGES[code])) expect(v.trim(), `${code}: ${k}`).not.toBe("");
    }
  });

  test("placeholders match between languages", () => {
    const holes = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
    for (const [k, en] of Object.entries(MESSAGES.en)) expect(holes(MESSAGES.zh[k as keyof typeof MESSAGES.en]), k).toEqual(holes(en));
  });
});

describe("translate", () => {
  test("fills placeholders and leaves unknown ones visible", () => {
    expect(translate("en", "settings.snapshot", { time: "3 min ago" })).toBe("snapshot 3 min ago");
    expect(translate("zh", "uninstall.stopService", { port: 8710 })).toBe("停止它的服务（端口 8710）。");
    expect(translate("en", "tasks.summary", { active: 2 })).toBe("2 of {total} active");
  });
});

describe("detectLang", () => {
  test("matches on the primary tag, in order, and falls back to English", () => {
    expect(detectLang(["zh-CN", "en-US"])).toBe("zh");
    expect(detectLang(["fr-FR", "zh-Hant-TW"])).toBe("zh");
    expect(detectLang(["en-GB"])).toBe("en");
    expect(detectLang(["fr", "de"])).toBe("en");
    expect(detectLang([])).toBe("en");
  });
});

describe("localized", () => {
  const app = { title: "Notes", description: "Personal notes.", i18n: { "zh-Hant": { title: "筆記" }, zh: { title: "笔记" } } };
  test("prefers the exact tag, then the primary tag, then the plain field", () => {
    expect(localized("zh", app)).toEqual({ title: "笔记", description: "Personal notes." });
    expect(localized("zh", { title: "Notes", i18n: { "zh-Hant": { title: "筆記", description: "個人筆記。" } } })).toEqual({ title: "筆記", description: "個人筆記。" });
    expect(localized("en", app)).toEqual({ title: "Notes", description: "Personal notes." });
    expect(localized("zh", { title: "Plain" })).toEqual({ title: "Plain" });
  });
});

describe("searchText", () => {
  const app = { id: "ai-todo", title: "Todo", description: "A todo list with one AI entry.", i18n: { zh: { title: "AI 待办", description: "一个 AI 入口的待办清单。" } } };
  const find = (q: string) => matches(q, searchText(app), app.id);
  test("an entry is found by its English title, its Chinese title and its id, in any panel language", () => {
    expect(searchText(app)).toBe("Todo A todo list with one AI entry. AI 待办 一个 AI 入口的待办清单。");
    expect(find("todo")).toBe(true);
    expect(find("待办")).toBe(true);
    expect(find("ai-todo")).toBe(true);
    expect(find("清单 list")).toBe(true);
    expect(find("notes")).toBe(false);
  });
  test("an entry without translations or a description is its plain title; repeats are dropped", () => {
    expect(searchText({ title: "Vault" })).toBe("Vault");
    expect(searchText({ title: "AI Usage", i18n: { zh: { title: "AI 用量" }, "zh-Hant": { title: "AI 用量" } } })).toBe("AI Usage AI 用量");
  });
  test("the panel's own entries carry their name in every language", () => {
    expect(searchKeyText("inbox.title")).toBe("Inbox 收件箱");
    expect(matches("终端", searchKeyText("term.title", "term.blurb"))).toBe(true);
    expect(matches("terminal", searchKeyText("term.title", "term.blurb"))).toBe(true);
  });
});

describe("withLang", () => {
  test("fills the placeholder, raw or percent-encoded, and leaves other urls alone", () => {
    expect(withLang("https://a.example.com/?lang={lang}", "zh")).toBe("https://a.example.com/?lang=zh");
    expect(withLang("https://a.example.com/%7Blang%7D/", "en")).toBe("https://a.example.com/en/");
    expect(withLang("https://a.example.com/", "zh")).toBe("https://a.example.com/");
  });
});
