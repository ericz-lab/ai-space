import { homedir } from "node:os";
import { readHarnessLines } from "../runtimes/harness-transcript.ts";
import { keptImages, namedImage } from "../runtimes/sent-images.ts";
import { OUTPUT_MAX, clipOutput } from "../runtimes/tool-text.ts";
import { abandonedLines, claudeTranscriptPath } from "../runtimes/transcripts.ts";

/**
 * A Develop session's history as the page draws it (docs/develop.md#transcript): Claude Code's own
 * transcript lines, kept as the lines they are (the page builds turns from them with the same code
 * it builds a running turn with), with only what the page reads and every long text clipped.
 *
 * Read from the session's directory and its conversation's id, as the agent's transcript route reads
 * them. The Space harness's own records are turned into the same lines (runtimes/harness-transcript.ts).
 * Null when the conversation has neither (another runtime, or not written yet): the page then reads the
 * agent's transcript route instead.
 */

const TEXT_MAX = 12_000;
/** A message of the person's: longer, so the Preview tab's picked elements (five, each up to ~3k) stay whole. */
const PERSON_MAX = 40_000;
const INPUT_MAX = 40_000;
const PATCH_LINES_MAX = 2_000;
/** The newest lines kept of a very long conversation. */
export const LINES_MAX = 4_000;

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined);

const clipText = (v: unknown, max: number): unknown => (typeof v === "string" && v.length > max ? `${v.slice(0, max)}\n…` : v);

const clipped = (v: unknown): unknown => (typeof v === "string" ? clipOutput(v, OUTPUT_MAX) : v);

/** A tool's input with each long string clipped (a Write's content, an edit's old and new text). */
function clipInput(input: unknown): unknown {
  const i = rec(input);
  if (!i) return input;
  return Object.fromEntries(Object.entries(i).map(([k, v]) => [k, Array.isArray(v) ? v.map((x) => clipInput(clipText(x, INPUT_MAX))) : clipInput(clipText(v, INPUT_MAX))]));
}

function clipContent(content: unknown, max = TEXT_MAX): unknown {
  if (typeof content === "string") return clipText(content, max);
  if (!Array.isArray(content)) return content;
  return content.flatMap((raw): Rec[] => {
    const b = rec(raw);
    if (!b) return [];
    if (b.type === "text") return [{ type: "text", text: clipText(b.text, max) }];
    if (b.type === "thinking") return [{ type: "thinking", thinking: clipText(b.thinking, TEXT_MAX) }];
    if (b.type === "redacted_thinking") return [{ type: "thinking", thinking: "" }];
    if (b.type === "tool_use") return [{ type: "tool_use", id: b.id, name: b.name, input: clipInput(b.input) }];
    if (b.type === "tool_result") {
      const c = Array.isArray(b.content) ? b.content.flatMap((x) => (rec(x)?.type === "text" ? [{ type: "text", text: clipped(rec(x)!.text) }] : [])) : clipped(b.content);
      return [{ type: "tool_result", tool_use_id: b.tool_use_id, content: c, ...(b.is_error === true ? { is_error: true } : {}) }];
    }
    // By its id: the page has the bytes from the session's image route.
    if (b.type === "image") return [{ type: "image", ...keptImages([b]).map(namedImage)[0] }];
    return [];
  });
}

/** What the page reads of a tool's extra result: a patch, counts, a command's end. */
function clipResult(raw: unknown): Rec | undefined {
  const r = rec(raw);
  if (!r) return undefined;
  const out: Rec = {};
  for (const k of ["type", "filePath", "numFiles", "numLines", "numMatches", "interrupted", "status", "totalDurationMs", "exitCode"]) if (r[k] !== undefined) out[k] = r[k];
  const file = rec(r.file);
  if (file) out.file = { numLines: file.numLines, startLine: file.startLine, totalLines: file.totalLines };
  if (Array.isArray(r.structuredPatch)) {
    let budget = PATCH_LINES_MAX;
    out.structuredPatch = r.structuredPatch.flatMap((h) => {
      const hunk = rec(h);
      if (!hunk || budget <= 0) return [];
      const lines = (Array.isArray(hunk.lines) ? hunk.lines : []).slice(0, budget).map((l) => clipText(l, 2_000));
      budget -= lines.length;
      return [{ oldStart: hunk.oldStart, oldLines: hunk.oldLines, newStart: hunk.newStart, newLines: hunk.newLines, lines }];
    });
  }
  return out;
}

/** Rewind: a line's id, which names a message of the person's to rewind to (docs/develop.md#checkpoints-and-rewind). */
const uuidOf = (ev: Rec): { uuid?: string } => (typeof ev.uuid === "string" && /^[A-Za-z0-9-]{1,80}$/.test(ev.uuid) ? { uuid: ev.uuid } : {});

/** One transcript line as the page reads it; null for a line it does not draw. */
export function pageLine(raw: unknown): Rec | null {
  const ev = rec(raw);
  if (!ev || ev.isSidechain === true) return null;
  const message = rec(ev.message);
  const timestamp = ev.timestamp;
  if (ev.type === "user" && message) {
    const result = clipResult(ev.toolUseResult);
    return { type: "user", timestamp, ...uuidOf(ev), message: { content: clipContent(message.content, PERSON_MAX) }, ...(ev.isMeta === true ? { isMeta: true } : {}), ...(ev.isCompactSummary === true ? { isCompactSummary: true } : {}), ...(ev.isVisibleInTranscriptOnly === true ? { isVisibleInTranscriptOnly: true } : {}), ...(result ? { toolUseResult: result } : {}) };
  }
  if (ev.type === "assistant" && message) {
    return { type: "assistant", timestamp, ...uuidOf(ev), message: { model: message.model, content: clipContent(message.content) }, ...(typeof ev.thinkingDurationMs === "number" ? { thinkingDurationMs: ev.thinkingDurationMs } : {}) };
  }
  // A message added to a running turn, as Claude Code records it: an attachment the next request
  // carries (`queued_command`), not a user line (docs/develop.md#transcript).
  const att = rec(ev.attachment);
  if (ev.type === "attachment" && att?.type === "queued_command" && (typeof att.prompt === "string" || Array.isArray(att.prompt))) {
    return { type: "attachment", timestamp, ...uuidOf(ev), attachment: { type: "queued_command", ...(typeof att.commandMode === "string" ? { commandMode: att.commandMode.slice(0, 40) } : {}), prompt: clipContent(att.prompt, PERSON_MAX) } };
  }
  if (ev.type === "system" && ev.subtype === "compact_boundary") {
    const meta = rec(ev.compactMetadata) ?? {};
    return { type: "system", subtype: "compact_boundary", timestamp, ...uuidOf(ev), compactMetadata: { trigger: meta.trigger, preTokens: meta.preTokens } };
  }
  return null;
}

/** A transcript's text as its lines. */
function linesOf(jsonl: string): unknown[] {
  const events: unknown[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      /* a torn last line while the CLI writes */
    }
  }
  return events;
}

/** A Claude Code transcript's lines as the page reads them, the newest `max` of them. */
export function pageLines(transcript: string | readonly unknown[], max = LINES_MAX): Rec[] {
  const events = typeof transcript === "string" ? linesOf(transcript) : transcript;
  const out: Rec[] = [];
  const abandoned = abandonedLines(events);
  for (const ev of events) {
    const kept = abandoned.has(ev) ? null : pageLine(ev);
    if (kept) out.push(kept);
  }
  return out.length > max ? out.slice(-max) : out;
}

/** A conversation's own lines, as Claude Code or the Space harness keeps them; null when neither has it. */
export async function readRawLines(cwd: string, sid: string, home = homedir()): Promise<readonly unknown[] | null> {
  let path: string;
  try {
    path = claudeTranscriptPath(cwd, sid, home);
  } catch {
    return null;
  }
  const file = Bun.file(path);
  return (await file.exists()) ? linesOf(await file.text()) : readHarnessLines(cwd, sid);
}

/** The session's transcript as page lines; null when there is none. */
export async function readSessionLines(cwd: string, sid: string, home?: string, max?: number): Promise<Rec[] | null> {
  const lines = await readRawLines(cwd, sid, home);
  return lines && pageLines(lines, max);
}
