import type { ConversationList, ConversationView } from "../conversations/types.ts";
import { clip } from "../text.ts";
import { WORK_VERSION, type WorkGlance, type WorkGroup, type WorkList, type WorkTask } from "./types.ts";

/** The conversation list read as work (docs/work.md): what waits for the person, what runs, what ended lately. Pure. */

/** What ended longer ago is not "lately". */
export const LATELY_MS = 24 * 60 * 60_000;
const MOST: Record<WorkGroup, number> = { waiting: 50, running: 50, done: 20 };

/** `GET /api/conversations`, or what a page keeps of it. */
type Lists = Pick<ConversationList, "conversations" | "machines" | "outside">;

/** The conversations, and the sessions from outside ai-space, which are work too. */
export const allWork = (list: Lists): ConversationView[] => (list.outside?.length ? [...list.conversations, ...list.outside] : list.conversations);

type At = {
  /** What this machine calls itself. */
  here: string;
  now: number;
};

const iso = (ms: number) => new Date(ms).toISOString();
const sinceOf = (c: ConversationView) => c.since ?? c.lastActiveAt;

function groupOf(c: ConversationView, now: number): WorkGroup | null {
  if (c.state === "needs-you") return "waiting";
  if (c.state === "working") return "running";
  return c.runId && now - c.lastActiveAt < LATELY_MS ? "done" : null;
}

/** The conversations each one was started from, nearest first. */
function above(c: ConversationView, byId: ReadonlyMap<string, ConversationView>): ConversationView[] {
  const out: ConversationView[] = [];
  for (let at = byId.get(c.parentId ?? c.railParentId ?? ""); at && at !== c && !out.includes(at); at = byId.get(at.parentId ?? at.railParentId ?? "")) out.push(at);
  return out;
}

/** Every conversation that is work, by its group, newest first. */
export function workGroups(conversations: ConversationView[], now: number): Record<WorkGroup, ConversationView[]> {
  const byId = new Map(conversations.map((c) => [c.id, c]));
  const out: Record<WorkGroup, ConversationView[]> = { waiting: [], running: [], done: [] };
  for (const c of conversations) {
    const group = c.archived ? null : groupOf(c, now);
    if (!group) continue;
    // Nobody talks with it here; what only the person can answer, or a delegate of theirs asks, is still theirs.
    if (c.quiet && !(group === "waiting" && (c.ask?.own || c.railParentId))) continue;
    const over = above(c, byId);
    // What a topic's delegate asks on its own machine is among what the topic asks.
    if (group === "waiting" && over.some((p) => p.source === "topic" && p.state === "needs-you" && p.machine === c.machine)) continue;
    if (group === "running" && over.some((p) => p.state === "working" || p.state === "needs-you")) continue;
    if (group === "done" && over.length) continue;
    out[group].push(c);
  }
  // A topic that waits only for what a delegate asks on another machine: that one says what.
  const told = new Set(out.waiting.flatMap((c) => above(c, byId)));
  out.waiting = out.waiting.filter((c) => c.ask || c.source !== "topic" || !told.has(c));
  for (const list of Object.values(out)) list.sort((a, b) => sinceOf(b) - sinceOf(a));
  return out;
}

/** The page that shows a conversation: what it asks, where that is known, else the conversation itself; one from outside ai-space has only the first. */
export const workUrl = (c: Pick<ConversationView, "id" | "ask"> & Partial<Pick<ConversationView, "source">>): string => `/#/${c.ask || c.source === "outside" ? "work" : "talk"}/${encodeURIComponent(c.id)}`;

function taskOf(c: ConversationView, group: WorkGroup, list: Lists, at: At): WorkTask {
  const machine = c.machine === null ? undefined : list.machines.find((m) => m.name === c.machine);
  const heard = c.machine === null ? at.now : (machine?.heardAt ?? null);
  return {
    id: c.id,
    group,
    machine: c.machine,
    place: c.machine ?? at.here,
    online: c.machine === null || machine?.online === true,
    heardAt: heard === null ? null : iso(heard),
    title: clip(c.title.replace(/\s+/g, " ").trim(), 200),
    project: c.project ?? null,
    agent: c.agent,
    since: iso(sinceOf(c)),
    ...(group === "waiting" && c.ask ? { ask: { kind: c.ask.kind, text: c.ask.text, ...(c.ask.zh ? { zh: c.ask.zh } : {}), count: c.ask.count } } : {}),
    ...(group === "running" && c.plan ? { plan: c.plan } : {}),
    ...(group === "done" ? { outcome: c.state === "failed" ? ("failed" as const) : c.stopped ? ("stopped" as const) : ("done" as const) } : {}),
    unread: c.unread,
    ...(c.source === "outside" ? { outside: true as const } : {}),
    url: workUrl(c),
  };
}

export function workList(list: Lists, at: At): WorkList {
  const groups = workGroups(allWork(list), at.now);
  const tasks = (g: WorkGroup) => groups[g].slice(0, MOST[g]).map((c) => taskOf(c, g, list, at));
  return {
    ...glanceOf(groups, at.now),
    machines: [
      { name: null, title: at.here, online: true, heardAt: iso(at.now) },
      ...list.machines.map((m) => ({ name: m.name, title: m.name, online: m.online, heardAt: m.heardAt === null ? null : iso(m.heardAt), ...(m.error ? { error: m.error } : {}) })),
    ],
    waiting: tasks("waiting"),
    running: tasks("running"),
    done: tasks("done"),
  };
}

const glanceOf = (groups: Record<WorkGroup, unknown[]>, now: number): WorkGlance => ({ ok: true, version: WORK_VERSION, asOf: iso(now), counts: { waiting: groups.waiting.length, running: groups.running.length, done: groups.done.length } });

/** The counts alone: nothing in it is private. */
export const workGlance = (list: Lists, now: number): WorkGlance => glanceOf(workGroups(allWork(list), now), now);

/** One conversation as a task, whether or not the list has it. */
export function workTask(id: string, list: Lists, at: At): WorkTask | undefined {
  const c = allWork(list).find((x) => x.id === id);
  return c && taskOf(c, groupOf(c, at.now) ?? "done", list, at);
}
