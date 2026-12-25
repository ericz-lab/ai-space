import { groupKeyOf } from "../agent-groups.ts";
import type { AgentInfo } from "../api.ts";
import type { ProjectView } from "../develop/develop-api.ts";

/** What the start's menus offer (docs/unified-shell.md#as-built-the-start): the projects, and who answers on a machine. */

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
