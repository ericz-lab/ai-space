import { afterEach, describe, expect, test } from "bun:test";
import { LANGS, MESSAGES, STORAGE_KEY, detectLang, localized, localizedIn, manifestTags, searchKeyText, searchText, translate, withLang } from "./i18n.ts";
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

describe("manifest text in a language the panel has no dictionary for", () => {
  const app = { title: "Notes", i18n: { fr: { title: "Carnet" }, zh: { title: "笔记" } } };
  const title = (lang: "en" | "zh", pinned: boolean, browser: string[], x: typeof app | { title: string; i18n?: Record<string, { title?: string }> } = app) => localizedIn(manifestTags(lang, pinned, browser), x).title;

  test("an unpinned panel looks manifest text up by the browser's tags, up to the first the panel knows", () => {
    expect(manifestTags("en", false, ["fr-FR", "de"])).toEqual(["fr-FR", "de", "en"]);
    expect(manifestTags("zh", false, ["fr", "zh-CN", "en"])).toEqual(["fr", "zh-CN"]);
    expect(manifestTags("en", false, ["en-GB", "fr"])).toEqual(["en-GB"]);
    expect(title("en", false, ["fr"])).toBe("Carnet");
    expect(title("en", false, ["fr-CA"])).toBe("Carnet");
    expect(title("en", false, ["de"])).toBe("Notes");
  });

  test("a browser set to [fr, zh]: the fr entry, else the zh entry, else the plain field", () => {
    expect(title("zh", false, ["fr", "zh"])).toBe("Carnet");
    expect(title("zh", false, ["fr", "zh"], { title: "Notes", i18n: { zh: { title: "笔记" } } })).toBe("笔记");
    expect(title("zh", false, ["fr", "zh"], { title: "Notes" })).toBe("Notes");
    // A tag after the first known one is not reached.
    expect(title("en", false, ["en", "fr"])).toBe("Notes");
  });

  test("a pinned language is the only one, whatever the browser says", () => {
    expect(manifestTags("en", true, ["fr"])).toEqual(["en"]);
    expect(title("en", true, ["fr"])).toBe("Notes");
    expect(title("zh", true, ["fr"])).toBe("笔记");
    // A panel language the browser's tags do not lead to is treated the same way.
    expect(manifestTags("zh", false, ["fr"])).toEqual(["zh"]);
  });

  test("an exact tag wins over its primary tag, and the primary tag over its other subtags", () => {
    const x = { title: "Notes", i18n: { "fr-CA": { title: "Cahier" }, "fr-BE": { title: "Bloc" }, fr: { title: "Carnet" } } };
    expect(title("en", false, ["fr-CA"], x)).toBe("Cahier");
    expect(title("en", false, ["fr-CH"], x)).toBe("Carnet");
    expect(title("en", false, ["fr-CH"], { title: "Notes", i18n: { "fr-BE": { title: "Bloc" } } })).toBe("Bloc");
  });

  describe("localized reads the browser and the saved preference", () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const setNavigator = (value: unknown) => Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
    const setStorage = (data: Record<string, string>) => Object.defineProperty(globalThis, "localStorage", {
      configurable: true, writable: true,
      value: { getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => void (data[k] = v), removeItem: (k: string) => void delete data[k] },
    });
    afterEach(() => {
      if (saved) Object.defineProperty(globalThis, "navigator", saved); else delete (globalThis as { navigator?: unknown }).navigator;
      if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage); else delete (globalThis as { localStorage?: unknown }).localStorage;
    });

    test("a French browser gets i18n.fr; pinning a language in Settings takes effect at once", () => {
      setNavigator({ languages: ["fr-CA", "en-US"], language: "fr-CA" });
      const data: Record<string, string> = {};
      setStorage(data);
      expect(localized("en", app)).toEqual({ title: "Carnet" });
      data[STORAGE_KEY] = "en";
      expect(localized("en", app)).toEqual({ title: "Notes" });
      data[STORAGE_KEY] = "zh";
      expect(localized("zh", app)).toEqual({ title: "笔记" });
    });

    test("without a navigator or localStorage, only the panel's language", () => {
      delete (globalThis as { navigator?: unknown }).navigator;
      delete (globalThis as { localStorage?: unknown }).localStorage;
      expect(localized("en", app)).toEqual({ title: "Notes" });
      expect(localized("zh", app)).toEqual({ title: "笔记" });
    });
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
