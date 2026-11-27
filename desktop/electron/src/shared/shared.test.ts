import { describe, expect, test } from "bun:test";
import { KEYS, pickLang, t, tableOf } from "./i18n.ts";
import { hotkeyLabel, safeExternalUrl } from "./platform.ts";
import { parseRoute, routeHash } from "./routes.ts";
import { dayGroup, dayGroupLabel, relativeTime, rowTime, whenLabel } from "./time.ts";

const at = (y: number, mo: number, d: number, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
// Thursday 2026-11-26 15:00 local.
const NOW = at(2026, 11, 26, 15, 0);

describe("i18n", () => {
  test("every key has both languages", () => {
    for (const k of KEYS) {
      expect(tableOf("zh")[k]).toBeTruthy();
      expect(tableOf("en")[k]).toBeTruthy();
    }
  });
  test("the OS's first Chinese or English language wins", () => {
    expect(pickLang(["zh-Hans-CN", "en-US"])).toBe("zh");
    expect(pickLang(["en-GB", "zh-CN"])).toBe("en");
    expect(pickLang(["fr-FR", "zh_TW"])).toBe("zh");
    expect(pickLang(["ja-JP"])).toBe("en");
    expect(pickLang([])).toBe("en");
  });
  test("placeholders are filled, unknown ones left", () => {
    expect(t("zh", "time.minutes", { n: 10 })).toBe("10 分钟前");
    expect(t("en", "status.not-found.title", { brand: "AI Space" })).toBe("AI Space isn't running on this computer");
    expect(t("en", "time.minutes")).toBe("{n} min ago");
  });
});

describe("relative time", () => {
  test("as the cards say it", () => {
    expect(relativeTime(NOW - 20_000, NOW, "zh")).toBe("刚刚");
    expect(relativeTime(NOW - 10 * 60_000, NOW, "zh")).toBe("10 分钟前");
    expect(relativeTime(at(2026, 11, 26, 9), NOW, "zh")).toBe("6 小时前");
    expect(relativeTime(at(2026, 11, 25, 23), NOW, "zh")).toBe("昨天");
    expect(relativeTime(at(2026, 11, 22), NOW, "en")).toBe("4 days ago");
    expect(relativeTime(at(2026, 11, 3), NOW, "zh")).toBe("11 月 3 日");
    expect(relativeTime(at(2025, 12, 31), NOW, "en")).toBe("Dec 31, 2025");
    expect(relativeTime(Number.NaN, NOW, "en")).toBe("");
  });
  test("a time yesterday less than an hour ago is still yesterday's", () => {
    const now = at(2026, 11, 26, 0, 10);
    expect(relativeTime(at(2026, 11, 25, 23, 50), now, "zh")).toBe("20 分钟前");
    expect(relativeTime(at(2026, 11, 25, 22, 0), now, "zh")).toBe("昨天");
  });
});

describe("day groups", () => {
  test("today, yesterday, this week, last week, then months", () => {
    expect(dayGroup(at(2026, 11, 26, 1), NOW).kind).toBe("today");
    expect(dayGroup(at(2026, 11, 25), NOW).kind).toBe("yesterday");
    expect(dayGroup(at(2026, 11, 23), NOW).kind).toBe("thisWeek"); // Monday
    expect(dayGroup(at(2026, 11, 22), NOW).kind).toBe("lastWeek"); // Sunday before
    expect(dayGroup(at(2026, 11, 16), NOW).kind).toBe("lastWeek");
    const old = dayGroup(at(2026, 11, 15), NOW);
    expect(old).toMatchObject({ kind: "month", key: "2026-11" });
    expect(dayGroupLabel(old, NOW, "zh")).toBe("11 月");
    expect(dayGroupLabel(dayGroup(at(2025, 3, 2), NOW), NOW, "en")).toBe("March 2025");
  });
  test("row times", () => {
    expect(rowTime(at(2026, 11, 26, 14, 32), NOW, "zh")).toBe("14:32");
    expect(rowTime(at(2026, 11, 20, 18, 20), NOW, "zh")).toBe("周五 18:20");
    expect(rowTime(at(2026, 10, 3, 9), NOW, "en")).toBe("Oct 3");
    expect(whenLabel(at(2026, 11, 26, 21, 40) - 12 * 3600_000, NOW, "zh")).toBe("今天 09:40");
  });
});

describe("routes", () => {
  test("hashes to pages and back", () => {
    expect(parseRoute("")).toEqual({ name: "home" });
    expect(parseRoute("#/all")).toEqual({ name: "all" });
    expect(parseRoute("#/thing/12")).toEqual({ name: "thing", id: 12, from: "home" });
    expect(parseRoute("#/thing/12?from=all")).toEqual({ name: "thing", id: 12, from: "all" });
    expect(parseRoute("#/thing/0")).toEqual({ name: "home" });
    expect(parseRoute("#/thing/abc")).toEqual({ name: "home" });
    expect(parseRoute("#/settings")).toEqual({ name: "settings", section: "general" });
    expect(parseRoute("#/settings/voice")).toEqual({ name: "settings", section: "voice" });
    expect(parseRoute("#/settings/nope")).toEqual({ name: "settings", section: "general" });
    expect(parseRoute("#/nowhere/else")).toEqual({ name: "home" });
    for (const h of ["#/", "#/all", "#/thing/3", "#/thing/3?from=all", "#/apps", "#/scheduled", "#/settings", "#/settings/device"]) expect(routeHash(parseRoute(h))).toBe(h);
  });
});

describe("platform", () => {
  test("only http(s) and mailto leave for the browser", () => {
    expect(safeExternalUrl("https://www.12306.cn/x?y=1")).toBe("https://www.12306.cn/x?y=1");
    expect(safeExternalUrl("mailto:a@b.c")).toBe("mailto:a@b.c");
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("file:///etc/passwd")).toBeNull();
    expect(safeExternalUrl("https://user:pw@evil.example")).toBeNull();
    expect(safeExternalUrl("not a url")).toBeNull();
    expect(safeExternalUrl(42)).toBeNull();
  });
  test("the hotkey label", () => {
    expect(hotkeyLabel("darwin")).toBe("⌥ Space");
    expect(hotkeyLabel("win32")).toBe("Alt Space");
  });
});
