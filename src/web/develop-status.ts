import type { LimitView, SessionView } from "./develop-api.ts";
import type { Key } from "./messages.ts";

/**
 * Usage and status on the Develop page (docs/develop.md#usage-and-status), its pure rules: the
 * "Needs you" filter and count, the tab's title with the count, how a limit window reads in the
 * sidebar's meter, and the time until a reset. No React, no fetch: develop-status.test.ts.
 */

/** The sessions that wait for the person: an approval or a question; archived ones left out. */
export const needsYou = (sessions: Pick<SessionView, "state" | "archived">[]): number => sessions.filter((s) => !s.archived && s.state === "needs-you").length;

/** The sidebar's filter: every session, or only those that need the person. */
export type SideFilter = "all" | "needs-you";
export const filterSessions = <T extends Pick<SessionView, "state">>(sessions: T[], filter: SideFilter): T[] => (filter === "needs-you" ? sessions.filter((s) => s.state === "needs-you") : sessions);

/** The browser tab's title with the count in front, `(2) Develop · ai-space`; the title alone at 0. */
export function withCount(title: string, n: number): string {
  const bare = title.replace(/^\(\d+\)\s+/, "");
  return n > 0 ? `(${n}) ${bare}` : bare;
}

/** Time until `at` as the meter says it: `45m`, `2h`, `3d`; null when it has passed or is unknown. */
export function untilText(at: string | null, now = Date.now()): string | null {
  if (!at) return null;
  const ms = Date.parse(at) - now;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const m = Math.ceil(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

/** The meter's word for a window. */
export function windowKey(window: string): Key | null {
  if (window === "five_hour") return "develop.limit.fiveHour";
  if (window.startsWith("seven_day")) return "develop.limit.week";
  if (window === "rest") return "develop.limit.rest";
  return null;
}

/** How full a window is, 0 to 100, and its tone: amber from 80 %, red when hit (as the usage window draws budgets). */
export function limitLevel(l: Pick<LimitView, "status" | "utilization">): { percent: number | null; tone: "ok" | "warn" | "hit" } {
  const percent = l.utilization === null ? null : Math.round(l.utilization * 100);
  const tone = l.status === "rejected" || (percent !== null && percent >= 100) ? "hit" : l.status === "warning" || (percent !== null && percent >= 80) ? "warn" : "ok";
  return { percent, tone };
}

/** The windows worth a line: what is known, the ones hit first, then the fullest. */
export function shownLimits(limits: LimitView[]): LimitView[] {
  const rank = (l: LimitView) => (l.status === "rejected" ? 0 : l.status === "warning" ? 1 : 2);
  return [...limits].sort((a, b) => rank(a) - rank(b) || (b.utilization ?? 0) - (a.utilization ?? 0)).slice(0, 3);
}
