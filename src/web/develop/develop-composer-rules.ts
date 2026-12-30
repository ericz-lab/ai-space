import type { ChatCommand } from "../../space/runtimes/types.ts";
import { sentWords } from "../../space/runtimes/tool-text.ts";
import { array, decodeValue, nullable, number, object, optional, string } from "../../space/decode.ts";
import { MAX_CHAT_IMAGES, MAX_CHAT_IMAGES_BYTES } from "../../space/agents/images.ts";
import type { ChatImage } from "../chat-images.ts";
import type { SessionKey, SessionView, Turn } from "./develop-api.ts";
import { isRunning } from "./develop-rules.ts";

/**
 * The Develop composer's pure rules (docs/develop.md#composer): the `@` and `/` token under the
 * caret and what picking from its menu writes, the walk through earlier prompts, the queue's
 * edits, the context ring's numbers read from a run's events, and the draft kept per session. No
 * React, no fetch: tested in develop-composer-rules.test.ts.
 */

// ---------------------------------------------------------------- the token under the caret

/** The menu a token opens: `@` files anywhere a word starts, `/` commands only as the message's first word. */
export type Token = { kind: "@" | "/"; query: string; start: number; end: number };

/** Chinese, Japanese and Korean letters, and the punctuation between them: written without spaces, so a word may start or end at any of them. */
const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u3000-\\u303f\\uff00-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65“”‘’…—";
/** The last `@` that begins a word: at the start, after white space, an opening bracket or CJK. */
const MENTION = new RegExp(`^(?:[\\s\\S]*[\\s\\p{Ps}${CJK}])?@(\\S*)$`, "u");
const WORD_REST = new RegExp(`^[^\\s${CJK}]*`, "u");

/**
 * The `@` or `/` token the caret is in: from the trigger to the caret, with no white space in
 * between; `end` runs on to the end of the word, so a pick replaces the whole of it, but not the
 * Chinese that goes on right after it. `@` counts where a word may start (an e-mail address and
 * `react@19` are no mentions); `/` only at the very start.
 */
export function tokenAt(text: string, caret: number): Token | null {
  const before = text.slice(0, caret);
  const command = /^\/(\S*)$/.exec(before);
  const m = command ?? MENTION.exec(before);
  if (!m) return null;
  const rest = (command ? /^\S*/ : WORD_REST).exec(text.slice(caret))![0];
  return { kind: command ? "/" : "@", query: m[1]!, start: before.length - m[1]!.length - 1, end: caret + rest.length };
}

/**
 * How a picked path goes into the message: as a plain path relative to the session's directory,
 * which every runtime's agent reads with its own tools (docs/develop.md#composer); a directory ends
 * with `/`; a path with white space is put in backticks so it stays one path.
 */
export function mentionText(path: string, dir: boolean): string {
  const p = dir && !path.endsWith("/") ? `${path}/` : path;
  return /\s/.test(p) ? `\`${p}\`` : p;
}

/** `text` with the token replaced by `insert` and one space after it; the caret goes after the space. */
export function replaceToken(text: string, token: Pick<Token, "start" | "end">, insert: string): { text: string; caret: number } {
  const rest = text.slice(token.end);
  const glue = rest.startsWith(" ") ? "" : " ";
  const head = `${text.slice(0, token.start)}${insert}${glue}`;
  return { text: `${head}${rest}`, caret: head.length + (glue ? 0 : 1) };
}

// ---------------------------------------------------------------- earlier prompts

/**
 * The prompts ↑ walks, oldest first, at most `max`: the transcript's, each once at its newest place,
 * then the ones sent here that the transcript does not hold yet (queued, or not read back). A prompt
 * sent here that the transcript holds keeps the transcript's place: the sent list is in the order
 * this page sent them, which says nothing of what the transcript got from elsewhere since (a review
 * sent from Changes, a reply from the inbox).
 */
export function promptHistory(transcript: string[], sent: string[], max = 100): string[] {
  const out: string[] = [];
  for (const raw of transcript) {
    const p = sentWords(raw);
    if (!p) continue;
    const at = out.indexOf(p);
    if (at >= 0) out.splice(at, 1);
    out.push(p);
  }
  for (const raw of sent) {
    const p = sentWords(raw);
    if (p && !out.includes(p)) out.push(p);
  }
  return out.slice(-max);
}

/** Where ↑/↓ stands: -1 is the person's own words (`draft`), 0 the newest earlier prompt, 1 the one before… */
export type Walk = { index: number; draft: string };

/**
 * One step through the earlier prompts: `up` goes back in time, `down` forward and, past the
 * newest, back to the words the person had typed. Null when there is nowhere to go.
 */
export function walkHistory(prompts: string[], walk: Walk, current: string, dir: "up" | "down"): { walk: Walk; text: string } | null {
  if (dir === "up") {
    if (walk.index + 1 >= prompts.length) return null;
    const next = { index: walk.index + 1, draft: walk.index === -1 ? current : walk.draft };
    return { walk: next, text: prompts[prompts.length - 1 - next.index]! };
  }
  if (walk.index < 0) return null;
  const index = walk.index - 1;
  return { walk: { index, draft: walk.draft }, text: index < 0 ? walk.draft : prompts[prompts.length - 1 - index]! };
}

/** Whether ↑ walks the history rather than moving the caret: the box is empty, or already walking and unchanged. */
export const walksHistory = (text: string, walk: Walk, prompts: string[]) => !text.trim() || (walk.index >= 0 && text === prompts[prompts.length - 1 - walk.index]);

// ---------------------------------------------------------------- the queue

/** The list with item `i` moved by `by` places (clamped); the same list when it cannot move. */
export function moveItem<T>(list: T[], i: number, by: number): T[] {
  const j = Math.max(0, Math.min(list.length - 1, i + by));
  if (i < 0 || i >= list.length || i === j) return list;
  const out = [...list];
  const [item] = out.splice(i, 1);
  out.splice(j, 0, item!);
  return out;
}

export const removeItem = <T>(list: T[], i: number): T[] => list.filter((_, j) => j !== i);

type Editable = { message: string; images: unknown[]; editing?: string };

/** Item `i` being edited, `words` so far. They are on the message itself, which keeps them wherever the queue moves it. */
export const editItem = <T extends Editable>(list: T[], i: number, words: string): T[] => list.map((x, j) => (j === i ? { ...x, editing: words } : x));

/** No item edited any more: with its new words, or as it was (`keep` false); one left with neither words nor pictures is removed. */
export function closeEdit<T extends Editable>(list: T[], keep: boolean): T[] {
  return list.flatMap((x) => {
    if (x.editing === undefined) return [x];
    const { editing, ...rest } = x;
    return keep && !editing.trim() && !x.images.length ? [] : [{ ...(rest as T), message: keep ? editing : x.message }];
  });
}

/** Whether a message of the queue is open for an edit: none of it goes meanwhile. */
export const isEdited = (queue: { editing?: string }[] | undefined) => !!queue?.some((x) => x.editing !== undefined);

/** Whether two queues say the same in the same order. */
export const saysSame = (a: Editable[], b: Editable[]) => a.length === b.length && a.every((x, i) => x.message === b[i]!.message && x.images === b[i]!.images);

/**
 * What a message asks of the runtime instead of saying something (docs/develop.md#compact): `/compact`, and what the
 * summary should keep after it. Such a message is never put into a running turn or together with another.
 */
export const commandOf = (message: string): ChatCommand | null => (/^\s*\/compact(\s|$)/i.test(message) ? "compact" : null);

/** The question of `/btw …` or `/side …` (docs/develop.md#side-questions), "" when there is none yet; null for any other message. */
export function asideOf(message: string): string | null {
  const m = /^\s*\/(?:btw|side)(?:\s+([\s\S]*))?$/i.exec(message);
  return m ? (m[1] ?? "").trim() : null;
}

/** Whether one message may carry these pictures (the Space's limits). */
const carries = (images: ChatImage[]) => images.length <= MAX_CHAT_IMAGES && images.reduce((n, im) => n + (im.data.length * 3) / 4, 0) <= MAX_CHAT_IMAGES_BYTES;

/**
 * What of a queue goes as the next turn, and what waits for that one to end: a command goes alone,
 * messages up to it together, as far as one message can carry their pictures.
 */
export function nextOfQueue(queue: Turn[]): { turn: Turn; rest: Turn[] } {
  let n = 1;
  while (n < queue.length && !commandOf(queue[0]!.message) && !commandOf(queue[n]!.message) && carries(queue.slice(0, n + 1).flatMap((x) => x.images))) n++;
  return { turn: joinTurns(queue.slice(0, n)), rest: queue.slice(n) };
}

/** The queued messages as the one turn they go as: their words and pictures joined. */
function joinTurns(queue: Turn[]): Turn {
  const attach = queue.findLast((x) => x.attach)?.attach;
  return { message: queue.map((x) => x.message).filter(Boolean).join("\n\n"), images: queue.flatMap((x) => x.images), ...(attach ? { attach } : {}) };
}

/**
 * The sessions whose queue goes now: every one with messages whose turn ended, the open one or not; one being edited waits.
 * `refused` names the run a queue's last send followed when it failed: that queue waits for the
 * person, or for the end of a later turn, instead of being tried again on every reading of the list.
 */
export function dueQueues<S extends { id: number; state: SessionView["state"]; runId: string | null; missing: boolean; cli?: { open: boolean } | null }>(sessions: S[], queues: Record<number, { editing?: string }[]>, refused: ReadonlyMap<number, string | null>): S[] {
  return sessions.filter((s) => !!queues[s.id]?.length && !isEdited(queues[s.id]) && !isRunning(s) && !s.missing && !s.cli?.open && !(refused.has(s.id) && refused.get(s.id) === s.runId));
}

// ---------------------------------------------------------------- the context ring

/**
 * What a run's events say about the context, never estimated: `contextTokens` from the last
 * top-level assistant message's usage (what the model read and wrote in its newest call: input,
 * cache written and read, output); `contextWindow` from the result's `modelUsage` for that model;
 * `model` the model that answered. Each stays undefined until an event names it.
 */
export type ContextReport = { contextTokens?: number; contextWindow?: number; model?: string };

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/** The report after one more event of a run (Claude Code's `assistant` and `result` shapes; any other event changes nothing). */
export function readUsage(report: ContextReport, ev: Record<string, unknown>): ContextReport {
  if (ev.type === "assistant" && !ev.parent_tool_use_id) {
    const message = ev.message as { usage?: Record<string, unknown>; model?: unknown } | undefined;
    const u = message?.usage;
    if (!u || typeof u !== "object") return report;
    const tokens = num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens) + num(u.output_tokens);
    if (!tokens) return report;
    return { ...report, contextTokens: tokens, ...(typeof message.model === "string" ? { model: message.model } : {}) };
  }
  if (ev.type === "result" && ev.modelUsage && typeof ev.modelUsage === "object") {
    const models = ev.modelUsage as Record<string, { contextWindow?: unknown } | undefined>;
    const own = report.model ? models[report.model] : undefined;
    const window = num((own ?? Object.values(models)[0])?.contextWindow);
    return window ? { ...report, contextWindow: window } : report;
  }
  // Codex (codex-live.ts): how full the context is as its app-server reported it, during the turn
  // (`context_usage`) and on the result line (`context`); the window only when Codex named one.
  const codex = ev.type === "system" && ev.subtype === "context_usage" ? ev : ev.type === "result" && ev.context && typeof ev.context === "object" ? (ev.context as Record<string, unknown>) : null;
  if (codex) {
    const tokens = num(codex.tokens);
    const window = num(codex.window);
    if (!tokens && !window) return report;
    return { ...report, ...(tokens ? { contextTokens: tokens } : {}), ...(window ? { contextWindow: window } : {}) };
  }
  if (ev.type === "system" && ev.subtype === "compact_boundary") {
    // After a compaction the next call reports the new size; until then the old one is not shown.
    const { contextTokens: _, ...rest } = report;
    return rest;
  }
  return report;
}

/** The ring's numbers: null unless both the tokens used and the window are known. */
export function contextFill(tokens: number | undefined, window: number | undefined): { used: number; window: number; left: number; ratio: number; level: "ok" | "high" | "full" } | null {
  if (!tokens || !window) return null;
  const ratio = Math.min(1, tokens / window);
  return { used: tokens, window, left: Math.max(0, window - tokens), ratio, level: ratio >= 0.9 ? "full" : ratio >= 0.7 ? "high" : "ok" };
}

/** The SVG dash of a ring of radius `r` filled to `ratio`: the drawn length, then the rest. */
export function ringDash(ratio: number, r: number): string {
  const c = 2 * Math.PI * r;
  const drawn = Math.max(0, Math.min(1, ratio)) * c;
  return `${drawn.toFixed(2)} ${(c - drawn).toFixed(2)}`;
}

/** 12,345 → "12.3k", 1,000,000 → "1M": the ring's short counts. */
export function shortCount(n: number): string {
  if (n >= 1e6) return `${+(n / 1e6).toFixed(n % 1e6 ? 1 : 0)}M`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k`;
  return String(Math.round(n));
}

// ---------------------------------------------------------------- drafts

/** The draft of a session as `localStorage` keeps it: the words, the pictures when they fit, else how many there were. */
export type Draft = { text: string; images: ChatImage[]; lostImages: number };

const draftDecoder = object({
  text: string,
  images: optional(array(object({ name: string, mediaType: string, data: string }))),
  lostImages: optional(number),
});

export const draftKey = (session: SessionKey) => `develop.draft.${session}`;

/** Pictures above this many characters are not kept with the draft, only counted: `localStorage` is small. */
export const DRAFT_IMAGE_CHARS = 1_500_000;

/** The stored form; null when there is nothing to keep. */
export function encodeDraft(d: Draft): string | null {
  if (!d.text && !d.images.length && !d.lostImages) return null;
  const size = d.images.reduce((n, im) => n + im.data.length, 0);
  const keep = size <= DRAFT_IMAGE_CHARS;
  return JSON.stringify({ text: d.text, ...(keep && d.images.length ? { images: d.images } : {}), ...(!keep || d.lostImages ? { lostImages: (keep ? 0 : d.images.length) + d.lostImages } : {}) });
}

/** A stored draft read back; an empty one when it is missing or does not decode. */
export function decodeDraft(raw: string | null): Draft {
  if (!raw) return { text: "", images: [], lostImages: 0 };
  try {
    const d = decodeValue(JSON.parse(raw), draftDecoder, "draft");
    return { text: d.text, images: d.images ?? [], lostImages: Math.max(0, Math.round(d.lostImages ?? 0)) };
  } catch {
    return { text: "", images: [], lostImages: 0 };
  }
}

// ---------------------------------------------------------------- what is kept per session besides the draft

/** The prompts sent from this page, the commands and the context report last read, per session. */
export const sentKey = (session: SessionKey) => `develop.sent.${session}`;
export const reportKey = (session: SessionKey) => `develop.report.${session}`;

const sentDecoder = array(string);
const reportDecoder = object({
  commands: nullable(array(object({ name: string, description: string, argumentHint: string }))),
  contextTokens: optional(number),
  contextWindow: optional(number),
  model: optional(string),
});

export type RuntimeCommand = { name: string; description: string; argumentHint: string };
/** What a session's runs reported, kept so a reload shows it: the runtime's commands and the context report. */
export type SessionReport = ContextReport & { commands: RuntimeCommand[] | null };

export function decodeSent(raw: string | null): string[] {
  if (!raw) return [];
  try {
    return decodeValue(JSON.parse(raw), sentDecoder, "sent");
  } catch {
    return [];
  }
}

export function decodeReport(raw: string | null): SessionReport {
  if (!raw) return { commands: null };
  try {
    const r = decodeValue(JSON.parse(raw), reportDecoder, "report");
    return { commands: r.commands, ...(r.contextTokens ? { contextTokens: r.contextTokens } : {}), ...(r.contextWindow ? { contextWindow: r.contextWindow } : {}), ...(r.model ? { model: r.model } : {}) };
  } catch {
    return { commands: null };
  }
}

/** The report after one more event of a run: the commands event, else the usage. */
export function readEvent(report: SessionReport, ev: Record<string, unknown>): SessionReport {
  if (ev.type === "commands" && Array.isArray(ev.commands)) {
    const commands = ev.commands.flatMap((c: unknown) => {
      if (!c || typeof c !== "object") return [];
      const { name, description, argumentHint } = c as Record<string, unknown>;
      return typeof name === "string" ? [{ name, description: typeof description === "string" ? description : "", argumentHint: typeof argumentHint === "string" ? argumentHint : "" }] : [];
    });
    return { ...report, commands };
  }
  const next = readUsage(report, ev);
  return next === report ? report : { ...next, commands: report.commands };
}
