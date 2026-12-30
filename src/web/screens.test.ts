import { describe, expect, test } from "bun:test";
import { WIDGET_SIZES as SERVER_SIZES } from "../space/manifest/manifest.ts";
import { BUILTIN_ICONS } from "../space/panel/builtin-icons.ts";
import { translate } from "./messages.ts";
import { WINDOWS, parsePanelPage } from "./panel-link.ts";
import { BUILTIN_PAGES, BUILTINS, HOME, WIDGET_SIZES, addScreen, isBuiltin, matches, move, parseKey, pin, removeScreen, screensOf, seedScreens, unpin } from "./screens.ts";

describe("screens", () => {
  test("a first home screen takes the panel's own tiles and the head of each list", () => {
    const apps = Array.from({ length: 10 }, (_, i) => `a${i}`);
    const [home] = seedScreens(apps, ["x/one", "y/two"], ["w/1"]);
    expect(home?.id).toBe(HOME);
    expect(home?.items).toEqual([...apps.slice(0, 8).map((a) => `app:${a}`), "builtin:store", "builtin:orders", "builtin:develop", "builtin:pages", "builtin:inbox", "builtin:shortcuts", "builtin:terminal", "builtin:desktop", "builtin:settings", "agent:x/one", "agent:y/two", "widget:w/1"]);
  });

  test("pin adds once, unpin removes only from that screen", () => {
    let s = addScreen(seedScreens([], [], []), "Work").screens;
    s = pin(s, HOME, "app:notes");
    s = pin(s, HOME, "app:notes");
    s = pin(s, "s1", "app:notes");
    expect(s[0]?.items.filter((k) => k === "app:notes")).toHaveLength(1);
    expect(screensOf(s, "app:notes")).toEqual([HOME, "s1"]);
    s = unpin(s, HOME, "app:notes");
    expect(screensOf(s, "app:notes")).toEqual(["s1"]);
  });

  test("move reorders a group in place and leaves the other entries where they were", () => {
    const s = [{ id: HOME, name: "", items: ["app:a", "widget:w1", "app:b", "app:c", "widget:w2"] }];
    expect(move(s, HOME, ["app:a", "app:b", "app:c"], 2, 0)[0]?.items).toEqual(["app:c", "widget:w1", "app:a", "app:b", "widget:w2"]);
    expect(move(s, HOME, ["widget:w1", "widget:w2"], 0, 1)[0]?.items).toEqual(["app:a", "widget:w2", "app:b", "app:c", "widget:w1"]);
    expect(move(s, HOME, ["app:a"], 0, 3)).toBe(s);
  });

  test("screens get unique ids and home cannot be removed", () => {
    const { screens, id } = addScreen(seedScreens([], [], []), "");
    expect(id).toBe("s1");
    const second = addScreen(removeScreen(addScreen(screens, "").screens, "s1"), "");
    expect(second.id).toBe("s3");
    expect(second.screens.map((s) => s.id)).toEqual([HOME, "s2", "s3"]);
    expect(removeScreen(second.screens, HOME)).toBe(second.screens);
  });

  test("keys parse back into kind and id; ids may hold a peer prefix", () => {
    expect(parseKey("widget:mac/notes/recent")).toEqual({ kind: "widget", id: "mac/notes/recent" });
    expect(parseKey("nope:x")).toBeNull();
    expect(parseKey("app")).toBeNull();
  });

  test("search needs every word somewhere in the entry", () => {
    expect(matches("todo plan", "AI Todo", "a planner agent")).toBe(true);
    expect(matches("TODO", "ai todo")).toBe(true);
    // macOS stores a name decomposed ("é" as two characters); it is typed composed.
    expect(matches("café 한글", "Café 한글".normalize("NFD"))).toBe(true);
    expect(matches("todo stock", "AI Todo")).toBe(false);
    expect(matches("  ", "anything")).toBe(true);
  });
});
test("the page's widget sizes are the manifest's", () => {
  expect([...WIDGET_SIZES]).toEqual([...SERVER_SIZES]);
});

describe("built-in pages", () => {
  test("every built-in has one entry, in the order of BUILTINS", () => {
    expect(Object.keys(BUILTIN_PAGES)).toEqual([...BUILTINS]);
  });
  test("each names a title and a blurb both languages translate, and a fallback icon", () => {
    for (const b of BUILTINS) {
      const p = BUILTIN_PAGES[b];
      for (const lang of ["en", "zh"] as const) {
        expect(translate(lang, p.title)).not.toBe(p.title);
        expect(translate(lang, p.blurb)).not.toBe(p.blurb);
      }
      expect(p.fallback.length).toBeGreaterThan(0);
    }
  });
  test("the titles differ, so no two tiles or tabs share a name", () => {
    for (const lang of ["en", "zh"] as const) expect(new Set(BUILTINS.map((b) => translate(lang, BUILTIN_PAGES[b].title))).size).toBe(BUILTINS.length);
  });
  test("every built-in has a default icon an icon pack can replace, and nothing else has", () => {
    expect(Object.keys(BUILTIN_ICONS)).toEqual([...BUILTINS]);
  });
  test("every built-in is a window a link or a page can name, and nothing else is", () => {
    expect([...WINDOWS]).toEqual([...BUILTINS]);
    for (const b of BUILTINS) expect(parsePanelPage(`?page=${b}`)).toBe(b);
    expect(isBuiltin("store")).toBe(true);
    expect(isBuiltin("chat")).toBe(false);
    expect(isBuiltin("toString")).toBe(false);
  });
});
