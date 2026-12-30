import { personWords } from "../runtimes/tool-text.ts";

/**
 * A part of a transcript (docs/panel.md#a-transcript-in-parts): the newest turns, and older ones as they
 * are asked for. It is cut where a turn begins, and only where the page would begin one whether or not
 * it has what stands before (`TurnBuilder` in src/web/develop/develop-turns.ts), so a part draws the
 * same turns as the whole does. An entry's number is its place in the whole.
 *
 *   ?turns=N       the newest N turns, or fewer once they are long
 *   &before=SEQ    … of what stands before entry SEQ
 *   ?since=SEQ     from the turn that holds entry SEQ on; with `turns`, whichever is less
 */

/** A part stops growing here, in characters of JSON: a few turns of an agent's work can be long. */
const PART_MAX = 200_000;
/** It has this many turns all the same: one that was only begun would show nothing of what it goes on from. */
const TURNS_MIN = 2;

const seqOf = (raw: string | null): number | undefined => (raw !== null && /^\d{1,9}$/.test(raw) ? Number(raw) : undefined);

/** Whether `req` asks for a part at all. */
export const asksPart = (req: Request): boolean => {
  const q = new URL(req.url).searchParams;
  return !!seqOf(q.get("turns")) || seqOf(q.get("since")) !== undefined;
};

/** The part `req` asks for, as `[from, to)`; null when it asks for the whole. */
function partOf(req: Request, items: readonly unknown[], begins: (i: number) => boolean): { from: number; to: number } | null {
  if (!asksPart(req)) return null;
  const q = new URL(req.url).searchParams;
  const turns = seqOf(q.get("turns")), since = seqOf(q.get("since"));
  const to = Math.min(items.length, seqOf(q.get("before")) ?? items.length);
  let count = 0, size = 0;
  for (let i = to - 1; i > 0; i--) {
    size += JSON.stringify(items[i]).length;
    if (!begins(i) || ++count < TURNS_MIN) continue;
    if ((since !== undefined && i <= since) || (turns && (count >= turns || size > PART_MAX))) return { from: i, to };
  }
  return { from: 0, to };
}

const INTERRUPTED = /^\s*\[Request interrupted by user/;
/** Whether the person wrote it, not the runtime for the model. */
const wrote = (text: string) => !!personWords(text) && !INTERRUPTED.test(text);

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const recs = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(rec) : []);

/** The messages an answer carries, and where they stand in the whole: `from`, and `total` of them. An older peer's are read as they came. */
export function messagesPart<M>(req: Request, messages: M[]): { messages: M[]; from?: number; total?: number } {
  let starts: Set<number> | undefined;
  const part = partOf(req, messages, (i) => (starts ??= messageStarts(messages)).has(i));
  return part ? { messages: messages.slice(part.from, part.to), from: part.from, total: messages.length } : { messages };
}

/** Where the person's messages begin a turn of their own: not between two calls, nor as another one of the same Codex turn. */
function messageStarts(messages: readonly unknown[]): Set<number> {
  const starts = new Set<number>();
  let between = false;
  let turnId: unknown;
  for (const [i, raw] of messages.entries()) {
    const m = rec(raw);
    if (m.role === "ai") {
      if (!recs(m.steps).length) between = false;
      for (const s of recs(m.steps)) between = s.kind === "tool" || (between && s.kind !== "text");
    }
    if (m.role !== "user" || m.added || (m.turnId && m.turnId === turnId)) continue;
    turnId = m.turnId;
    const text = typeof m.text === "string" ? m.text : "";
    if (wrote(text) && !between) starts.add(i);
    if (wrote(text) || INTERRUPTED.test(text)) between = false;
  }
  return starts;
}

/** The same of a Develop session's lines, which are Claude Code's own (src/space/develop/transcript.ts). */
export function linesPart<L extends Rec>(req: Request, lines: L[]): { events: L[]; from?: number; total?: number } {
  let starts: Set<number> | undefined;
  const part = partOf(req, lines, (i) => (starts ??= turnStarts(lines)).has(i));
  return part ? { events: lines.slice(part.from, part.to), from: part.from, total: lines.length } : { events: lines };
}

/** The same in lines, whose results come apart from their calls: nor while a call is open. */
function turnStarts(lines: Rec[]): Set<number> {
  const starts = new Set<number>(), open = new Set<unknown>();
  let between = false;
  for (const [i, line] of lines.entries()) {
    const content = rec(line.message).content;
    const blocks = recs(content);
    if (line.type === "assistant") {
      between = false;
      for (const b of blocks) if (b.type === "tool_use") open.add(b.id);
    }
    if (line.type !== "user" || line.isMeta || line.isCompactSummary || line.isVisibleInTranscriptOnly) continue;
    const results = blocks.filter((b) => b.type === "tool_result");
    for (const b of results) open.delete(b.tool_use_id);
    if (results.length) between = true;
    if (results.length || line.steer) continue;
    const text = typeof content === "string" ? content : blocks.map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
    if (INTERRUPTED.test(text)) {
      open.clear();
      between = false;
    }
    if (!wrote(text)) continue;
    if (line.turn || line.snapshot !== undefined || (!between && !open.size)) {
      starts.add(i);
      open.clear();
    }
    between = false;
  }
  return starts;
}
