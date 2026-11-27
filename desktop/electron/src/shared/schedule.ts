/**
 * The Space's scheduled tasks (`GET /api/tasks`, src/space/scheduler) in plain words for the 定时
 * page: when a task runs ("每天 9:00", "工作日 18:00", "每 4 小时"), when it runs next and how its
 * last run went. Pure; the times are the local zone's.
 */
import { t, type Lang } from "./i18n.ts";
import { daysBetween } from "./time.ts";

export type Schedule = { kind: "manual" } | { kind: "at"; at: string } | { kind: "every"; everyMs: number; anchorMs?: number } | { kind: "cron"; expr: string; tz?: string };

/** A task as the route lists it: only the fields the page reads. */
export type TaskView = {
  id: string;
  app: string;
  name: string;
  description?: string;
  enabled: boolean;
  orphaned?: boolean;
  schedule: Schedule;
  triggers?: unknown[];
  state: { nextRunAt?: string; lastRunAt?: string; lastStatus?: "ok" | "error" | "skipped"; lastError?: string; runningAt?: string };
};

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const hm = (h: number, m: number) => `${h}:${String(m).padStart(2, "0")}`;
const ZH_DAY = ["日", "一", "二", "三", "四", "五", "六"];
const EN_DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const EN_MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const num = (f: string, lo: number, hi: number): number | null => (/^\d{1,2}$/.test(f) && Number(f) >= lo && Number(f) <= hi ? Number(f) : null);
const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;

/** Days of the week a cron field names (0 and 7 are Sunday), or null for anything else. */
function weekdays(f: string): number[] | null {
  const out = new Set<number>();
  for (const part of f.split(",")) {
    const r = /^(\d)(?:-(\d))?$/.exec(part);
    if (!r) return null;
    const a = Number(r[1]);
    const b = r[2] === undefined ? a : Number(r[2]);
    if (a > 7 || b > 7 || b < a) return null;
    for (let d = a; d <= b; d++) out.add(d % 7);
  }
  return [...out].sort((x, y) => ((x + 6) % 7) - ((y + 6) % 7));
}

export type WhenOptions = {
  /** The task's next run, when the Space knows it: a cron in another zone shows its local time from it. */
  nextRunAt?: string;
  /** This machine's zone (Intl), to tell whether a cron's `tz` is another one. */
  localZone?: string;
};

/** When a task runs, in plain words. */
export function scheduleWords(s: Schedule, lang: Lang, o: WhenOptions = {}): string {
  const zh = lang === "zh";
  switch (s.kind) {
    case "manual":
      return t(lang, "sched.manual");
    case "at": {
      const ms = Date.parse(s.at);
      if (!Number.isFinite(ms)) return t(lang, "sched.once");
      const d = new Date(ms);
      return zh ? `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${hm(d.getHours(), d.getMinutes())}` : `${EN_MONTH[d.getMonth()]} ${d.getDate()}, ${hm(d.getHours(), d.getMinutes())}`;
    }
    case "every": {
      const ms = s.everyMs;
      if (ms % DAY === 0) return ms === DAY ? t(lang, "sched.everyDay") : t(lang, "sched.everyDays", { n: ms / DAY });
      if (ms % HOUR === 0) return ms === HOUR ? t(lang, "sched.everyHour") : t(lang, "sched.everyHours", { n: ms / HOUR });
      return t(lang, "sched.everyMinutes", { n: Math.max(1, Math.round(ms / MIN)) });
    }
    case "cron":
      return cronWords(s.expr, s.tz, lang, o);
  }
}

function cronWords(expr: string, tz: string | undefined, lang: Lang, o: WhenOptions): string {
  const zh = lang === "zh";
  let f = expr.trim().split(/\s+/);
  if (f.length === 6) f = f.slice(1); // seconds
  if (f.length !== 5) return expr;
  const [mi, ho, dom, mon, dow] = f as [string, string, string, string, string];
  const otherZone = !!tz && !!o.localZone && tz !== o.localZone;
  const next = o.nextRunAt ? new Date(o.nextRunAt) : null;
  const m = num(mi, 0, 59);
  const h = num(ho, 0, 23);

  // Every N hours / every hour / every N minutes.
  if (m !== null && dom === "*" && mon === "*" && dow === "*") {
    if (ho === "*") return t(lang, "sched.everyHour");
    const step = /^\*\/(\d{1,2})$/.exec(ho);
    if (step) return t(lang, "sched.everyHours", { n: Number(step[1]) });
  }
  if (ho === "*" && dom === "*" && mon === "*" && dow === "*") {
    const step = /^\*\/(\d{1,2})$/.exec(mi);
    if (step) return t(lang, "sched.everyMinutes", { n: Number(step[1]) });
    if (mi === "*") return t(lang, "sched.everyMinutes", { n: 1 });
  }
  if (m === null || h === null) return expr;

  // A fixed time of day: in this machine's zone. A cron in another zone shows its next run's local time.
  const useNext = otherZone && next && Number.isFinite(next.getTime());
  const time = useNext ? hm(next!.getHours(), next!.getMinutes()) : hm(h, m);
  const zoneNote = otherZone && !useNext ? ` (${tz})` : "";

  if (dom === "*" && mon === "*") {
    if (dow === "*") return `${t(lang, "sched.daily")} ${time}${zoneNote}`;
    const days = weekdays(dow);
    if (!days) return expr;
    if (days.join() === "1,2,3,4,5") return `${t(lang, "sched.weekdays")} ${time}${zoneNote}`;
    if (days.join() === "6,0") return `${t(lang, "sched.weekends")} ${time}${zoneNote}`;
    // One day in another zone may fall on another local day: take the next run's.
    const shown = useNext && days.length === 1 ? [next!.getDay()] : days;
    return zh ? `每周${shown.map((d) => ZH_DAY[d]).join("、")} ${time}${zoneNote}` : `${shown.map((d) => EN_DAY[d]).join(", ")} ${time}${zoneNote}`;
  }
  const day = num(dom, 1, 31);
  if (day !== null && dow === "*") {
    const shownDay = useNext ? next!.getDate() : day;
    if (mon === "*") return zh ? `每月 ${shownDay} 号 ${time}${zoneNote}` : `Monthly on the ${ordinal(shownDay)}, ${time}${zoneNote}`;
    const month = num(mon, 1, 12);
    if (month !== null) {
      const shownMonth = useNext ? next!.getMonth() + 1 : month;
      return zh ? `每年 ${shownMonth} 月 ${shownDay} 日 ${time}${zoneNote}` : `Yearly on ${EN_MONTH[shownMonth - 1]} ${shownDay}, ${time}${zoneNote}`;
    }
  }
  return expr;
}

/** A moment near now: "今天 9:00", "明天 9:00", "周一 8:30", "12 月 1 日 9:00" (the date alone for a past one further back). */
export function momentWords(ms: number, now: number, lang: Lang): string {
  const d = new Date(ms);
  const time = hm(d.getHours(), d.getMinutes());
  const days = daysBetween(ms, now); // positive: in the past
  if (days === 0) return `${t(lang, "day.today")} ${time}`;
  if (days === 1) return `${t(lang, "day.yesterday")} ${time}`;
  if (days === -1) return `${t(lang, "day.tomorrow")} ${time}`;
  if (days < 0 && days > -7) return lang === "zh" ? `周${ZH_DAY[d.getDay()]} ${time}` : `${EN_DAY[d.getDay()]} ${time}`;
  const date = lang === "zh" ? `${d.getMonth() + 1} 月 ${d.getDate()} 日` : `${EN_MONTH[d.getMonth()]} ${d.getDate()}`;
  return days < 0 ? `${date} ${time}` : date;
}

/** What the page shows for a task: the plain words of what it does, and of its runs. */
export type TaskLine = {
  id: string;
  when: string;
  what: string;
  enabled: boolean;
  next?: string;
  last?: { when: string; status: "ok" | "error" | "skipped"; error?: string };
  running: boolean;
};

/** One line of text from a task's description (its first sentence-ish line), else its name. */
export function taskWhat(task: Pick<TaskView, "description" | "name" | "app">): string {
  const first = (task.description ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  // The Space's own tasks go by their name; an app's say whose they are.
  return first || (!task.app || task.app === "space" ? task.name : `${task.app} · ${task.name}`);
}

export function taskLine(task: TaskView, now: number, lang: Lang, localZone?: string): TaskLine {
  const next = task.state.nextRunAt ? Date.parse(task.state.nextRunAt) : Number.NaN;
  const last = task.state.lastRunAt ? Date.parse(task.state.lastRunAt) : Number.NaN;
  const hasClock = task.schedule.kind !== "manual";
  return {
    id: task.id,
    when: hasClock ? scheduleWords(task.schedule, lang, { ...(task.state.nextRunAt ? { nextRunAt: task.state.nextRunAt } : {}), ...(localZone ? { localZone } : {}) }) : task.triggers?.length ? t(lang, "sched.onEvents") : t(lang, "sched.manual"),
    what: taskWhat(task),
    enabled: task.enabled,
    ...(task.enabled && Number.isFinite(next) ? { next: momentWords(next, now, lang) } : {}),
    ...(Number.isFinite(last) && task.state.lastStatus ? { last: { when: momentWords(last, now, lang), status: task.state.lastStatus, ...(task.state.lastError ? { error: task.state.lastError } : {}) } } : {}),
    running: !!task.state.runningAt,
  };
}

/** The tasks the page lists: not the ones whose app no longer declares them; on first, then by next run. */
export function listedTasks(tasks: TaskView[]): TaskView[] {
  const nextOf = (x: TaskView) => (x.state.nextRunAt ? Date.parse(x.state.nextRunAt) : Number.POSITIVE_INFINITY);
  return tasks.filter((x) => !x.orphaned).sort((a, b) => Number(b.enabled) - Number(a.enabled) || nextOf(a) - nextOf(b) || a.name.localeCompare(b.name));
}
