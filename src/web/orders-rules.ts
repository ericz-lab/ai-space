/**
 * The Orders window's rules without React (docs/orders.md#the-page): the shapes it reads, how the
 * topics are grouped in the left column, which delegations nest under a topic and in what order,
 * what opens first, what stays open when the list changes, and the one-line summaries a delegation
 * card shows. `Orders.tsx` and the window's parts draw them.
 */
import { ENDED_STATES, type DelegationView } from "../space/agents/delegation-view.ts";
import { stripStatus } from "../space/orders/status.ts";
import type { ChatStep, HistoryStep } from "./chat-steps.ts";

export type TopicState = "working" | "needs-you" | "done" | "failed";
export type TopicView = { id: number; title: string; sessionId: string | null; runId: string | null; state: TopicState; summary: string; createdAt: string; lastActiveAt: string; archived: boolean; orders?: number; asking?: string[]; delegations?: DelegationView[]; full?: boolean;
  /** The topic's own model for its next turn; null: the Director's setting. */
  model?: string | null;
  /** The runtime its conversation runs on, when it has one: a model for it must be of this runtime. */
  runtime?: string };
export type OrderView = { id: number; label: string; topic: number | null; text: string; via: string | null; image?: { mime: string; bytes: number; url: string }; createdAt: string; routedBy: string | null; waiting: boolean };
export type Message = { role: "user"; text: string } | { role: "ai"; text: string; steps?: HistoryStep[] };
/** An imported room's conversation (hive): read-only; the first new turn in the topic was given it. */
export type ImportedTranscript = { source: string; given: boolean; lines: { at: string; who: string; text: string }[] };

/** What the window has open: nothing, a new order, a topic's conversation, or one delegation of a topic. */
export type Selection = null | { kind: "new" } | { kind: "topic"; topic: number } | { kind: "delegation"; topic: number; delegation: number };

/** The left column's groups, in this order. */
export type TopicGroup = "needs" | "working" | "ended";
const GROUP_OF: Record<TopicState, TopicGroup> = { "needs-you": "needs", working: "working", done: "ended", failed: "ended" };
const GROUPS: TopicGroup[] = ["needs", "working", "ended"];

/** The `status` dot's class for a topic's and a delegation's state. */
export const TOPIC_DOT: Record<TopicState, string> = { working: "ok", "needs-you": "paused", done: "", failed: "down" };
export const DELEGATION_DOT: Record<DelegationView["state"], string> = { running: "ok", waiting: "paused", done: "", stopped: "", error: "down", timeout: "down", interrupted: "down" };

const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) || 0 : 0);
const ended = (d: DelegationView) => (ENDED_STATES as readonly string[]).includes(d.state);

/** The topics under their group: needs you, working, ended (done and failed); most recently active first; empty groups left out. */
export function topicGroups(topics: TopicView[]): { group: TopicGroup; topics: TopicView[] }[] {
  const sorted = [...topics].sort((a, b) => time(b.lastActiveAt) - time(a.lastActiveAt) || b.id - a.id);
  return GROUPS.map((group) => ({ group, topics: sorted.filter((tp) => GROUP_OF[tp.state] === group) })).filter((g) => g.topics.length > 0);
}

const rank = (d: DelegationView) => (d.state === "waiting" ? 0 : d.state === "running" ? 1 : 2);

/** A topic's delegations: waiting first, then running (each newest started first), then ended ones by when they ended, newest first. */
export function orderDelegations(delegations: DelegationView[]): DelegationView[] {
  return [...delegations].sort((a, b) =>
    rank(a) - rank(b) ||
    (rank(a) === 2 ? time(b.endedAt ?? b.createdAt) - time(a.endedAt ?? a.createdAt) : time(b.createdAt) - time(a.createdAt)) ||
    b.id - a.id);
}

/** The delegations nested under a topic's row: those that have not ended, in `orderDelegations`' order. */
export const runningDelegations = (topic: TopicView) => orderDelegations(topic.delegations ?? []).filter((d) => !ended(d));

/** What a wide window opens first: the first topic that needs the person, else the first working one, else the most recent. */
export function defaultTopic(topics: TopicView[]): number | null {
  const groups = topicGroups(topics);
  return groups[0]?.topics[0]?.id ?? null;
}

/**
 * What stays open once the list changed: a topic that left it (archived, deleted) closes, and a
 * delegation its topic no longer lists falls back to the topic.
 */
export function resolveSelection(sel: Selection, topics: TopicView[]): Selection {
  if (!sel || sel.kind === "new") return sel;
  const topic = topics.find((tp) => tp.id === sel.topic);
  if (!topic) return null;
  if (sel.kind === "delegation" && !(topic.delegations ?? []).some((d) => d.id === sel.delegation)) return { kind: "topic", topic: topic.id };
  return sel;
}

/** The Director's words without the status line, also while it is still being written. */
export const liveWords = (text: string) => stripStatus(text).replace(/(^|\n)[ \t]*[〔【[][ \t]*(?:状态?|狀態?|s(?:t(?:a(?:t(?:u(?:s)?)?)?)?)?)?(?:[ \t]*[:：][^\n〕\]】]{0,20})?$/i, "");
/** A person's message without the order labels the turn message carries. */
export const personWords = (text: string) => text.replace(/^〔Order #\d+[^〕]*〕\n?/gm, "").trim();

/** The first line of a text that has words, without a Markdown heading's, list's, bold or code mark. */
export function firstWords(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.trim().replace(/^(?:#{1,6}\s+|[-*+]\s+|>\s*)/, "").replace(/\*\*|__|`/g, "").trim();
}

/** A run's latest step as one line: a tool's or an approval's name, else the first line of its text. */
export function stepLine(steps: ChatStep[]): string {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    const line = s.kind === "tool" || s.kind === "approval" ? s.name.trim() || firstWords(s.text) : s.kind === "delegation" ? "" : firstWords(s.text) || s.name.trim();
    if (line) return line;
  }
  return "";
}

/** An ended delegation's result as one line: the first line of its last result note. */
export function resultLine(d: DelegationView): string {
  const result = d.notes.findLast((n) => n.kind === "result");
  return result ? firstWords(result.text) : "";
}
