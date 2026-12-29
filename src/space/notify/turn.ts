import { pendingOf } from "./reply.ts";
import type { Level } from "./types.ts";

/** What a conversation's notification says, a Develop session's and any other's alike (docs/notify.md#conversations). */
export type TurnWords = { level: Level; title: string; text: string };

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const MAX_TEXT = 300;

/** A turn waits for the person: what the first of its open requests (`RunRegistry.openRequests`) asks. */
export function needsWords(name: string, requests: string[], otherwise: string): TurnWords {
  const asked = requests.map((l) => pendingOf("", l)).find(Boolean);
  const what = asked ? (asked.questions?.length || !asked.tool ? asked.title : `${asked.tool}: ${asked.title}`) : "";
  return { level: "warn", title: `Waiting for you: ${name}`, text: clip(what.replace(/\s+/g, " ").trim() || otherwise, MAX_TEXT) };
}

/** A turn ended; `limited`: a limit stopped it. */
export function endWords(name: string, run: { status: string; error: string | null }, done: string, limited = false): TurnWords {
  if (run.status === "done") return { level: "success", title: `Done: ${name}`, text: done };
  return { level: "warn", title: `${limited ? "Stopped by a limit" : "Failed"}: ${name}`, text: clip(run.error ?? run.status, MAX_TEXT) };
}
