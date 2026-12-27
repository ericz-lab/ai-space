import type { CheckAssertion } from "../checks/spec.ts";
import { isFields } from "../decode.ts";
import type { CheckView } from "../panel/api.ts";
import type { Inspection, InspectionState } from "./types.ts";

/**
 * Today's work, as apps declare it under `checks:` (docs/app-spec.md#checks): each check's endpoint is
 * read and its assertions say whether the work is there. Not done yet is usually just not time yet, so
 * an inspection is shown and never becomes a problem or a notification.
 */

type Outcome = { holds: boolean | undefined; detail: string };

/** The value at `$.a.b[0]`; undefined where the path leads nowhere. */
export function valueAt(data: unknown, path: string): unknown {
  let value = data;
  for (const key of path.slice(1).match(/[a-zA-Z0-9_-]+/g) ?? []) {
    if (Array.isArray(value)) value = value[Number(key)];
    else if (isFields(value) && Object.hasOwn(value, key)) value = value[key];
    else return undefined;
  }
  return value;
}

/** Local date and time of an instant, `YYYY-MM-DD` and `HH:MM`. */
export function localParts(at: number, zone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
}

/** An ISO timestamp that names its zone (docs/time.md); one without cannot be compared. */
const instant = (v: unknown): number | undefined => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(v)) return undefined;
  const at = Date.parse(v);
  return Number.isFinite(at) ? at : undefined;
};

/** All of them hold, one does not, or one cannot be told (`holds` undefined). */
function assess(data: unknown, assertions: CheckAssertion[], now: number, zone: string): Outcome {
  for (const a of assertions) {
    const actual = valueAt(data, a.path);
    if (a.operator === "exists") {
      if (actual === undefined || actual === null) return { holds: false, detail: `${a.path} is not there` };
      continue;
    }
    if (actual === undefined || actual === null) return { holds: undefined, detail: `${a.path} is not there` };
    let holds: boolean;
    if (a.operator === "eq") holds = actual === a.value;
    else if (a.operator === "lt" || a.operator === "gt") {
      if (typeof actual !== "number") return { holds: undefined, detail: `${a.path} is not a number` };
      holds = a.operator === "lt" ? actual < Number(a.value) : actual > Number(a.value);
    } else {
      const at = instant(actual);
      if (at === undefined) return { holds: undefined, detail: `${a.path} is not a timestamp with a zone` };
      if (at - now > 60_000) return { holds: undefined, detail: `${a.path} is in the future` };
      holds = a.operator === "ageLessThan" ? now - at < Number(a.value) : localParts(at, zone).date === localParts(now, zone).date;
    }
    if (!holds) return { holds: false, detail: `${a.path} is ${JSON.stringify(actual).slice(0, 160)}` };
  }
  return { holds: true, detail: "" };
}

export function evaluate(c: Pick<CheckView, "done" | "when" | "due" | "timezone">, data: unknown, now: number): { state: InspectionState; detail: string } {
  const zone = c.timezone ?? "UTC";
  if (c.when?.length) {
    const w = assess(data, c.when, now, zone);
    if (!w.holds) return { state: w.holds === undefined ? "unknown" : "off", detail: w.detail };
  }
  const d = assess(data, c.done, now, zone);
  if (d.holds) return { state: "done", detail: "" };
  if (d.holds === undefined) return { state: "unknown", detail: d.detail };
  return { state: c.due && localParts(now, zone).time < c.due ? "pending" : "late", detail: d.detail };
}

export async function inspect(c: CheckView, read: (c: CheckView) => Promise<unknown>, now: number): Promise<Inspection> {
  const base = {
    id: c.id,
    app: c.app,
    appTitle: c.appTitle,
    title: c.title ?? c.name,
    ...(c.description ? { description: c.description } : {}),
    ...(c.due ? { due: c.due } : {}),
    ...(c.timezone ? { timezone: c.timezone } : {}),
    ...(c.i18n?.zh ? { zh: c.i18n.zh } : {}),
  };
  try {
    return { ...base, ...evaluate(c, await read(c), now) };
  } catch (e) {
    return { ...base, state: "unknown", detail: `the check's address could not be read: ${(e as Error).message}`.slice(0, 200) };
  }
}
