import { redact } from "../feedback/context.ts";
import { clip } from "../text.ts";
import { type PendingRequest, pendingOf } from "./reply.ts";
import type { Level } from "./types.ts";

/** What a conversation's notification says, a Develop session's and any other's alike (docs/notify.md#conversations). */
export type TurnWords = { level: Level; title: string; text: string; plain?: string };

/**
 * What a notification says of a request that waits: `text`, what is asked in one line, a command's secrets hidden,
 * and `plain`, only that something is asked, which `NotifyService.sendSpace` sends instead when Settings says so.
 */
export function askedWords(what: string, plain: string): { text: string; plain: string } {
  return { text: clip(redact(what.replace(/\s+/g, " ").trim()) || plain, MAX_TEXT), plain: clip(plain, MAX_TEXT) };
}

const MAX_TEXT = 300;

/** What a request asks, with the tool it is for. */
export const askLine = (p: Pick<PendingRequest, "tool" | "title" | "questions">): string => (p.questions?.length || !p.tool ? p.title : `${p.tool}: ${p.title}`);

/** A turn waits for the person: what the first of its open requests (`RunRegistry.openRequests`) asks. */
export function needsWords(name: string, requests: string[], otherwise: string): TurnWords {
  const asked = requests.map((l) => pendingOf("", l)).find(Boolean);
  const what = asked ? askLine(asked) : "";
  return { level: "warn", title: `Waiting for you: ${name}`, ...askedWords(what, otherwise) };
}

/** The ids of a run's open requests (`RunRegistry.openRequests`), in their order: the first is the one `needsWords` names. */
export const requestIds = (requests: string[]): string[] => requests.flatMap((l) => pendingOf("", l)?.id ?? []);

/**
 * The request to tell the person of next. One that came while another waited was not announced; once
 * every one they were told of has its answer, what they were told looks settled, while the turn stands
 * still for the rest. Undefined while one they know of still waits, and when they were told of none.
 */
export function nextUntold<T>(told: ReadonlySet<string> | undefined, open: T[], idOf: (r: T) => string): T | undefined {
  return !told?.size || open.some((r) => told.has(idOf(r))) ? undefined : open[0];
}

/** A turn ended; `limited`: a limit stopped it. */
export function endWords(name: string, run: { status: string; error: string | null }, done: string, limited = false): TurnWords {
  if (run.status === "done") return { level: "success", title: `Done: ${name}`, text: done };
  return { level: "warn", title: `${limited ? "Stopped by a limit" : "Failed"}: ${name}`, text: clip(run.error ?? run.status, MAX_TEXT) };
}
