import { afterEach, describe, expect, test } from "bun:test";
import { browserZone, dateTime, fmtDuration, fmtTokens, fmtTokensShort, relTime, scheduleText, shortAgo, untilTime } from "./format.ts";

describe("browserZone", () => {
  const real = Intl.DateTimeFormat;
  afterEach(() => {
    Intl.DateTimeFormat = real;
  });

  test("the runtime's IANA zone", () => {
    expect(browserZone()).toBe(real().resolvedOptions().timeZone || "UTC");
  });

  test("UTC when the runtime names no zone or throws", () => {
    Intl.DateTimeFormat = (() => ({ resolvedOptions: () => ({ timeZone: "" }) })) as unknown as typeof Intl.DateTimeFormat;
    expect(browserZone()).toBe("UTC");
    Intl.DateTimeFormat = (() => {
      throw new RangeError("no ICU");
    }) as unknown as typeof Intl.DateTimeFormat;
    expect(browserZone()).toBe("UTC");
  });
});

describe("time helpers take the language", () => {
  test("durations", () => {
    expect(fmtDuration(500)).toBe("500 ms");
    expect(fmtDuration(42_000)).toBe("42s");
    expect(fmtDuration(90_000)).toBe("1m 30s");
    expect(fmtDuration(185_000)).toBe("3m 5s");
    expect(fmtDuration(3_720_000)).toBe("1h 2m");
    expect(fmtDuration(90_000, "zh")).toBe("1 分 30 秒");
    expect(fmtDuration(185_000, "zh")).toBe("3 分 5 秒");
    expect(fmtDuration(3 * 3_600_000, "zh")).toBe("3 小时");
    expect(fmtDuration(25 * 3_600_000, "zh")).toBe("1 天 1 小时");
  });

  test("relative and forward times", () => {
    const now = Date.now();
    expect(relTime(now)).toBe("just now");
    expect(relTime(now - 5 * 60_000, "zh")).toBe("5 分钟前");
    expect(relTime(now - 2 * 3_600_000, "zh")).toBe("2 小时前");
    expect(relTime(now - 3 * 86_400_000)).toBe("3 d ago");
    expect(relTime("not a date")).toBe("");
    expect(untilTime(new Date(now + 10_000).toISOString(), "zh")).toBe("现在");
    expect(untilTime(new Date(now + 5 * 60_000).toISOString(), "zh")).toBe("5 分钟后");
    expect(untilTime(new Date(now + 5 * 60_000).toISOString())).toBe("in 5 min");
  });

  test("a row's short time: whole units, then the date after a week", () => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    expect(shortAgo("2026-12-07T11:59:40Z", "en", now)).toBe("now");
    expect(shortAgo("2026-12-07T11:55:00Z", "en", now)).toBe("5m");
    expect(shortAgo("2026-12-07T09:00:00Z", "zh", now)).toBe("3 小时");
    expect(shortAgo("2026-12-05T12:00:00Z", "en", now)).toBe("2d");
    expect(shortAgo("2026-11-20T12:00:00Z", "en", now)).toMatch(/^Nov (19|20|21)$/);
    expect(shortAgo("bad", "en", now)).toBe("");
  });

  test("a date and time in the panel's locale", () => {
    const iso = "2030-01-02T03:04:00Z";
    expect(dateTime(iso)).toBe(new Date(iso).toLocaleString("en"));
    expect(dateTime(iso, "zh")).toBe(new Date(iso).toLocaleString("zh-CN"));
  });

  test("schedules", () => {
    expect(scheduleText({ kind: "manual" })).toBe("no schedule");
    expect(scheduleText({ kind: "every", everyMs: 30 * 60_000 })).toBe("every 30m");
    expect(scheduleText({ kind: "every", everyMs: 30 * 60_000 }, "zh")).toBe("每 30 分");
    expect(scheduleText({ kind: "cron", expr: "0 9 * * *", tz: "Europe/Paris" }, "zh")).toBe("0 9 * * * (Europe/Paris)");
    expect(scheduleText({ kind: "at", at: "2030-01-01T00:00:00Z" }, "zh")).toMatch(/运行一次$/);
  });
});

describe("token counts", () => {
  test("a usage figure: capital unit, more digits, a dash when missing", () => {
    expect(fmtTokens(undefined)).toBe("–");
    expect(fmtTokens(950)).toBe("950");
    expect(fmtTokens(1234)).toBe("1.2K");
    expect(fmtTokens(42_400)).toBe("42K");
    expect(fmtTokens(2_000_000)).toBe("2.00M");
    expect(fmtTokens(2_689_400_000)).toBe("2.69B");
    // Just below a unit, the rounded figure takes the next one.
    expect([9_949, 9_999, 999_499, 999_950, 9_999_999, 999_949_999, 999_999_999].map(fmtTokens)).toEqual(["9.9K", "10K", "999K", "1.00M", "10.0M", "999.9M", "1.00B"]);
    expect([9_999, 999_499, 999_950].map(fmtTokensShort)).toEqual(["10k", "999k", "1.0M"]);
  });

  test("a transcript's count: short, lower-case k", () => {
    expect([fmtTokensShort(950), fmtTokensShort(1250), fmtTokensShort(42_400), fmtTokensShort(1_200_000)]).toEqual(["950", "1.3k", "42k", "1.2M"]);
  });
});
