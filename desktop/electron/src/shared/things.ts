/**
 * A "thing" (事) is one Orders topic: what the person asked for, its state and its result.
 * This file turns the API's topics into what the screens draw: the order of the cards, a card's
 * look, the filters and search of the All page, and the result text. Pure, no I/O.
 */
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

// ------------------------------------------------------------------ cards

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

export type CardKind = "confirm" | "running" | "done" | "failed";

export type Card = {
  id: number;
  title: string;
  kind: CardKind;
  state: TopicState;
  /** What it asks, for a needs-you card. */
  question: string;
  /** The approval its 确认 / 取消 answer: a plain one (no questions to choose from) only. */
  approval: Approval | null;
  /** Why it did not work, for a failed card. */
  reason: string;
  /** A few quiet lines of the result, for the thumbnail. */
  preview: string[];
  /** Last activity, ms. */
  at: number;
};

const KIND: Record<TopicState, CardKind> = { "needs-you": "confirm", working: "running", done: "done", failed: "failed" };

export function questionOf(item: TopicItem): string {
  const { topic, approvals } = item;
  const a = approvals[0];
  if (a) return a.questions?.[0]?.question || a.title || a.detail || "";
  const asking = topic.asking?.find((x) => x.trim());
  if (asking) return withoutMember(asking, topic.delegations);
  return lastLine(topic.summary);
}

export function toCard(item: TopicItem): Card {
  const { topic, approvals } = item;
  const kind = KIND[topic.state] ?? "done";
  const plain = approvals.find((a) => !a.questions?.length) ?? null;
  return {
    id: topic.id,
    title: topic.title.trim() || plainLines(topic.summary, 1)[0] || `#${topic.id}`,
    kind,
    state: topic.state,
    question: kind === "confirm" ? questionOf(item) : "",
    // Only when exactly one thing waits: the card's two buttons must answer what it shows.
    approval: kind === "confirm" && approvals.length === 1 && plain ? plain : null,
    reason: kind === "failed" ? plainLines(stripStatus(topic.summary), 1)[0] ?? "" : "",
    preview: plainLines(stripStatus(topic.summary), 6),
    at: instant(topic.lastActiveAt),
  };
}

// ------------------------------------------------------------------ the All page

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

/** The most recent first, for the All page's list. */
export function byRecent(topics: readonly Topic[]): Topic[] {
  return [...topics].sort((a, b) => (instant(b.lastActiveAt) || 0) - (instant(a.lastActiveAt) || 0) || b.id - a.id);
}

/** The order to send again for 再试一次 / 再做一次: one still waiting, else the newest. */
export function resendTarget(orders: readonly { id: number; waiting: boolean; createdAt: string }[]): number | null {
  if (!orders.length) return null;
  const waiting = orders.filter((o) => o.waiting);
  const pool = waiting.length ? waiting : orders;
  return [...pool].sort((a, b) => (instant(b.createdAt) || 0) - (instant(a.createdAt) || 0) || b.id - a.id)[0]!.id;
}
