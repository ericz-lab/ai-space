import type { ConversationMachine } from "../../space/conversations/types.ts";
import { decodeValue, nullable, object, string } from "../../space/decode.ts";
import type { Readiness } from "../../space/model/readiness.ts";
import { groupKeyOf } from "../agent-groups.ts";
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

/** Keep the peers in their original order within each group. */
export function onlineFirst(machines: readonly ConversationMachine[]): ConversationMachine[] {
  return [...machines].sort((a, b) => Number(b.online) - Number(a.online));
}

/** Who answers when the start goes to `machine`: the same agent where that machine has it, else the `usual` one, else any; null when it offers none. */
export function agentOn(agents: AgentInfo[], machine: string | null, agent: string, usual: string): string | null {
  const there = agents.filter((a) => (a.peer ?? null) === machine).map(groupKeyOf);
  return [agent, usual].find((k) => there.includes(k)) ?? there[0] ?? null;
}

// ------------------------------------------------------------------ the project a new conversation begins in

/** The person's last choice in this browser: a project and its machine, or no project. */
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

/** What was missing when the card about it was put away (`lackOf`): it stays away for that, not for something else. */
const LATER_KEY = "shell.start.later";
export const readLater = (kv: () => KV | null = browserStorage): string => storedIn(kv).get(LATER_KEY) ?? "";
export const writeLater = (lack: string, kv: () => KV | null = browserStorage): void => (lack ? storedIn(kv).set(LATER_KEY, lack) : storedIn(kv).remove(LATER_KEY));

/** The start before a word is written. `settled` false: its project is still to be looked up (`settle`). */
export type Place = { agent: string; machine: string | null; project: ProjectView | null; settled: boolean };

/** Where the start begins: with whom its address names, else in the last project, shown at once; none known here yet, it is looked up. */
export function firstPlace(named: { agent?: string; machine?: string }, usual: string, last: LastPlace | undefined): Place {
  if (named.agent || named.machine) return { agent: named.agent ?? usual, machine: named.machine ?? null, project: null, settled: true };
  return { agent: usual, machine: last?.project ? last.machine : null, project: last?.project ?? null, settled: !!last && !last.project };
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
  const was = place.project;
  const project = was
    ? read.projects.find((p) => p.id === was.id && p.path === was.path && !p.missing)
    : recentProjects(read.projects, null, 1).find((p) => !p.missing && Date.parse(p.lastUsedAt) > Date.parse(p.createdAt));
  return project ? { ...place, project, settled: true } : nowhere;
}
