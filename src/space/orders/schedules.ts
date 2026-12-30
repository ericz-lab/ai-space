import type { Database } from "bun:sqlite";
import { assertSchedule, nextRunAt } from "../scheduler/schedule.ts";
import type { Schedule } from "../scheduler/types.ts";
import { dateIn, isTimezone } from "../shortcuts/time.ts";
import { addMissingColumns } from "../sqlite.ts";
import { MAX_ORDER_TEXT, MAX_TITLE } from "./types.ts";

/**
 * Scheduled orders (docs/orders.md#scheduled-orders): an order the Space gives itself on a schedule,
 * to the Director or to a member of the team, in a topic of its own each time or always the same one.
 * The schedule is the scheduler's type (`src/space/scheduler/types.ts`) and its next-run math
 * (`schedule.ts`), held to docs/time.md: a cron carries an IANA zone, an `at` an offset or `Z`.
 * The table lives in `space.db` beside the orders; the ticker is the orders service's.
 */

/** Where a scheduled order goes: a new topic each run, or the same topic every run. */
export const SCHEDULE_INTO = ["new", "same"] as const;
export type ScheduleInto = (typeof SCHEDULE_INTO)[number];

/** The shortest interval an `every` schedule may have: the ticker looks every 30 s. */
export const MIN_EVERY_MS = 60_000;
/** At most this many schedules. */
export const MAX_SCHEDULES = 200;
/** The ticker looks at most this often (plus once at start). */
export const SCHEDULE_TICK_MS = 30_000;
/** The proposal call gives up after this long. */
export const PROPOSE_TIMEOUT_MS = 60_000;

export type OrderSchedule = {
  id: number;
  title: string;
  text: string;
  /** The role of the member the order goes to; null: the Director. */
  to: string | null;
  /** The model the order carries (as a typed order's), or null. */
  model: string | null;
  schedule: Schedule;
  into: ScheduleInto;
  /** For `same`: the topic it adds to, set after the first run. */
  topicId: number | null;
  enabled: boolean;
  createdAt: number;
  lastAt: number | null;
  nextAt: number | null;
  lastOrderId: number | null;
  /** Why its last due order was not given, or its turn failed, and when; null once the next one was given. */
  lastError: string | null;
  errorAt: number | null;
  /** A turn of it failed, the person was told, and none went well since: the next failure is no news. */
  failing: boolean;
  /** The last of its orders whose work is over: what goes on in the topic after it is the person's. */
  overOrderId: number | null;
  /** Tell the person when an order of it is done; null: by kind (`tellsDone`). */
  tellDone: boolean | null;
};

/** Whether the person is told that a schedule's order is done: as they chose, else of a one-time one, not of a repeating one. */
export const tellsDone = (s: Pick<OrderSchedule, "tellDone" | "schedule">): boolean => s.tellDone ?? s.schedule.kind === "at";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS order_schedules (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT NOT NULL,
  text          TEXT NOT NULL,
  to_role       TEXT,
  model         TEXT,
  schedule      TEXT NOT NULL,
  "into"        TEXT NOT NULL DEFAULT 'new',
  topic_id      INTEGER,
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  last_at       INTEGER,
  next_at       INTEGER,
  last_order_id INTEGER,
  last_error    TEXT,
  error_at      INTEGER,
  failing       INTEGER,
  over_order_id INTEGER,
  tell_done     INTEGER
);
`;

type Row = { id: number; title: string; text: string; to_role: string | null; model: string | null; schedule: string; into: string; topic_id: number | null; enabled: number; created_at: number; last_at: number | null; next_at: number | null; last_order_id: number | null; last_error: string | null; error_at: number | null; failing: number | null; over_order_id: number | null; tell_done: number | null };

export type NewSchedule = Pick<OrderSchedule, "title" | "text" | "to" | "model" | "schedule" | "into" | "enabled" | "nextAt" | "tellDone">;
export type SchedulePatch = Partial<Pick<OrderSchedule, "title" | "text" | "to" | "model" | "schedule" | "into" | "topicId" | "enabled" | "lastAt" | "nextAt" | "lastOrderId" | "lastError" | "errorAt" | "failing" | "overOrderId" | "tellDone">>;

export class ScheduleStore {
  private readonly now: () => number;

  constructor(
    private readonly db: Database,
    opts: { now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    db.exec(SCHEMA);
    const added = addMissingColumns(db, "order_schedules", { last_error: "TEXT", error_at: "INTEGER", failing: "INTEGER", over_order_id: "INTEGER", tell_done: "INTEGER" });
    // What was given before the end of an order was kept: over, whatever its topic does next.
    if (added.includes("over_order_id")) db.exec("UPDATE order_schedules SET over_order_id = last_order_id");
  }

  list(): OrderSchedule[] {
    return this.db.query<Row, []>("SELECT * FROM order_schedules ORDER BY id").all().map(scheduleOf);
  }

  get(id: number): OrderSchedule | undefined {
    const row = this.db.query<Row, [number]>("SELECT * FROM order_schedules WHERE id = ?").get(id);
    return row ? scheduleOf(row) : undefined;
  }

  /** The schedules whose last order is in a topic. */
  ofTopic(topicId: number): OrderSchedule[] {
    return this.db.query<Row, [number]>("SELECT s.* FROM order_schedules s JOIN orders o ON o.id = s.last_order_id WHERE o.topic_id = ? ORDER BY s.id").all(topicId).map(scheduleOf);
  }

  /** Enabled schedules whose next run is at or before `at`, the earliest first. */
  due(at: number): OrderSchedule[] {
    return this.db.query<Row, [number]>("SELECT * FROM order_schedules WHERE enabled = 1 AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at, id").all(at).map(scheduleOf);
  }

  add(s: NewSchedule): OrderSchedule {
    const row = this.db
      .query<Row, [string, string, string | null, string | null, string, string, number, number, number | null, number | null]>(
        `INSERT INTO order_schedules (title, text, to_role, model, schedule, "into", enabled, created_at, next_at, tell_done) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(s.title, s.text, s.to, s.model, JSON.stringify(s.schedule), s.into, s.enabled ? 1 : 0, this.now(), s.nextAt, s.tellDone === null ? null : s.tellDone ? 1 : 0)!;
    return scheduleOf(row);
  }

  patch(id: number, p: SchedulePatch): OrderSchedule | undefined {
    const cols: Record<string, string> = { title: "title", text: "text", to: "to_role", model: "model", schedule: "schedule", into: '"into"', topicId: "topic_id", enabled: "enabled", lastAt: "last_at", nextAt: "next_at", lastOrderId: "last_order_id", lastError: "last_error", errorAt: "error_at", failing: "failing", overOrderId: "over_order_id", tellDone: "tell_done" };
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined || !cols[k]) continue;
      sets.push(`${cols[k]} = ?`);
      values.push(k === "schedule" ? JSON.stringify(v) : typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number | null));
    }
    if (sets.length) this.db.query(`UPDATE order_schedules SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    return this.get(id);
  }

  remove(id: number): boolean {
    return this.db.query("DELETE FROM order_schedules WHERE id = ?").run(id).changes > 0;
  }
}

function scheduleOf(r: Row): OrderSchedule {
  let schedule: Schedule = { kind: "manual" };
  try {
    schedule = JSON.parse(r.schedule) as Schedule;
  } catch { /* unreadable: never due */ }
  return {
    id: r.id,
    title: r.title,
    text: r.text,
    to: r.to_role,
    model: r.model,
    schedule,
    into: r.into === "same" ? "same" : "new",
    topicId: r.topic_id,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    lastAt: r.last_at,
    nextAt: r.next_at,
    lastOrderId: r.last_order_id,
    lastError: r.last_error,
    errorAt: r.error_at,
    failing: r.failing === 1,
    overOrderId: r.over_order_id,
    tellDone: r.tell_done === null ? null : r.tell_done === 1,
  };
}

/** A schedule as the routes answer it: instants as UTC ISO strings ending in Z. */
export function scheduleView(s: OrderSchedule) {
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return {
    id: s.id,
    title: s.title,
    text: s.text,
    to: s.to,
    model: s.model,
    schedule: s.schedule,
    into: s.into,
    topicId: s.topicId,
    enabled: s.enabled,
    createdAt: new Date(s.createdAt).toISOString(),
    lastAt: iso(s.lastAt),
    nextAt: iso(s.nextAt),
    lastOrderId: s.lastOrderId,
    lastError: s.lastError,
    errorAt: iso(s.errorAt),
    tellDone: s.tellDone,
  };
}
/** @public The `ScheduleView` docs/orders.md names in `GET /api/orders/schedules`. */
export type ScheduleView = ReturnType<typeof scheduleView>;

// ---------------------------------------------------------------- validation (docs/time.md)

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * An instant with its offset or `Z`, whose written calendar components are real (2026-02-30 is
 * refused, not rolled over): the instant moved by the offset must give back what was written.
 */
export function isInstant(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = INSTANT.exec(s);
  if (!m) return false;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return false;
  const off = m[7] === "Z" ? 0 : (m[7]!.startsWith("-") ? -1 : 1) * (Number(m[7]!.slice(1, 3)) * 60 + Number(m[7]!.slice(4, 6)));
  const local = new Date(ms + off * 60_000);
  return local.getUTCFullYear() === Number(m[1]) && local.getUTCMonth() + 1 === Number(m[2]) && local.getUTCDate() === Number(m[3]) && local.getUTCHours() === Number(m[4]) && local.getUTCMinutes() === Number(m[5]);
}

/**
 * A scheduled order's schedule, strictly: `{ kind: "cron", expr, tz }` with five fields and an IANA
 * zone, `{ kind: "at", at }` with an offset or `Z`, or `{ kind: "every", everyMs, anchorMs? }` of at
 * least a minute. Unknown keys are refused; `manual` is not a schedule here. Throws a readable message.
 */
export function parseOrderSchedule(raw: unknown): Schedule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("schedule must be { kind: cron, expr, tz }, { kind: at, at } or { kind: every, everyMs }");
  const o = raw as Record<string, unknown>;
  const only = (...keys: string[]) => {
    const extra = Object.keys(o).filter((k) => !keys.includes(k));
    if (extra.length) throw new Error(`schedule: unknown field ${extra.join(", ")}`);
  };
  let s: Schedule;
  if (o.kind === "cron") {
    only("kind", "expr", "tz");
    if (typeof o.expr !== "string" || o.expr.trim().split(/\s+/).length !== 5) throw new Error("a cron schedule's expr must have five fields (minute hour day month weekday)");
    if (!isTimezone(o.tz)) throw new Error("a cron schedule needs tz, an IANA zone such as Asia/Seoul (docs/time.md)");
    s = { kind: "cron", expr: o.expr.trim().replace(/\s+/g, " "), tz: o.tz };
  } else if (o.kind === "at") {
    only("kind", "at");
    if (!isInstant(o.at)) throw new Error("an at schedule's at must be an instant with its offset or Z, such as 2026-12-08T09:00:00+09:00");
    s = { kind: "at", at: o.at };
  } else if (o.kind === "every") {
    only("kind", "everyMs", "anchorMs");
    if (typeof o.everyMs !== "number" || !Number.isInteger(o.everyMs) || o.everyMs < MIN_EVERY_MS) throw new Error(`an every schedule's everyMs must be whole milliseconds, at least ${MIN_EVERY_MS}`);
    if (o.anchorMs !== undefined && (typeof o.anchorMs !== "number" || !Number.isInteger(o.anchorMs) || o.anchorMs < 0)) throw new Error("anchorMs must be unix milliseconds");
    s = { kind: "every", everyMs: o.everyMs, ...(o.anchorMs !== undefined ? { anchorMs: o.anchorMs as number } : {}) };
  } else throw new Error("schedule kind must be cron, at or every");
  assertSchedule(s);
  return s;
}

/** The text and title of a schedule, checked. */
export function checkScheduleText(title: unknown, text: unknown): { title: string; text: string } {
  if (typeof title !== "string" || !title.trim()) throw new Error("title must be a non-empty string");
  if (typeof text !== "string" || !text.trim()) throw new Error("text must be the order's words");
  if (text.trim().length > MAX_ORDER_TEXT) throw new Error(`text is ${text.trim().length} characters; the limit is ${MAX_ORDER_TEXT}`);
  const t = title.trim().replace(/\s+/g, " ");
  return { title: t.length > MAX_TITLE ? `${t.slice(0, MAX_TITLE - 1)}…` : t, text: text.trim() };
}

/**
 * The client id of the order a schedule gives at a due time: the same on every attempt, so a restart
 * between the order and the schedule's bookkeeping answers the first order instead of a second one.
 */
export function scheduleClientId(id: number, dueAt: number): string {
  const h = new Bun.CryptoHasher("sha256").update(`order-schedule:${id}:${dueAt}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * The title of the topic a run opens: `<title> · <date>`, the date in the schedule's zone (a cron's
 * `tz`; an `at`'s own offset); an `every` has no zone, so its date is UTC and says so.
 */
export function scheduleTopicTitle(s: Pick<OrderSchedule, "title" | "schedule">, at: number): string {
  let date: string;
  const sc = s.schedule;
  if (sc.kind === "cron" && sc.tz && isTimezone(sc.tz)) date = dateIn(at, sc.tz);
  else if (sc.kind === "at" && /[+-]\d{2}:\d{2}$/.test(sc.at)) {
    const off = sc.at.slice(-6);
    const mins = (off.startsWith("-") ? -1 : 1) * (Number(off.slice(1, 3)) * 60 + Number(off.slice(4, 6)));
    date = new Date(at + mins * 60_000).toISOString().slice(0, 10);
  } else date = `${new Date(at).toISOString().slice(0, 10)} UTC`;
  const room = MAX_TITLE - date.length - 3;
  const title = s.title.length > room ? `${s.title.slice(0, Math.max(1, room - 1))}…` : s.title;
  return `${title} · ${date}`;
}

// ---------------------------------------------------------------- the proposal (POST /api/orders/schedules/propose)

export const PROPOSE_SYSTEM = [
  "You turn a person's words into a scheduled order: what to do, and when.",
  "Answer with exactly one line of JSON and nothing else, one of:",
  '{"title": "<at most 8 words naming the job, in the language of the words>", "text": "<the instruction itself, without the words about time>", "schedule": {"kind": "cron", "expr": "<5 fields: minute hour day month weekday>", "tz": "<the zone>"}}',
  '{"title": "...", "text": "...", "schedule": {"kind": "at", "at": "<ISO instant with its offset, e.g. 2026-12-08T09:00:00+09:00>"}}',
  '{"title": "...", "text": "...", "schedule": {"kind": "every", "everyMs": <milliseconds>}}',
  '{"none": true} when the words name no time or repetition.',
  "Rules:",
  "- A repeating time of day or weekday (every morning at 9, weekdays at 18:00, 每周一) is a cron in the person's zone, given below; use that zone as tz unless the words name another.",
  "- A single moment (tomorrow at 9, in two hours, next Friday) is an at: resolve it against the current time given below, in the person's zone, and write it with that zone's offset.",
  "- A plain interval with no time of day (every 30 minutes, every 2 hours) is an every.",
  "- The text is what the agent should do each time, written as an order, in the language of the words.",
].join("\n");

/** The proposal's prompt: the words, the current instant in the person's zone and the weekday there. */
export function proposePrompt(text: string, timezone: string, now: number): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", weekday: "long", timeZoneName: "longOffset" }).formatToParts(new Date(now));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const offset = get("timeZoneName").replace(/^GMT/, "") || "+00:00";
  const local = `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}${offset === "+00:00" || !offset ? "Z" : offset}`;
  return [`Now: ${local} (${timezone}), a ${get("weekday")}. UTC: ${new Date(now).toISOString()}.`, `The person's zone: ${timezone}.`, "", "The words:", text.trim().slice(0, 4000), "", "Answer with one line of JSON."].join("\n");
}

export type Proposal = { title: string; text: string; schedule: Schedule; nextAt: number };

/** The model's answer as a proposal, or the reason it is not one (no time named, or the answer is unusable). */
export function parseProposal(answer: string, now: number): Proposal | { error: string } {
  const start = answer.indexOf("{");
  const end = answer.lastIndexOf("}");
  if (start < 0 || end <= start) return { error: "the model's answer was not JSON" };
  let raw: unknown;
  try {
    raw = JSON.parse(answer.slice(start, end + 1));
  } catch {
    return { error: "the model's answer was not JSON" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "the model's answer was not a JSON object" };
  const o = raw as Record<string, unknown>;
  if (o.none === true) return { error: "no time was understood in the words: say when (every day at 9, tomorrow at 18:00, every 2 hours)" };
  let checked: { title: string; text: string };
  let schedule: Schedule;
  try {
    checked = checkScheduleText(o.title, o.text);
    schedule = parseOrderSchedule(o.schedule);
  } catch (e) {
    return { error: `the model's answer is not a usable schedule: ${(e as Error).message}` };
  }
  const nextAt = nextRunAt(schedule, now);
  if (nextAt === undefined) return { error: "the time understood is already past" };
  return { ...checked, schedule, nextAt };
}
