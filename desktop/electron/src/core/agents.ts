/**
 * One agent across machines, the web panel's rules (src/web/agent-groups.ts, docs/peers.md#agents-on-several-machines):
 * the catalogue lists the same `app/name` agent once per machine; the client shows it once, the
 * local variant (else the first peer that answers) standing for the group, and the chat picks the
 * machine. Every variant keeps its own id, sessions and routes.
 */

export type Variant = { id: string; app: string; name: string; peer?: string; stale?: boolean };

export type AgentGroup<T extends Variant = Variant> = {
  /** `<app>/<name>`, the same on every machine. */
  key: string;
  /** The variant that stands for the group. */
  primary: T;
  /** Every machine's variant, the local one first, then the peers in the catalogue's order. */
  machines: T[];
};

export const groupKeyOf = (a: Pick<Variant, "app" | "name">) => `${a.app}/${a.name}`;

/** Groups in the order their first variant has in the catalogue; within a group the local variant comes first. */
export function groupAgents<T extends Variant>(agents: T[]): AgentGroup<T>[] {
  const byKey = new Map<string, AgentGroup<T>>();
  for (const a of agents) {
    const key = groupKeyOf(a);
    const g = byKey.get(key);
    if (!g) byKey.set(key, { key, primary: a, machines: [a] });
    else if (!a.peer && g.primary.peer) {
      g.primary = a;
      g.machines.unshift(a);
    } else {
      g.machines.push(a);
      // An offline peer does not stand for the group while another peer answers.
      if (g.primary.peer && g.primary.stale && !a.stale) g.primary = a;
    }
  }
  return [...byKey.values()];
}

/** The agent ids every variant stands for: a variant's id maps to its group's primary. */
export function primaryIds(groups: AgentGroup[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const g of groups) for (const m of g.machines) out.set(m.id, g.primary.id);
  return out;
}
