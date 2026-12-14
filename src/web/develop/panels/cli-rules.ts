import type { CliUnavailable, CliView } from "../develop-api.ts";
import type { Key } from "../../messages.ts";

/**
 * Chat or CLI's rules without React (docs/develop.md#chat-or-cli): what the switch allows, where the
 * transcript marks a stretch spent in the CLI, and how its times read.
 */

export type Stretch = CliView["stretches"][number];

/** The switch: CLI may open, or why not (a message key). */
export function cliBlocked(cli: CliView | undefined, running: boolean, missing: boolean): Key | null {
  if (!cli) return "develop.cli.noRuntime";
  if (cli.open) return null;
  const why: Record<CliUnavailable, Key> = { "terminal-off": "develop.cli.terminalOff", "no-resume": "develop.cli.noResume", windows: "develop.cli.windows", "no-runtime": "develop.cli.noRuntime" };
  if (cli.unavailable) return why[cli.unavailable];
  if (missing) return "develop.cli.missing";
  if (running) return "develop.cli.running";
  return null;
}

/**
 * Where each stretch goes among the turns: before the first turn that started at or after it began
 * (the CLI's first turn, when it ran one), else after every turn. Turns without a time are passed over.
 */
export function placeStretches(turns: { startedAt?: number }[], stretches: Stretch[]): { before: Map<number, Stretch[]>; after: Stretch[] } {
  const before = new Map<number, Stretch[]>();
  const after: Stretch[] = [];
  for (const s of stretches) {
    const from = Date.parse(s.from);
    const i = turns.findIndex((t) => t.startedAt !== undefined && t.startedAt >= from);
    if (i < 0) after.push(s);
    else before.set(i, [...(before.get(i) ?? []), s]);
  }
  return { before, after };
}

/** A stretch's time: the clock, with the date when it is not today's. */
export function clockOf(iso: string, locale: string, now = Date.now()): string {
  const d = new Date(iso);
  const today = new Date(now).toDateString() === d.toDateString();
  return d.toLocaleString(locale, today ? { hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
