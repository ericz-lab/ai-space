import type { AskedRequest, WorkDetail, WorkRefusal } from "../../space/work/types.ts";

/** What the page about one task shows (WorkAsk.tsx), as pure functions. */

/** The request on the page stands still under the person's finger: one that came or changed since shows only once they ask for it. */
export type Standing = "same" | "changed" | "gone";
export function standing(shown: AskedRequest, now: Pick<WorkDetail, "requests"> | null): Standing {
  if (!now || now.requests.some((r) => r.shown === shown.shown)) return "same";
  return now.requests.length ? "changed" : "gone";
}

/** Why an answer was not taken, or a task not read; `broken`: this page's own Server did not answer. */
export type Refusal = WorkRefusal | "broken" | "other";
const CODES: readonly string[] = ["none", "changed", "gone", "offline", "unsure", "old"] satisfies WorkRefusal[];

/** A failure of `sendJson` or `getJson`: `sent` when it was an answer, which may have arrived although no reply came. */
export function refusalOf(e: unknown, sent: boolean): Refusal {
  const code = e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "";
  if (CODES.includes(code)) return code as WorkRefusal;
  // A page of a proxy's, or no answer at all.
  if (e instanceof TypeError || (e instanceof Error && (/^HTTP 5\d\d$/.test(e.message) || e.name === "TimeoutError" || e.name === "AbortError"))) return sent ? "unsure" : "broken";
  return "other";
}

/** What a tool does, for one who does not know its name; any other shows its name. */
const TOOLS = { Bash: "work.tool.run", Write: "work.tool.write", Edit: "work.tool.edit", MultiEdit: "work.tool.edit", NotebookEdit: "work.tool.edit", WebFetch: "work.tool.web", WebSearch: "work.tool.search" } as const;
export const toolWord = (tool: string): (typeof TOOLS)[keyof typeof TOOLS] | null => Object.entries(TOOLS).find(([k]) => k === tool)?.[1] ?? null;
/** A list's line (`Bash: bun test`) as the tool and the rest; the whole line where it names none known here. */
export function askParts(text: string): { word: ReturnType<typeof toolWord>; rest: string } {
  const at = text.indexOf(": "), word = at > 0 ? toolWord(text.slice(0, at)) : null;
  return { word, rest: word ? text.slice(at + 2) : text };
}

/** Whole minutes and more: a phone's list says how long at a glance, and does not tick. Null for less than one. */
export const wholeMinutes = (ms: number): number | null => (ms < 60_000 ? null : ms < 3_600_000 ? Math.floor(ms / 60_000) * 60_000 : ms < 86_400_000 ? Math.floor(ms / 60_000) * 60_000 : Math.floor(ms / 3_600_000) * 3_600_000);
