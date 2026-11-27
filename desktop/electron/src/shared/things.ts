/**
 * A "thing" (事) is one Orders topic: what the person asked for, its state and its result.
 * This file turns the API's topics into what the screens draw: the order of the cards, a card's
 * look, the filters and search of the All page, and the result text. Pure, no I/O.
 */
import type { StepLine } from "./thread.ts";
import type { Approval, Delegation, Topic, TopicItem, TopicState, TranscriptMessage } from "./types.ts";
import { instant } from "./time.ts";

/** needs-you first, then working, then the most recently active. */
const RANK: Record<TopicState, number> = { "needs-you": 0, working: 1, done: 2, failed: 2 };

export function sortTopics<T extends { topic: Topic } | Topic>(items: readonly T[]): T[] {
  const topicOf = (x: T): Topic => ("topic" in x ? x.topic : x) as Topic;
  return [...items].sort((a, b) => {
    const ta = topicOf(a);
    const tb = topicOf(b);
    const r = (RANK[ta.state] ?? 3) - (RANK[tb.state] ?? 3);
    if (r) return r;
    const d = (instant(tb.lastActiveAt) || 0) - (instant(ta.lastActiveAt) || 0);
    return d || tb.id - ta.id;
  });
}

// ------------------------------------------------------------------ the Director's status line

/** `〔状态: done〕` and the forms a model may write (docs/orders.md#state), as the Space reads it. */
const STATUS_LINE = /^\s*[〔[【]\s*(?:状态|狀態|status)\s*[:：]\s*(working|needs-you|done|failed)\b[^〕\]】\n]*[〕\]】]\s*$/i;

/** The reply without its status line (and the blank lines before it). */
export function stripStatus(text: string): string {
  const lines = text.replace(/\s+$/, "").split("\n");
  if (lines.length && STATUS_LINE.test(lines[lines.length - 1]!)) {
    lines.pop();
    while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  }
  return lines.join("\n");
}

/**
 * The result of a topic: the Director's last reply in the session transcript, its last text part
 * (the earlier parts restate the order and narrate the work), status line taken out. A delivered
 * delegation result (`〔Delegation #N …〕`) is the person's side of the transcript, not a reply.
 */
export function resultOf(messages: readonly TranscriptMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "ai") continue;
    const texts = (m.steps ?? []).filter((s) => s.kind === "text" && typeof s.text === "string" && stripStatus(s.text).trim()).map((s) => s.text as string);
    const text = stripStatus(texts.length ? texts[texts.length - 1]! : m.text).trim();
    if (text) return text;
  }
  return null;
}

// ------------------------------------------------------------------ plain text from Markdown

/** Markdown to quiet plain lines, for a card's thumbnail and the search: no marks, no tables' pipes. */
export function plainLines(md: string, max = 6): string[] {
  const out: string[] = [];
  let fence = false;
  for (const raw of md.split("\n")) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fence = !fence;
      continue;
    }
    let line = raw.trim();
    if (!line) continue;
    if (!fence) {
      if (/^\|?\s*:?-{2,}/.test(line)) continue; // a table's rule
      line = line
        .replace(/^#{1,6}\s+/, "")
        .replace(/^>\s?/, "")
        .replace(/^[-*+]\s+/, "· ")
        .replace(/^\d+[.)]\s+/, "")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/<[^>]+>/g, "");
      if (line.includes("|")) line = line.split("|").map((c) => c.trim()).filter(Boolean).join("  ");
      line = line.trim();
      if (!line || /^[-*_]{3,}$/.test(line)) continue;
    }
    out.push(line);
    if (out.length >= max) break;
  }
  return out;
}

/** The last thing a text says, one line: what a waiting reply asks. */
export function lastLine(md: string): string {
  const lines = plainLines(stripStatus(md), Number.MAX_SAFE_INTEGER);
  return lines[lines.length - 1] ?? "";
}

// ------------------------------------------------------------------ what a thing waits on

/**
 * What a delegate waits on is listed as `<member title>: <what>` by the Space. The agents stay
 * hidden in this client, so the member's name is taken off.
 */
export function withoutMember(line: string, delegations: readonly Delegation[] = []): string {
  for (const d of delegations) {
    for (const name of [d.to.title, d.to.role]) {
      if (name && line.startsWith(`${name}: `)) return line.slice(name.length + 2);
    }
  }
  return line;
}

/** An approval that asks to choose (AskUserQuestion), not a plain yes or no. */
export const isQuestion = (a: Approval) => !!a.questions?.length;

/**
 * What an approval asks, in plain words: the question it asks, or what the next step is (a
 * command, a change to a file, a page to open), never the command itself. `reason`: the runtime's
 * own short reason, when it gave one that reads as words.
 */
export type AskWords = { kind: "question"; text: string } | { kind: "command" | "edit" | "web" | "other"; name?: string; reason: string };

export function askWords(a: Approval): AskWords {
  const q = a.questions?.find((x) => x.question || x.header);
  if (q) return { kind: "question", text: q.question || q.header };
  const reason = /^[^{}[\]\n`$|<>]{1,200}$/.test(a.detail.trim()) ? a.detail.trim() : "";
  const tool = a.tool.replace(/^mcp__.*__/, "");
  if (/^(bash|shell|exec|exec_command|command|local_shell|run_command)$/i.test(tool)) return { kind: "command", reason };
  if (/^(write|edit|multiedit|notebookedit|apply_patch|create_file)$/i.test(tool)) {
    const name = a.title.split(/[\\/]/).pop()?.trim() ?? "";
    return { kind: "edit", ...(name && name.length <= 60 && !/[{}\n]/.test(name) ? { name } : {}), reason };
  }
  if (/^(webfetch|websearch|web_fetch|fetch)$/i.test(tool)) {
    let site = "";
    try {
      site = new URL(a.title).hostname.replace(/^www\./, "");
    } catch {
      site = "";
    }
    return { kind: "web", ...(site ? { name: site } : {}), reason };
  }
  return { kind: "other", reason };
}

// ------------------------------------------------------------------ the list on Home

export const FILTERS = ["all", "needs-you", "working", "failed"] as const;
export type Filter = (typeof FILTERS)[number];

export function matchesFilter(topic: Topic, f: Filter): boolean {
  return f === "all" || topic.state === f;
}

export function filterCounts(topics: readonly Topic[]): Record<Filter, number> {
  const out: Record<Filter, number> = { all: topics.length, "needs-you": 0, working: 0, failed: 0 };
  for (const tp of topics) if (tp.state === "needs-you" || tp.state === "working" || tp.state === "failed") out[tp.state]++;
  return out;
}

const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** Every word of the query appears in the title, what was said, or the summary. */
export function matchesSearch(topic: Topic, query: string, said = ""): boolean {
  const q = fold(query);
  if (!q) return true;
  const hay = fold(`${topic.title} ${said} ${topic.summary}`);
  return q.split(" ").every((w) => hay.includes(w));
}

/** Topics grouped in order of first appearance, keeping the input's order within a group. */
export function groupBy<T, K extends string>(items: readonly T[], key: (x: T) => K): { key: K; items: T[] }[] {
  const out: { key: K; items: T[] }[] = [];
  const at = new Map<K, number>();
  for (const x of items) {
    const k = key(x);
    let i = at.get(k);
    if (i === undefined) {
      i = out.push({ key: k, items: [] }) - 1;
      at.set(k, i);
    }
    out[i]!.items.push(x);
  }
  return out;
}

/** The most recent first. */
export function byRecent<T extends { topic: Topic } | Topic>(items: readonly T[]): T[] {
  const topicOf = (x: T): Topic => ("topic" in x ? x.topic : x) as Topic;
  return [...items].sort((a, b) => (instant(topicOf(b).lastActiveAt) || 0) - (instant(topicOf(a).lastActiveAt) || 0) || topicOf(b).id - topicOf(a).id);
}

/** Why a thing did not work, in one line: the reply's first line, or the Space's own words in ours. */
export function failReason(summary: string): string | "not-started" {
  const line = plainLines(stripStatus(summary), 1)[0] ?? "";
  if (/^The Director's turn did not start/i.test(line)) return "not-started";
  return line;
}

/**
 * A row's action: 确认 answers its one plain approval in place; 去回答 opens a thing that asks a
 * question (or waits on several things); 再试一次 sends a failed thing again.
 */
export type RowAction = "confirm" | "answer" | "retry" | null;

export type ListRow = {
  id: number;
  title: string;
  state: TopicState;
  /** The status word: needs-you with something to confirm reads 等你确认, one that only asks reads 等你回答. */
  status: TopicState | "asking";
  /** The person's words, for the quote. */
  said: string;
  /** A working thing's current step; a failed thing's reason. */
  step: StepLine | null;
  reason: string | "not-started";
  action: RowAction;
  /** The page's one ink button: the first 确认 of the list, every later one quiet. */
  ink: boolean;
  approval: Approval | null;
  at: number;
};

export function listRow(item: TopicItem): ListRow {
  const { topic, approvals } = item;
  const plain = approvals.length === 1 && !isQuestion(approvals[0]!) ? approvals[0]! : null;
  const needs = topic.state === "needs-you";
  const action: RowAction = needs ? (plain ? "confirm" : "answer") : topic.state === "failed" ? "retry" : null;
  return {
    id: topic.id,
    title: topic.title.trim() || plainLines(topic.summary, 1)[0] || `#${topic.id}`,
    state: topic.state,
    status: needs && !plain && !approvals.some((a) => !isQuestion(a)) ? "asking" : topic.state,
    said: item.said?.trim() || plainLines(stripStatus(topic.summary), 1)[0] || "",
    step: topic.state === "working" ? item.step ?? null : null,
    reason: topic.state === "failed" ? failReason(topic.summary) : "",
    action,
    ink: false,
    approval: action === "confirm" ? plain : null,
    at: instant(topic.lastActiveAt),
  };
}

/** The rows the list shows: newest first, filtered and searched, the first 确认 in ink. */
export function listRows(items: readonly TopicItem[], filter: Filter = "all", query = ""): ListRow[] {
  const rows = byRecent(items)
    .filter((i) => matchesFilter(i.topic, filter) && matchesSearch(i.topic, query, i.said))
    .map(listRow);
  const first = rows.find((r) => r.action === "confirm");
  if (first) first.ink = true;
  return rows;
}

/** The order to send again for 再试一次 / 再做一次: one still waiting, else the newest. */
export function resendTarget(orders: readonly { id: number; waiting: boolean; createdAt: string }[]): number | null {
  if (!orders.length) return null;
  const waiting = orders.filter((o) => o.waiting);
  const pool = waiting.length ? waiting : orders;
  return [...pool].sort((a, b) => (instant(b.createdAt) || 0) - (instant(a.createdAt) || 0) || b.id - a.id)[0]!.id;
}
