/**
 * The Orders window's rules without React (docs/orders.md#the-page): the shapes it reads, how the
 * topics are grouped in the left column, which delegations nest under a topic and in what order,
 * what opens first, what stays open when the list changes, the one-line summaries a delegation
 * card shows, and the command desk's rules (docs/orders.md#the-command-desk-page-as-built): unread
 * topics, search, the board's cards and counts, the composer's commands, the lead's runtime and
 * what it can take, short times. `Orders.tsx` and the window's parts draw them.
 */
import type { GoalView } from "./orders/orders-goal.ts";
import { ENDED_STATES, type DelegationView } from "../space/agents/delegation-view.ts";
import type { LeadView } from "../space/orders/service.ts";
import { stripStatus } from "../space/orders/status.ts";
import type { TopicIssue, TopicState } from "../space/orders/types.ts";
import { CHAT_EFFORTS, type ChatFeatures as RuntimeChatFeatures } from "../space/runtimes/types.ts";
import type { ChatStep, HistoryStep } from "../space/agents/steps.ts";
import { type Key, type Lang, translate } from "./messages.ts";

export type { LeadView, TopicState };
export type Permission = LeadView["permission"];
export type TopicView = { id: number; title: string; sessionId: string | null; runId: string | null; state: TopicState; summary: string; createdAt: string; lastActiveAt: string; archived: boolean; orders?: number; asking?: string[]; delegations?: DelegationView[]; full?: boolean;
  /** The topic's own model for its next turn; null: the lead's setting. */
  model?: string | null;
  /** The runtime its conversation runs on, when it has one: a model for it must be of this runtime. */
  runtime?: string;
  /** Its lead; absent only from an older Space, read as the Director. */
  lead?: LeadView;
  /** `plan`: its next turns run in plan mode. */
  mode?: "plan" | null;
  /** The effort its next turns run with; null: the runtime's default. */
  effort?: string | null;
  /** How many of its waiting orders were queued for the next turn. */
  queued?: number;
  /** How many of its orders were added to a turn that ended without reading them. */
  notRead?: number;
  /** The topic it was forked from (docs/sessions.md#forking-a-topic); `forkPending` until its first turn copied that conversation. */
  forkedFrom?: number;
  forkPending?: boolean;
  /** The GitHub issue it was opened from (docs/orders.md#issues). */
  issue?: TopicIssue;
  /** Its goal, rounds and verdicts (docs/orders.md#goals). */
  goal?: GoalView };
export type { TopicIssue };
export type OrderView = { id: number; label: string; topic: number | null; text: string; via: string | null; image?: { mime: string; bytes: number; url: string }; createdAt: string; routedBy: string | null; waiting: boolean; queued?: boolean; runId?: string | null; /** Added to a turn that ended without reading it. */ notRead?: boolean };
export type Message = { role: "user"; text: string } | { role: "ai"; text: string; steps?: HistoryStep[] };
/** An imported room's conversation (hive): read-only; the first new turn in the topic was given it. */
export type ImportedTranscript = { source: string; given: boolean; lines: { at: string; who: string; text: string }[] };
/**
 * What each runtime's chat takes (`GET /api/orders` → `capabilities`): the three the Orders page reads.
 * `fork` is left out on purpose: the page does not use it, and a Space from before it answers without it.
 */
export type ChatFeatures = Pick<RuntimeChatFeatures, "plan" | "effort" | "steer">;
/** A team member as `GET /api/team` lists it. */
export type Member = { role: string; title: string; i18n?: { zh?: { title?: string } }; agent: string; summary: string; model: string | null; permission: Permission; enabled: boolean; builtin: boolean; updatedAt: string };

/** What the window has open: nothing, a new order, a topic's conversation, one delegation of a topic, a group, or a new group. */
export type Selection = null | { kind: "new" } | { kind: "topic"; topic: number } | { kind: "delegation"; topic: number; delegation: number } | { kind: "group"; group: number } | { kind: "newGroup" };

/** A member of a group (docs/orders.md#groups): the team's name and permission, and what it does now. */
export type GroupMemberStatus = "idle" | "queued" | "working" | "waiting";
export type GroupMemberView = { role: string; agent: string; title: string; i18n?: { zh?: { title?: string } }; permission: Permission; status: GroupMemberStatus; sessionId: string | null; runId?: string; lead: boolean; missing?: true };
/** A group as `GET /api/orders` lists it. */
export type GroupView = { id: number; kind: "group"; title: string; state: TopicState; summary: string; createdAt: string; lastActiveAt: string; archived: boolean; lead: string; members: GroupMemberView[]; messages: number; asking?: string[] };
/** One row of a group's conversation: the person's words, a member's turn (queued, running, ended), or a held hand-over (`speaker: "space"`, `text` the member it was for). */
export type GroupMessageView = { id: number; speaker: string; agent?: string; text: string; status: "said" | "pending" | "running" | "done" | "error" | "stopped" | "cancelled" | "held"; trigger?: "person" | "agent"; cause?: number; runId?: string; createdAt: string; endedAt?: string; error?: string };
/** The window's three views: the topics, the board of all work, the scheduled orders. */
export type OrdersView = "topics" | "board" | "scheduled";

export const DIRECTOR_AGENT = "space/director";
/** The lead of a topic from an older Space that names none. */
export const DIRECTOR_LEAD: LeadView = { agent: DIRECTOR_AGENT, role: "director", title: "Director", i18n: { zh: { title: "总管" } }, permission: "ask" };
export const leadOf = (topic: Pick<TopicView, "lead">): LeadView => topic.lead ?? DIRECTOR_LEAD;
/** A member's or a lead's name in the panel's language. */
export const nameIn = (lang: Lang, x: { title: string; i18n?: { zh?: { title?: string } } }) => (lang === "zh" && x.i18n?.zh?.title) || x.title;
/**
 * A member's name in the language, looked up by role in the current team (so a delegation or a
 * topic stored with the English title is drawn as 工程师 in Chinese), else the stored name.
 */
export function memberName(lang: Lang, members: readonly { role: string; title: string; i18n?: { zh?: { title?: string } } }[], role: string, fallback: string): string {
  const m = role ? members.find((x) => x.role === role) : undefined;
  return m ? nameIn(lang, m) : fallback;
}

/** A delegate's name: the team member's, localized, else the delegation's stored title, role or agent. */
export const delegateLabel = (lang: Lang, members: Parameters<typeof memberName>[1], d: Pick<DelegationView, "to">) =>
  memberName(lang, members, d.to.role, d.to.title || d.to.role || d.to.agent);

/** Whether a member runs on another machine (`<peer>/<app>/<agent>`), and which. */
export const machineOf = (agent: string) => (agent.split("/").length === 3 ? agent.split("/")[0]! : "");

/** The left column's groups, in this order. */
export type TopicGroup = "needs" | "working" | "ended";
const GROUP_OF: Record<TopicState, TopicGroup> = { "needs-you": "needs", working: "working", done: "ended", failed: "ended" };
const GROUPS: TopicGroup[] = ["needs", "working", "ended"];

/** The one status glyph set of the page: a spinner, the amber question badge, a check, a red dot, a grey dot. */
export type Glyphish = "working" | "needs" | "done" | "failed" | "idle";
export const TOPIC_GLYPH: Record<TopicState, Glyphish> = { working: "working", "needs-you": "needs", done: "done", failed: "failed" };
export const DELEGATION_GLYPH: Record<DelegationView["state"], Glyphish> = { running: "working", waiting: "needs", done: "done", stopped: "idle", error: "failed", timeout: "failed", interrupted: "failed" };

const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) || 0 : 0);
const ended = (d: DelegationView) => (ENDED_STATES as readonly string[]).includes(d.state);

/** The topics under their group: needs you, working, ended (done and failed); most recently active first; empty groups left out. */
export function topicGroups(topics: TopicView[]): { group: TopicGroup; topics: TopicView[] }[] {
  const sorted = [...topics].sort((a, b) => time(b.lastActiveAt) - time(a.lastActiveAt) || b.id - a.id);
  return GROUPS.map((group) => ({ group, topics: sorted.filter((tp) => GROUP_OF[tp.state] === group) })).filter((g) => g.topics.length > 0);
}

/** The start of the local day `now` falls in. */
const dayStart = (now: number) => {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/** Ended topics split by the local day: today's and earlier ones, each most recent first. */
export function endedSplit(ended: TopicView[], now = Date.now()): { today: TopicView[]; earlier: TopicView[] } {
  const start = dayStart(now);
  return { today: ended.filter((tp) => time(tp.lastActiveAt) >= start), earlier: ended.filter((tp) => time(tp.lastActiveAt) < start) };
}
/** Earlier ended topics fold away when there are more than this many. */
export const EARLIER_FOLD = 8;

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
export function resolveSelection(sel: Selection, topics: TopicView[], groups: GroupView[] = []): Selection {
  if (!sel || sel.kind === "new" || sel.kind === "newGroup") return sel;
  if (sel.kind === "group") return groups.some((g) => g.id === sel.group) ? sel : null;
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

/** A question or a plan as plain words on one line: Markdown's heading, list and emphasis marks taken out (a lead's asking is often a Markdown plan). */
export function plainWords(text: string): string {
  return text
    .replace(/(^|\s)(?:#{1,6}|[-*+]|>)\s+/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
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

// ---------------------------------------------------------------- unread

/**
 * What the person has seen, kept in the browser: per topic the `lastActiveAt` seen when it was last
 * open, and `since`, when the record began (a topic with nothing seen is unread only when it became
 * active after that, so a first opening does not mark everything unread).
 */
export type SeenRecord = { since: string; topics: Record<string, string> };
export const SEEN_KEY = "orders-seen";
/** At most this many topics are remembered, the most recently seen kept. */
export const SEEN_MAX = 400;

export const emptySeen = (now = Date.now()): SeenRecord => ({ since: new Date(now).toISOString(), topics: {} });

/** A stored record read back; anything unusable starts a new one. */
export function parseSeen(raw: string | null, now = Date.now()): SeenRecord {
  try {
    const v = JSON.parse(raw ?? "") as SeenRecord;
    if (v && typeof v.since === "string" && v.topics && typeof v.topics === "object") return v;
  } catch { /* a new record */ }
  return emptySeen(now);
}

/** Whether a topic changed since the person last had it open. */
export const isUnread = (seen: SeenRecord, topic: Pick<TopicView, "id" | "lastActiveAt">) => time(topic.lastActiveAt) > time(seen.topics[String(topic.id)] ?? seen.since);

/** The record with a topic seen as it is now; the same record when nothing changed. */
export function markSeen(seen: SeenRecord, topic: Pick<TopicView, "id" | "lastActiveAt">): SeenRecord {
  const key = String(topic.id);
  if (seen.topics[key] === topic.lastActiveAt) return seen;
  const topics = { ...seen.topics, [key]: topic.lastActiveAt };
  const keys = Object.keys(topics);
  if (keys.length > SEEN_MAX) {
    for (const k of keys.sort((a, b) => time(topics[a]) - time(topics[b])).slice(0, keys.length - SEEN_MAX)) delete topics[k];
  }
  return { ...seen, topics };
}

/** The marker a runtime writes as the person's message when a turn was stopped ("[Request interrupted by user…]"): not the person's words. */
export const isInterruptMark = (text: string) => /^\[Request interrupted by user[^\]]*\]$/.test(text.trim());

// ---------------------------------------------------------------- orders added to a running turn

const flat = (s: string) => personWords(s).replace(/\s+/g, " ").trim();

/**
 * The orders added to a running turn (steered, or sent now from the queue) that the transcript
 * does not hold: a runtime takes them into the turn without writing them as the person's message,
 * so the page draws them itself. `after` maps the index of the history's user message that started
 * their turn (an order of the same run the transcript holds) to them; `live` are those of the turn
 * running now, apart from the message that started it.
 */
export function steeredOrders(history: Message[], orders: OrderView[], live?: { runId: string | null; message: string | null }): { after: Map<number, OrderView[]>; live: OrderView[] } {
  const users = history.map((m, i) => (m.role === "user" ? { i, text: flat(m.text) } : null)).filter((x): x is { i: number; text: string } => !!x);
  const holds = (o: OrderView) => users.filter((u) => flat(o.text) && u.text.includes(flat(o.text))).map((u) => u.i);
  const byRun = new Map<string, OrderView[]>();
  for (const o of orders) if (o.runId && !o.waiting && !o.queued && !o.notRead) byRun.set(o.runId, [...(byRun.get(o.runId) ?? []), o]);
  const after = new Map<number, OrderView[]>();
  const liveOut: OrderView[] = [];
  for (const [runId, group] of byRun) {
    const missing = group.filter((o) => !holds(o).length);
    if (!missing.length) continue;
    if (live?.runId && runId === live.runId) {
      const started = flat(live.message ?? "");
      liveOut.push(...missing.filter((o) => !(started && started.includes(flat(o.text)))));
      continue;
    }
    const anchors = group.flatMap(holds);
    if (!anchors.length) continue;
    const at = Math.max(...anchors);
    after.set(at, [...(after.get(at) ?? []), ...missing]);
  }
  return { after, live: liveOut };
}

// ---------------------------------------------------------------- a delegate's conversation

/**
 * A delegation's brief as the delegate's session holds it: the message starts (after any note the
 * platform put before it) with the header `〔Delegation #3 · from the Director〕`. The delegation's
 * id, who it names as the delegator, and the brief after the header; undefined for a message without
 * one (the person typed it in the delegate's own chat).
 */
export function parseBrief(text: string): { id: number; from: string; text: string } | undefined {
  const m = /(?:^|\n)〔Delegation #(\d+) · from ([^〕\n]+)〕[ \t]*\n?/.exec(text);
  return m ? { id: Number(m[1]), from: m[2]!.trim(), text: text.slice(m.index + m[0].length).trim() } : undefined;
}

/**
 * The messages added to a delegation (`say` notes) that none of `texts` holds (the transcript's
 * user messages; while it runs, also the run's message and its steer steps): a runtime may take
 * them into the turn without writing them down, so the page draws them itself.
 */
export function missingSays<N extends { kind: string; text: string }>(notes: N[], texts: string[]): N[] {
  const held = texts.map(flat).filter(Boolean);
  return notes.filter((n) => n.kind === "say" && !!flat(n.text) && !held.some((t) => t.includes(flat(n.text))));
}

// ---------------------------------------------------------------- search and moving through the list

/** The topics whose title or summary holds every word of the query, any case; all for an empty query. */
export function searchTopics(topics: TopicView[], query: string): TopicView[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return topics;
  return topics.filter((tp) => {
    const hay = `${tp.title}\n${tp.summary}\n${tp.lead?.title ?? ""}\n${tp.lead?.i18n?.zh?.title ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** The topics in the order the left column shows them. */
export const listOrder = (topics: TopicView[]) => topicGroups(topics).flatMap((g) => g.topics);

/** The topic before or after the open one in the list (the first or last when none is open); null when there is none. */
export function neighbourTopic(topics: TopicView[], current: number | null, step: 1 | -1): number | null {
  const ids = listOrder(topics).map((tp) => tp.id);
  if (!ids.length) return null;
  const at = current === null ? -1 : ids.indexOf(current);
  if (at < 0) return step === 1 ? ids[0]! : ids[ids.length - 1]!;
  return ids[at + step] ?? null;
}

/** The next topic that needs the person after the open one, wrapping round; null when none does. */
export function nextNeedsYou(topics: TopicView[], current: number | null): number | null {
  const needs = listOrder(topics).filter((tp) => tp.state === "needs-you").map((tp) => tp.id);
  if (!needs.length) return null;
  const at = current === null ? -1 : needs.indexOf(current);
  return needs[(at + 1) % needs.length]!;
}

// ---------------------------------------------------------------- a row's second line and short times

/** A topic row's second line: what it asks, who works on it, the orders it did not read, or how it ended, in a few words. */
export function topicLine(topic: TopicView, lang: Lang, members: Parameters<typeof memberName>[1] = []): { kind: "asking" | "working" | "ended"; text: string } {
  if (topic.state === "needs-you") return { kind: "asking", text: clip(topic.asking?.[0] ? plainWords(topic.asking[0]) : firstWords(topic.summary), 120) };
  if (topic.state === "working") {
    const d = runningDelegations(topic)[0];
    const who = d ? delegateLabel(lang, members, d) : nameIn(lang, leadOf(topic));
    return { kind: "working", text: translate(lang, "orders.row.working", { who }) };
  }
  if (topic.notRead) return { kind: "asking", text: translate(lang, "orders.row.notRead", { n: topic.notRead }) };
  return { kind: "ended", text: clip(firstWords(stripStatus(topic.summary)), 120) };
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A running turn's elapsed time as m:ss, or h:mm:ss past an hour. */
export function elapsed(startMs: number, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - startMs) / 1000));
  const h = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}

// ---------------------------------------------------------------- the lead's runtime and what it takes

/**
 * The runtime the lead's next turn runs on, as the server decides it: the conversation's, else the
 * chosen model's, else the member's team model's, else (the Director) the runtime a new conversation
 * starts on, else the agent's own runtime from the agents list. Null when nothing tells.
 */
export function leadRuntime(x: { topicRuntime?: string | null; chosenModel?: string | null; memberModel?: string | null; director?: boolean; directorRuntime?: string | null; agentRuntime?: string | null }): string | null {
  const prefix = (v?: string | null) => (v && v.includes("/") ? v.slice(0, v.indexOf("/")) : null);
  return x.topicRuntime || prefix(x.chosenModel) || prefix(x.memberModel) || (x.director ? x.directorRuntime ?? null : null) || x.agentRuntime || null;
}

/** What a runtime takes; a runtime the page does not know (or none) takes plan and effort, and an added message, as asked. */
export const featuresOf = (caps: Record<string, ChatFeatures> | undefined, runtime: string | null): ChatFeatures => (runtime && caps?.[runtime]) || { plan: true, effort: true, steer: true };

/** Claude Code's effort levels, the Server's own list (runtimes/types.ts imports nothing at run time, so it is browser-safe). */
export const EFFORTS = CHAT_EFFORTS;

/** What Enter and Alt+Enter do with the box's words while a turn runs: add to it now, or queue for the next. */
export function sendWhen(running: boolean, canSteer: boolean, alt: boolean): "now" | "queue" {
  if (!running) return "now";
  return alt || !canSteer ? "queue" : "now";
}

// ---------------------------------------------------------------- the composer's commands

export type SlashCommand = "new" | "plan" | "model" | "effort" | "to" | "stop" | "queue" | "schedule" | "rename" | "archive" | "done" | "board" | "settings" | "help";
export const SLASH_COMMANDS: SlashCommand[] = ["new", "plan", "model", "effort", "to", "stop", "queue", "schedule", "rename", "archive", "done", "board", "settings", "help"];

/**
 * Whether the person can mark a topic done (Done in the rail, `/done`): it waits for them or failed,
 * and nothing of it runs or waits on an approval (its lead's turn, a delegation). The server refuses
 * the rest (409), since the end of what runs decides the state.
 */
export function canFinish(topic: Pick<TopicView, "state" | "asking" | "delegations">, running: boolean): boolean {
  if (topic.state !== "needs-you" && topic.state !== "failed") return false;
  return !running && !topic.asking?.length && runningDelegations(topic as TopicView).length === 0;
}

/** The commands the box offers where it is (a topic or a new order, a turn running or not), filtered by what was typed after `/`. */
export function slashMatches(typed: string, where: { inTopic: boolean; running: boolean; effort: boolean; canFinish?: boolean }): SlashCommand[] {
  const q = typed.replace(/^\//, "").toLowerCase();
  return SLASH_COMMANDS.filter((c) => {
    if (c === "to" && where.inTopic) return false;
    if ((c === "rename" || c === "archive") && !where.inTopic) return false;
    if (c === "stop" && !where.running) return false;
    if (c === "done" && !(where.inTopic && where.canFinish)) return false;
    if (c === "effort" && !where.effort) return false;
    return c.startsWith(q);
  });
}

/** `/<command> <words>` typed whole: the command and its words (for /schedule and /queue); undefined for anything else. */
export function slashWithText(text: string): { command: SlashCommand; rest: string } | undefined {
  const m = /^\/([a-z]+)\s+([\s\S]+)$/.exec(text.trim());
  if (!m || !(SLASH_COMMANDS as string[]).includes(m[1]!)) return undefined;
  return { command: m[1] as SlashCommand, rest: m[2]!.trim() };
}

/** Whether the box's words are a command or a member being typed: `/…` or `@…` alone. */
export const slashQuery = (text: string) => (/^\/[a-z]*$/i.test(text) ? text : null);
export const atQuery = (text: string) => (/^@[^\s@]*$/.test(text) ? text.slice(1) : null);

/** The members `@…` names: enabled ones whose role or title starts with or contains what was typed. */
export function atMatches<M extends { role: string; title: string; i18n?: { zh?: { title?: string } }; enabled: boolean }>(members: M[], typed: string): M[] {
  const q = typed.toLowerCase();
  return members.filter((m) => m.enabled && (!q || m.role.includes(q) || m.title.toLowerCase().includes(q) || (m.i18n?.zh?.title ?? "").includes(typed)));
}

/** A member an order cannot be addressed to: one on another machine (the Director is always local). */
export const memberOff = (m: { director?: boolean; machine?: string | null }) => !m.director && !!m.machine;

/**
 * The line of a list the keyboard is on: `active`, or the next one after it in `by`'s direction that
 * can be picked, wrapping around. -1 when none can.
 */
export function pickableAt(off: boolean[], active: number, by: 1 | -1 = 1): number {
  for (let i = 0; i < off.length; i++) {
    const at = (((active + i * by) % off.length) + off.length) % off.length;
    if (!off[at]) return at;
  }
  return -1;
}

// ---------------------------------------------------------------- the board

export type BoardColumn = "needs" | "working" | "done";
/** One unit of work on the board: a topic's lead turn, or a delegation. */
export type BoardCard =
  | { kind: "lead"; key: string; column: BoardColumn; topic: TopicView; agent: string; at: string }
  | { kind: "delegation"; key: string; column: BoardColumn; topic: TopicView; delegation: DelegationView; agent: string; at: string };

const DAY = 24 * 3600_000;

/**
 * The board's cards (docs/orders.md#the-command-desk-page-as-built): each delegation that runs, waits
 * or ended in the last 24 h, and each topic's lead turn when the topic needs the person (and no
 * delegation of it waits, which would say why), works (and no delegation of it runs, which is the
 * work), or ended in the last 24 h. Needs you and working newest first; done by when it ended, newest first.
 */
export function boardCards(topics: TopicView[], now = Date.now()): Record<BoardColumn, BoardCard[]> {
  const out: Record<BoardColumn, BoardCard[]> = { needs: [], working: [], done: [] };
  for (const tp of topics) {
    const ds = tp.delegations ?? [];
    const lead = leadOf(tp);
    for (const d of ds) {
      const column: BoardColumn | null = d.state === "waiting" ? "needs" : d.state === "running" ? "working" : now - time(d.endedAt ?? d.createdAt) <= DAY ? "done" : null;
      if (!column) continue;
      out[column].push({ kind: "delegation", key: `d${d.id}`, column, topic: tp, delegation: d, agent: d.to.machine ? `${d.to.machine}/${d.to.agent}` : d.to.agent, at: column === "done" ? d.endedAt ?? d.createdAt : d.createdAt });
    }
    const waitingDelegate = ds.some((d) => d.state === "waiting");
    const runningDelegate = ds.some((d) => d.state === "running");
    const column: BoardColumn | null =
      tp.state === "needs-you" ? (waitingDelegate ? null : "needs") :
      tp.state === "working" ? (runningDelegate || waitingDelegate ? null : "working") :
      now - time(tp.lastActiveAt) <= DAY ? "done" : null;
    if (column) out[column].push({ kind: "lead", key: `t${tp.id}`, column, topic: tp, agent: lead.agent, at: tp.lastActiveAt });
  }
  for (const c of Object.keys(out) as BoardColumn[]) out[c].sort((a, b) => time(b.at) - time(a.at) || b.key.localeCompare(a.key));
  return out;
}

/** The board's header counts. */
export const boardCounts = (cards: Record<BoardColumn, BoardCard[]>) => ({ needs: cards.needs.length, working: cards.working.length, done: cards.done.length });

/** The running cards that get a live stream: the first `max` working ones. */
export const liveKeys = (cards: Record<BoardColumn, BoardCard[]>, max = 8) => new Set(cards.working.slice(0, max).map((c) => c.key));

/** A member's state on the team strip: waiting for the person, working on n things, or idle. */
export function memberState(agent: string, cards: Record<BoardColumn, BoardCard[]>): { state: "needs" | "working" | "idle"; n: number } {
  const needs = cards.needs.filter((c) => c.agent === agent).length;
  const working = cards.working.filter((c) => c.agent === agent).length;
  if (needs) return { state: "needs", n: needs };
  if (working) return { state: "working", n: working };
  return { state: "idle", n: 0 };
}

/** A monogram for a name: its first letter (upper case) or first character. */
export const monogram = (name: string) => (Array.from(name.trim())[0] ?? "?").toUpperCase();

/** The key of a word list item. */
export const KEY: Record<BoardColumn, Key> = { needs: "orders.board.needs", working: "orders.board.working", done: "orders.board.done" };

// ---------------------------------------------------------------- groups (docs/orders.md#groups)

/** The words that address every member of a group, as the server reads them. */
export const GROUP_ALL = ["all", "所有人"] as const;

/** A group member's name in the language; a member that left the team keeps its role. */
export const groupMemberName = (lang: Lang, m: Pick<GroupMemberView, "title" | "i18n" | "role">) => nameIn(lang, m) || m.role;

/** The member a row of the conversation is: the group's member by role, else (it left) its role. */
export function speakerName(lang: Lang, members: GroupMemberView[], speaker: string): string {
  const m = members.find((x) => x.role === speaker);
  return m ? groupMemberName(lang, m) : speaker;
}

/** A group's row in the left column: what it asks, who works, or its last words. */
export function groupLine(g: GroupView, lang: Lang): { kind: "asking" | "working" | "ended"; text: string } {
  if (g.state === "needs-you") return { kind: "asking", text: clip(plainWords(g.asking?.[0] ?? firstWords(g.summary)), 120) };
  const busy = g.members.find((m) => m.status === "working" || m.status === "waiting");
  if (g.state === "working" && busy) return { kind: "working", text: translate(lang, "orders.row.working", { who: groupMemberName(lang, busy) }) };
  return { kind: "ended", text: clip(firstWords(g.summary), 120) };
}

/** The groups whose title, last words or members' names hold every word of the query. */
export function searchGroups(groups: GroupView[], query: string): GroupView[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return groups;
  return groups.filter((g) => {
    const hay = `${g.title}\n${g.summary}\n${g.members.map((m) => `${m.role} ${m.title} ${m.i18n?.zh?.title ?? ""}`).join(" ")}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/**
 * The `@` being typed at the caret: the word after the last `@` before it (no space in between, the
 * `@` at the start or after a space); null when the caret is not in one.
 */
export function mentionQuery(text: string, caret: number): { start: number; typed: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|[\s(（,，、])@([^\s@]*)$/.exec(before);
  return m ? { start: before.length - m[2]!.length - 1, typed: m[2]! } : null;
}

/** A member offered by the `@` list: a group member, or everyone. */
export type MentionOption = { key: string; name: string; insert: string; hint: string; all?: boolean };

/** What `@` offers: the members whose role or name starts with or holds what was typed, then everyone. */
export function mentionOptions(members: GroupMemberView[], typed: string, lang: Lang): MentionOption[] {
  const q = typed.toLowerCase();
  const starts = (m: GroupMemberView) => m.role.startsWith(q) || m.title.toLowerCase().startsWith(q) || (m.i18n?.zh?.title ?? "").startsWith(typed);
  const out: MentionOption[] = members
    .filter((m) => !q || starts(m) || m.role.includes(q) || m.title.toLowerCase().includes(q) || (m.i18n?.zh?.title ?? "").includes(typed))
    // What starts with the typed letters first.
    .sort((a, b) => Number(starts(b)) - Number(starts(a)))
    .map((m) => {
      const name = groupMemberName(lang, m);
      // The name as typed when it is one word, else the role: the server reads either.
      return { key: m.role, name, insert: /\s/.test(name) ? m.role : name, hint: `@${m.role}` };
    });
  const allName = lang === "zh" ? "所有人" : "all";
  if (!q || GROUP_ALL.some((a) => a.startsWith(q) || a.includes(typed)) || "everyone".startsWith(q)) out.push({ key: "@all", name: translate(lang, "orders.group.all"), insert: allName, hint: translate(lang, "orders.group.allHint"), all: true });
  return out;
}

/** The text with the `@` at `start` (and what was typed after it) replaced by the member's mention and a space; the caret after it. */
export function insertMention(text: string, at: { start: number; typed: string }, insert: string): { text: string; caret: number } {
  const head = `${text.slice(0, at.start)}@${insert} `;
  const tail = text.slice(at.start + 1 + at.typed.length).replace(/^ /, "");
  return { text: head + tail, caret: head.length };
}
