/**
 * Scheduled orders on the page (docs/orders.md#scheduled-orders), without React: the form's cadence
 * presets to the server's schedule JSON and back, what an edit changed, and a schedule in plain words
 * in the panel's language. Follows docs/time.md: a cron carries its IANA zone (the browser's for a
 * new one; an edited one keeps its own), an `at` is a UTC
 * instant resolved from a local date and time in that zone, an `every` is milliseconds.
 */
import { browserZone } from "../format.ts";
import { type Lang, LOCALE, translate } from "../messages.ts";

export type Schedule = { kind: "cron"; expr: string; tz?: string } | { kind: "at"; at: string } | { kind: "every"; everyMs: number; anchorMs?: number };

/** The form's cadences. `time` is `HH:MM` local to the zone; `local` is `YYYY-MM-DDTHH:MM` in it. */
export type Preset =
  | { kind: "daily"; time: string }
  | { kind: "weekdays"; time: string }
  | { kind: "weekly"; day: number; time: string }
  | { kind: "hours"; n: number }
  | { kind: "once"; local: string };
export const PRESET_KINDS = ["daily", "weekdays", "weekly", "hours", "once"] as const;

const HOUR = 3600_000;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const hm = (time: string) => {
  const m = TIME_RE.exec(time);
  if (!m) throw new Error(`a time is HH:MM, not ${JSON.stringify(time)}`);
  return { h: Number(m[1]), m: Number(m[2]) };
};

/** The offset of `zone` from UTC at an instant, in ms (east positive). */
function zoneOffset(ms: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second")) - Math.floor(ms / 1000) * 1000;
}

/** A local `YYYY-MM-DDTHH:MM` in `zone` as a UTC instant (ISO, `Z`); throws on a date the calendar lacks. */
export function localToInstant(local: string, zone: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
  if (!m) throw new Error("a date and time is needed");
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const check = new Date(guess);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59) throw new Error(`${local} is not a real date`);
  let at = guess - zoneOffset(guess, zone);
  // Once more across a change of offset (summer time) between the guess and the answer.
  at = guess - zoneOffset(at, zone);
  return new Date(at).toISOString();
}

/** A UTC instant as a local `YYYY-MM-DDTHH:MM` in `zone`. */
export function instantToLocal(iso: string, zone: string): string {
  const ms = Date.parse(iso);
  const local = new Date(ms + zoneOffset(ms, zone));
  // biome-ignore lint/plugin: the instant is shifted by the zone's offset first, so its UTC fields are the local time.
  return local.toISOString().slice(0, 16);
}

/** The longest interval the form offers, a week; a longer one is kept as it is (`custom`). */
const MAX_HOURS = 168;

/** A preset as the schedule the server takes. */
export function presetToSchedule(p: Preset, zone: string): Schedule {
  if (p.kind === "hours") {
    if (!Number.isInteger(p.n) || p.n < 1 || p.n > MAX_HOURS) throw new Error(`every 1 to ${MAX_HOURS} hours`);
    return { kind: "every", everyMs: p.n * HOUR };
  }
  if (p.kind === "once") return { kind: "at", at: localToInstant(p.local, zone) };
  const { h, m } = hm(p.time);
  const dow = p.kind === "daily" ? "*" : p.kind === "weekdays" ? "1-5" : String(p.day);
  if (p.kind === "weekly" && !(Number.isInteger(p.day) && p.day >= 0 && p.day <= 6)) throw new Error("a day of the week is 0 (Sunday) to 6");
  return { kind: "cron", expr: `${m} ${h} * * ${dow}`, tz: zone };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** A schedule as one of the presets, for the form; undefined for one the presets cannot say (a cron of another shape). */
export function scheduleToPreset(s: Schedule, zone: string): Preset | undefined {
  if (s.kind === "every") return s.everyMs % HOUR === 0 && s.everyMs >= HOUR && s.everyMs <= MAX_HOURS * HOUR ? { kind: "hours", n: s.everyMs / HOUR } : undefined;
  if (s.kind === "at") return { kind: "once", local: instantToLocal(s.at, zone) };
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/.exec(s.expr.trim());
  if (!m) return undefined;
  const time = `${pad(Number(m[2]))}:${pad(Number(m[1]))}`;
  if (!TIME_RE.test(time)) return undefined;
  return m[3] === "*" ? { kind: "daily", time } : m[3] === "1-5" ? { kind: "weekdays", time } : { kind: "weekly", day: Number(m[3]), time };
}

/** The form's fields. `zone`: the edited cron's own zone, which its times are in; absent: the browser's. */
export type Draft = { id: number | null; title: string; text: string; to: string; model: string; preset: Preset; into: "new" | "same"; custom?: Schedule; zone?: string; /** Told when an order of it is done; null: by kind (`tellsDone`). */ tellDone?: boolean | null };

/** Whether the person is told that a schedule's order is done when they did not choose: of a one-time one (the Space's own rule, `tellsDone` in orders/schedules.ts). */
const tellsByKind = (d: Pick<Draft, "preset" | "custom">) => (d.custom ? d.custom.kind === "at" : d.preset.kind === "once");
/** Whether the form's "tell me when it is done" is on, and what a press on it saves: the choice, or null for what the kind does by itself. */
export const tellsDone = (d: Pick<Draft, "preset" | "custom" | "tellDone">): boolean => d.tellDone ?? tellsByKind(d);
export const chooseTellDone = (d: Pick<Draft, "preset" | "custom">, on: boolean): boolean | null => (on === tellsByKind(d) ? null : on);

/** A schedule, or a proposal, opened in the form. */
export function draftOf(s: { id: number | null; title: string; text: string; to: string | null; model: string | null; schedule: Schedule; into: "new" | "same"; tellDone?: boolean | null }, zone: string): Draft {
  const own = s.schedule.kind === "cron" ? s.schedule.tz : undefined;
  const preset = scheduleToPreset(s.schedule, own ?? zone);
  return { id: s.id, title: s.title, text: s.text, to: s.to ?? "director", model: s.model ?? "", preset: preset ?? DEFAULT_PRESET, into: s.into, tellDone: s.tellDone ?? null, ...(preset ? {} : { custom: s.schedule }), ...(own ? { zone: own } : {}) };
}

/** The schedule a draft says; throws on a time or number that is none. A single moment is the browser's local time. */
export const draftSchedule = (d: Draft, zone: string): Schedule => d.custom ?? presetToSchedule(d.preset, d.preset.kind === "once" ? zone : (d.zone ?? zone));

/**
 * What saving sends: every field of a new schedule; of an edited one (`was`: the draft as it was
 * opened) only what the person changed. A schedule sent along unchanged would count its next run from
 * now, and any field sent along would undo a change made elsewhere since.
 */
export function draftBody(d: Draft, zone: string, was?: Draft): Record<string, unknown> {
  const fields = (x: Draft): Record<string, unknown> => ({ title: x.title.trim(), text: x.text.trim(), schedule: draftSchedule(x, zone), into: x.into, to: x.to === "director" ? null : x.to, model: x.model || null, tellDone: x.tellDone ?? null });
  const now = fields(d);
  if (!was || d.id === null) {
    if (now.tellDone === null) delete now.tellDone;
    return now;
  }
  const before = fields(was);
  return Object.fromEntries(Object.entries(now).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k])));
}

const DAY_KEYS = ["orders.sched.day0", "orders.sched.day1", "orders.sched.day2", "orders.sched.day3", "orders.sched.day4", "orders.sched.day5", "orders.sched.day6"] as const;
/** A weekday's name, 0 Sunday. */
export const dayName = (day: number, lang: Lang) => translate(lang, DAY_KEYS[((day % 7) + 7) % 7]!);

/** A date and time in the language's words, in `zone`. */
export const zonedDateTime = (iso: string, lang: Lang, zone?: string) =>
  new Date(iso).toLocaleString(LOCALE[lang], { ...(zone ? { timeZone: zone } : {}), year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short" });

/**
 * A schedule in plain words: "Every weekday at 09:00 (Asia/Seoul)", "每周一 09:00（Asia/Seoul）",
 * "Every 2 hours", "Once on …". A cron the presets do not cover is shown as it is, with its zone.
 */
export function scheduleWords(s: Schedule, lang: Lang, zone = browserZone()): string {
  const withZone = (text: string, tz?: string) => (tz ? translate(lang, "orders.sched.inZone", { text, zone: tz }) : text);
  if (s.kind === "every") {
    if (s.everyMs % HOUR === 0) return s.everyMs === HOUR ? translate(lang, "orders.sched.everyHour") : translate(lang, "orders.sched.everyHours", { n: s.everyMs / HOUR });
    const min = Math.round(s.everyMs / 60_000);
    return translate(lang, "orders.sched.everyMinutes", { n: min });
  }
  if (s.kind === "at") return withZone(translate(lang, "orders.sched.onceOn", { when: zonedDateTime(s.at, lang, zone) }), zone);
  const p = scheduleToPreset(s, s.tz ?? zone);
  if (!p || p.kind === "hours" || p.kind === "once") return withZone(s.expr, s.tz);
  const text = p.kind === "daily" ? translate(lang, "orders.sched.dailyAt", { time: p.time }) : p.kind === "weekdays" ? translate(lang, "orders.sched.weekdaysAt", { time: p.time }) : translate(lang, "orders.sched.weeklyAt", { day: dayName(p.day, lang), time: p.time });
  return withZone(text, s.tz);
}

/** A preset for a new schedule: every weekday at 09:00. */
export const DEFAULT_PRESET: Preset = { kind: "weekdays", time: "09:00" };

/** The `once` preset's default: tomorrow at 09:00 local to the zone. */
export function tomorrowAtNine(zone: string, now = Date.now()): string {
  const today = instantToLocal(new Date(now).toISOString(), zone).slice(0, 10);
  const next = new Date(Date.parse(`${today}T00:00:00Z`) + 24 * HOUR).toISOString().slice(0, 10);
  return `${next}T09:00`;
}
