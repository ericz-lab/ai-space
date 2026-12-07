import { expect, test } from "bun:test";
import { BOOT_KEY, LANG_APPLIED_KEY, LANG_KEY, panelLang, STORAGE_KEY, savedMode, SWIPE_PX, swipeTracker, writeLang, writeMode } from "./host-rules.ts";

const kv = (init: Record<string, string> = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
};

test("the panel's saved mode, system when nothing or nonsense is saved", () => {
  expect(savedMode(kv())).toBe("system");
  expect(savedMode(kv({ [STORAGE_KEY]: "{" }))).toBe("system");
  expect(savedMode(kv({ [STORAGE_KEY]: JSON.stringify({ mode: "sepia" }) }))).toBe("system");
  expect(savedMode(kv({ [STORAGE_KEY]: JSON.stringify({ version: 1, mode: "dark" }) }))).toBe("dark");
});

test("a mode written keeps the rest of the panel's appearance and its boot record", () => {
  const s = kv({ [STORAGE_KEY]: JSON.stringify({ version: 1, mode: "light", presetId: "warm", overrides: { light: {}, dark: {} } }), [BOOT_KEY]: JSON.stringify({ mode: "light", light: { "--bg": "#fff" }, dark: { "--bg": "#000" } }) });
  expect(writeMode(s, "dark")).toBe(true);
  expect(JSON.parse(s.m.get(STORAGE_KEY)!)).toEqual({ version: 1, mode: "dark", presetId: "warm", overrides: { light: {}, dark: {} } });
  expect(JSON.parse(s.m.get(BOOT_KEY)!)).toEqual({ mode: "dark", light: { "--bg": "#fff" }, dark: { "--bg": "#000" } });
  // The same mode again, or nothing saved: nothing to change (the panel follows the system's scheme).
  expect(writeMode(s, "dark")).toBe(false);
  const empty = kv();
  expect(writeMode(empty, "light")).toBe(false);
  expect(empty.m.size).toBe(0);
});

test("the panel's language is its saved one, then its root's, and unknown before it starts", () => {
  // Not "en": the client would take it as the person's choice.
  expect(panelLang(kv(), "")).toBeNull();
  expect(panelLang(kv({ [LANG_KEY]: "fr" }), "")).toBeNull();
  expect(panelLang(kv(), "zh-CN")).toBe("zh");
  expect(panelLang(kv(), "en")).toBe("en");
  // The root's follows the saved one only after a render, so a stale one never wins.
  expect(panelLang(kv({ [LANG_KEY]: "zh" }), "")).toBe("zh");
  expect(panelLang(kv({ [LANG_KEY]: "zh" }), "en")).toBe("zh");
});

test("the panel's page names no language of its own", async () => {
  expect(await Bun.file(new URL("./panel.html", import.meta.url)).text()).not.toMatch(/<html[^>]*\slang=/);
});

test("the panel's page draws no scrollbars", async () => {
  const html = await Bun.file(new URL("./panel.html", import.meta.url)).text();
  expect(html).toContain("html, html * { scrollbar-width: none !important; }");
  expect(html).toContain("::-webkit-scrollbar { display: none !important; }");
});

test("the client's language is saved as the panel's and as taken", () => {
  const s = kv({ [LANG_KEY]: "en", [LANG_APPLIED_KEY]: "zh" });
  expect(writeLang(s, "zh")).toBe(true);
  expect(Object.fromEntries(s.m)).toEqual({ [LANG_KEY]: "zh", [LANG_APPLIED_KEY]: "zh" });
  // Picked in this panel: already its own, still recorded as taken.
  const own = kv({ [LANG_KEY]: "zh", [LANG_APPLIED_KEY]: "en" });
  expect(writeLang(own, "zh")).toBe(false);
  expect(own.m.get(LANG_APPLIED_KEY)).toBe("zh");
});

test("one sideways swipe turns one page, its momentum none, a vertical scroll none", () => {
  const turns: number[] = [];
  const t = swipeTracker((d) => turns.push(d), 200);
  // Fingers to the left: positive deltas, the next page, once for the whole gesture.
  for (let i = 0; i < 20; i++) t(20, 1, i * 16);
  expect(turns).toEqual([1]);
  // After a pause, fingers to the right: the previous page.
  for (let i = 0; i < 20; i++) t(-20, 0, 1000 + i * 16);
  expect(turns).toEqual([1, -1]);
  // Mostly vertical: none.
  for (let i = 0; i < 20; i++) t(10, 30, 2000 + i * 16);
  // Too short: none.
  t(SWIPE_PX - 1, 0, 3000);
  expect(turns).toEqual([1, -1]);
});

test("a swipe that starts during the last one's momentum turns a page too", () => {
  const turns: number[] = [];
  const t = swipeTracker((d) => turns.push(d));
  // No pause between the events: only the start tells the swipes apart.
  let at = 1000;
  const swipe = (dx: number) => {
    t(0, 0, at, true);
    for (let i = 0; i < 30; i++) t(dx, 0, (at += 16));
  };
  swipe(20);
  swipe(20);
  swipe(20);
  swipe(-20);
  expect(turns).toEqual([1, 1, 1, -1]);
});
