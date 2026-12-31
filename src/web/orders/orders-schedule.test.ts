import { expect, test } from "bun:test";
import { chooseTellDone, draftBody, draftOf, draftSchedule, instantToLocal, localToInstant, presetToSchedule, scheduleToPreset, scheduleWords, tellsDone, tomorrowAtNine } from "./orders-schedule.ts";

// docs/time.md: a time the person says is local to their zone; the server keeps instants (UTC) and zoned crons.

test("a local time in a zone becomes the right instant, across a change of summer time", () => {
  expect(localToInstant("2026-12-08T09:00", "Asia/Seoul")).toBe("2026-12-08T00:00:00.000Z");
  expect(localToInstant("2026-07-01T09:00", "America/New_York")).toBe("2026-07-01T13:00:00.000Z");
  expect(localToInstant("2026-12-01T09:00", "America/New_York")).toBe("2026-12-01T14:00:00.000Z");
  expect(localToInstant("2026-03-08T12:00", "America/New_York")).toBe("2026-03-08T16:00:00.000Z");
  expect(instantToLocal("2026-12-08T00:00:00.000Z", "Asia/Seoul")).toBe("2026-12-08T09:00");
  expect(() => localToInstant("2026-02-30T09:00", "UTC")).toThrow();
  expect(() => localToInstant("tomorrow", "UTC")).toThrow();
});

test("the presets become the schedules the server takes, and back", () => {
  const z = "Asia/Seoul";
  expect(presetToSchedule({ kind: "daily", time: "07:30" }, z)).toEqual({ kind: "cron", expr: "30 7 * * *", tz: z });
  expect(presetToSchedule({ kind: "weekdays", time: "09:00" }, z)).toEqual({ kind: "cron", expr: "0 9 * * 1-5", tz: z });
  expect(presetToSchedule({ kind: "weekly", day: 5, time: "17:00" }, z)).toEqual({ kind: "cron", expr: "0 17 * * 5", tz: z });
  expect(presetToSchedule({ kind: "hours", n: 2 }, z)).toEqual({ kind: "every", everyMs: 7_200_000 });
  expect(presetToSchedule({ kind: "once", local: "2026-12-08T09:00" }, z)).toEqual({ kind: "at", at: "2026-12-08T00:00:00.000Z" });
  expect(() => presetToSchedule({ kind: "hours", n: 0 }, z)).toThrow();
  expect(() => presetToSchedule({ kind: "daily", time: "25:00" }, z)).toThrow();
  for (const p of [{ kind: "daily", time: "07:30" }, { kind: "weekdays", time: "09:00" }, { kind: "weekly", day: 0, time: "08:05" }, { kind: "hours", n: 6 }, { kind: "once", local: "2026-12-08T09:00" }] as const)
    expect(scheduleToPreset(presetToSchedule(p, z), z)).toEqual(p);
  // What the presets cannot say stays as it is.
  expect(scheduleToPreset({ kind: "cron", expr: "*/15 * * * *", tz: z }, z)).toBeUndefined();
  expect(scheduleToPreset({ kind: "every", everyMs: 900_000 }, z)).toBeUndefined();
  expect(scheduleToPreset({ kind: "every", everyMs: 336 * 3_600_000 }, z)).toBeUndefined();
});

test("an edit keeps the schedule's own zone and sends only what the person changed", () => {
  const saved = { id: 1, title: "Digest", text: "Sum up", to: null, model: null, into: "new" as const };
  const daily = draftOf({ ...saved, schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" } }, "Asia/Seoul");
  expect(draftBody(daily, "Asia/Seoul", daily)).toEqual({});
  expect(draftBody({ ...daily, title: "Digest 2 " }, "Asia/Seoul", daily)).toEqual({ title: "Digest 2" });
  // Another time is one of the same zone, as the line under the form says.
  expect(draftBody({ ...daily, preset: { kind: "daily", time: "10:00" } }, "Asia/Seoul", daily)).toEqual({ schedule: { kind: "cron", expr: "0 10 * * *", tz: "Asia/Shanghai" } });
  // A single moment is picked, and shown, in the browser's zone.
  expect(draftSchedule({ ...daily, preset: { kind: "once", local: "2026-12-08T09:00" } }, "Asia/Seoul")).toEqual({ kind: "at", at: "2026-12-08T00:00:00.000Z" });
  // An interval keeps its anchor by not being sent; so do an instant's seconds and a cron the presets cannot say.
  for (const schedule of [{ kind: "every", everyMs: 21_600_000, anchorMs: 5 }, { kind: "at", at: "2026-12-08T00:00:30Z" }, { kind: "cron", expr: "*/15 * * * *", tz: "UTC" }] as const) {
    const d = draftOf({ ...saved, schedule }, "Asia/Seoul");
    expect(draftBody({ ...d, to: "engineer" }, "Asia/Seoul", d)).toEqual({ to: "engineer" });
  }
  // A new one, a proposal in another zone included, sends every field.
  const made = draftOf({ ...saved, id: null, schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "America/New_York" } }, "Asia/Seoul");
  expect(draftBody(made, "Asia/Seoul", made)).toEqual({ title: "Digest", text: "Sum up", to: null, model: null, into: "new", schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "America/New_York" } });
});

test("told when it is done: of a one-time order unless the person chose, and only a choice is sent", () => {
  const base = { id: 4, title: "Digest", text: "Sum up", to: null, model: null, into: "new" as const };
  const daily = draftOf({ ...base, schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Seoul" } }, "Asia/Seoul");
  expect(tellsDone(daily)).toBe(false);
  expect(tellsDone({ ...daily, preset: { kind: "once", local: "2026-12-08T09:00" } })).toBe(true);
  expect(draftBody(daily, "Asia/Seoul", daily)).toEqual({});
  const on = { ...daily, tellDone: chooseTellDone(daily, true) };
  expect([tellsDone(on), draftBody(on, "Asia/Seoul", daily)]).toEqual([true, { tellDone: true }]);
  // Put back: what the kind does by itself again.
  expect(draftBody({ ...on, tellDone: chooseTellDone(on, false) }, "Asia/Seoul", on)).toEqual({ tellDone: null });
  expect(tellsDone(draftOf({ ...base, schedule: { kind: "at", at: "2026-12-08T00:00:00Z" }, tellDone: false }, "UTC"))).toBe(false);
});

test("a schedule in plain words, in both languages", () => {
  const z = "Asia/Seoul";
  expect(scheduleWords({ kind: "cron", expr: "0 9 * * 1-5", tz: z }, "en", z)).toBe("Every weekday at 09:00 (Asia/Seoul)");
  expect(scheduleWords({ kind: "cron", expr: "0 17 * * 5", tz: z }, "en", z)).toBe("Every Friday at 17:00 (Asia/Seoul)");
  expect(scheduleWords({ kind: "cron", expr: "30 7 * * *", tz: z }, "zh", z)).toContain("每天 07:30");
  expect(scheduleWords({ kind: "every", everyMs: 3_600_000 }, "en", z)).toBe("Every hour");
  expect(scheduleWords({ kind: "every", everyMs: 7_200_000 }, "en", z)).toBe("Every 2 hours");
  expect(scheduleWords({ kind: "every", everyMs: 900_000 }, "en", z)).toBe("Every 15 minutes");
  expect(scheduleWords({ kind: "cron", expr: "*/15 * * * *", tz: z }, "en", z)).toBe("*/15 * * * * (Asia/Seoul)");
  expect(scheduleWords({ kind: "at", at: "2026-12-08T00:00:00.000Z" }, "en", z)).toContain("09:00");
});

test("Once defaults to tomorrow at 09:00 where the person is", () => {
  // 23:30 UTC on the 7th is already the 8th in Seoul.
  expect(tomorrowAtNine("Asia/Seoul", Date.parse("2026-12-07T23:30:00Z"))).toBe("2026-12-09T09:00");
  expect(tomorrowAtNine("UTC", Date.parse("2026-12-07T23:30:00Z"))).toBe("2026-12-08T09:00");
});
