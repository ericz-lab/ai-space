import { decodeValue, nullable, object, string } from "../../space/decode.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import type { Shortcut } from "../../space/interface/types.ts";
import type { Readiness } from "../../space/model/readiness.ts";
import { type AgentGroup, groupKeyOf } from "../agent-groups.ts";
import type { AgentInfo } from "../api.ts";
import { type ProjectView, projectRow } from "../develop/develop-api.ts";
import { browserStorage, type KV, storedIn } from "../storage.ts";

/** What the start's menus offer (docs/unified-shell.md#as-built-the-start): the projects, who answers on a machine, and the project a new conversation begins in. */

/** The projects by when one was last worked in, those whose folder is gone at the end. The `chosen` one is always among the first `top`. */
export function recentProjects(projects: ProjectView[], chosen: number | null, top: number): ProjectView[] {
  const order = [...projects].sort((a, b) => Number(a.missing) - Number(b.missing) || Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt) || b.id - a.id);
  const at = order.findIndex((p) => p.id === chosen);
  if (at >= top) order.splice(top - 1, 0, ...order.splice(at, 1));
  return order;
}

/** The folder `path` is in. */
export const parentOf = (path: string): string => path.replace(/[\\/]+[^\\/]+[\\/]*$/, "") || "/";

/** A path for a narrow place: its person's home as `~`, also one of another machine; of a long one only its end, which tells two apart. */
export function shortPath(path: string): string {
  const short = path.replace(/^(?:\/(?:Users|home)\/[^/]+|\/root|[A-Za-z]:\\Users\\[^\\]+)(?=[\\/]|$)/, "~");
  const end = /[\\/][^\\/]+[\\/][^\\/]+$/.exec(short)?.[0];
  return short.length > 24 && end && end.length < short.length ? `…${end}` : short;
}

/** Who answers when the start goes to `machine`: the same agent where that machine has it, else the `usual` one, else any; null when it offers none. */
export function agentOn(agents: AgentInfo[], machine: string | null, agent: string, usual: string): string | null {
  const there = agents.filter((a) => (a.peer ?? null) === machine).map(groupKeyOf);
  return [agent, usual].find((k) => there.includes(k)) ?? there[0] ?? null;
}

/** Who the list offers: those to `keep`, those in the sidebar and those a conversation was with. The rest is in All, or comes when it is needed. */
export function offered(groups: AgentGroup[], rail: string[], talks: Pick<ConversationView, "agent" | "parentId">[], keep: string[]): AgentGroup[] {
  const talked = new Set(talks.filter((c) => c.parentId === null).map((c) => c.agent));
  return groups.filter((g) => keep.includes(g.key) || talked.has(g.key) || g.machines.some((m) => rail.includes(`agent:${m.id}`)));
}

// ------------------------------------------------------------------ the first conversation

/** What a new Space's start proposes, in this order; each one's words are `talk.try.<name>.text`. */
export const EXAMPLES = ["mail", "notes", "compare", "app"] as const;
export type Example = (typeof EXAMPLES)[number];

/**
 * What stands under the box: the person's own shortcuts, or the examples, while there was no conversation yet
 * and `plain`: the assistant answers here, in no project, and nothing is said to be missing. Null for nothing,
 * also while it is not known whether there was a conversation.
 */
export function underBox(begun: boolean | null, plain: boolean, shortcuts: Shortcut[]): "examples" | "shortcuts" | null {
  if (shortcuts.length) return "shortcuts";
  return plain && begun === false ? "examples" : null;
}

/** Set once this browser saw a conversation: the examples do not come back, and the start need not wait to know. */
const BEGUN_KEY = "shell.start.begun";
export const readBegun = (kv: () => KV | null = browserStorage): boolean => storedIn(kv).get(BEGUN_KEY) !== null;
export const writeBegun = (kv: () => KV | null = browserStorage): void => storedIn(kv).set(BEGUN_KEY, "1");

/** Set once the Space said that it does not offer to connect other devices (any more): this browser need not ask again. */
const OFFER_KEY = "shell.start.devices";
export const readOfferOver = (kv: () => KV | null = browserStorage): boolean => storedIn(kv).get(OFFER_KEY) !== null;
export const writeOfferOver = (kv: () => KV | null = browserStorage): void => storedIn(kv).set(OFFER_KEY, "over");

// ------------------------------------------------------------------ the project a new conversation begins in

/** The person's last choice in this browser: a machine (null: this one) and a project on it, or none. */
export type LastPlace = { machine: string | null; project: ProjectView | null };
const lastPlace = object({ machine: nullable(string), project: nullable(projectRow) });
const LAST_KEY = "shell.start.last";

/** Undefined when nothing was chosen here yet. */
export function readLast(kv: () => KV | null = browserStorage): LastPlace | undefined {
  const raw = storedIn(kv).getJson(LAST_KEY);
  if (raw === undefined) return undefined;
  try {
    return decodeValue(raw, lastPlace, "the last project");
  } catch {
    return undefined;
  }
}
export const writeLast = (last: LastPlace, kv: () => KV | null = browserStorage): void => storedIn(kv).setJson(LAST_KEY, last);

/** What is missing on a machine, as `machine:state`; "" while a message may go. */
export const lackOf = (r: Pick<Readiness, "machine" | "state" | "canSend">): string => (r.canSend ? "" : `${r.machine}:${r.state}`);

/** Whether the card about `lack` stands on the page: not once it was put away for that, nor once the person has messages sent all the same. */
export const cardOpen = (lack: string, later: string, anyway: string): boolean => lack !== "" && lack !== later && lack !== anyway;

/** What was missing when the card about it was put away (`lackOf`): it stays away for that, not for something else. */
const LATER_KEY = "shell.start.later";
export const readLater = (kv: () => KV | null = browserStorage): string => storedIn(kv).get(LATER_KEY) ?? "";
export const writeLater = (lack: string, kv: () => KV | null = browserStorage): void => (lack ? storedIn(kv).set(LATER_KEY, lack) : storedIn(kv).remove(LATER_KEY));

/** The start before a word is written. `settled` false: its project is still to be looked up (`settle`). */
export type Place = { agent: string; machine: string | null; project: ProjectView | null; settled: boolean; /** The person chose another machine and no project on it: none is looked up. */ bare?: true };

/** Where the start begins: with whom its address names, else in the last project, shown at once; none known here yet, it is looked up. */
export function firstPlace(named: { agent?: string; machine?: string }, usual: string, last: LastPlace | undefined): Place {
  if (named.agent || named.machine) return { agent: named.agent ?? usual, machine: named.machine ?? null, project: null, settled: true };
  // Another machine is still to be found there (`settle`).
  if (last?.machine && !last.project) return { agent: usual, machine: last.machine, project: null, settled: false, bare: true };
  return { agent: usual, machine: last?.machine ?? null, project: last?.project ?? null, settled: !!last && !last.project };
}

/**
 * `place` once its machine's projects are read: the project as it is now, or the newest one worked in where
 * none was chosen here yet. One that is gone, or whose machine does not answer, leaves the `usual` agent here.
 */
export function settle(place: Place, read: { projects: ProjectView[] | null; failed: boolean }, online: boolean, usual: string): Place {
  if (place.settled) return place;
  const nowhere: Place = { agent: usual, machine: null, project: null, settled: true };
  if (!online || (!read.projects && read.failed)) return nowhere;
  if (!read.projects) return place;
  if (place.bare) return { agent: place.agent, machine: place.machine, project: null, settled: true };
  const was = place.project;
  const project = was
    ? read.projects.find((p) => p.id === was.id && p.path === was.path && !p.missing)
    : recentProjects(read.projects, null, 1).find((p) => !p.missing && Date.parse(p.lastUsedAt) > Date.parse(p.createdAt));
  return project ? { ...place, project, settled: true } : nowhere;
}
