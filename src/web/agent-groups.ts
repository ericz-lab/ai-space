import type { AgentInfo } from "./api.ts";
import type { ConversationView } from "../space/conversations/types.ts";
import { stored } from "./storage.ts";

/**
 * One tile per agent, whatever the number of machines it runs on (docs/peers.md#agents-on-several-machines).
 * An app deployed on this machine and on peers declares the same agents under the same `app/name`
 * on each; the panel groups them: the local one (else the first peer's) stands for the group on
 * the screens, in the library and in the chat's agent list, and the chat picks the machine.
 * Chat routes, sessions and runs stay per machine, so every variant keeps its own id.
 * Pure functions over the catalogue; App.tsx and Chat.tsx hold the state.
 */

export type AgentGroup = {
  /** `<app>/<name>`, the same on every machine. */
  key: string;
  /** The variant that stands for the group: the local one, else the first peer that answers, else the first listed. */
  primary: AgentInfo;
  /** Every machine's variant, the local one first, then the peers in the catalogue's order. */
  machines: AgentInfo[];
};

export const groupKeyOf = (a: Pick<AgentInfo, "app" | "name">) => `${a.app}/${a.name}`;

/** Groups in the order their first variant has in the catalogue; within a group the local variant comes first. */
export function groupAgents(agents: AgentInfo[]): AgentGroup[] {
  const byKey = new Map<string, AgentGroup>();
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

/** A conversation counts half as much after this long. */
const HALF_LIFE = 7 * 86_400_000;

/**
 * The agents the person uses most first, by their conversations on every machine: how many, and how
 * lately. One another agent started does not count. Those never used keep their order. `keep`
 * (the usual agent, the chosen one) are always among the first `top`.
 */
export function byUse<T extends { key: string }>(groups: T[], talks: Pick<ConversationView, "agent" | "parentId" | "railParentId" | "lastActiveAt">[], now: number, top: number, keep: string[]): T[] {
  const use = new Map<string, number>();
  for (const c of talks) if (c.parentId === null && !c.railParentId) use.set(c.agent, (use.get(c.agent) ?? 0) + 0.5 ** (Math.max(0, now - c.lastActiveAt) / HALF_LIFE));
  const order = [...groups].sort((a, b) => (use.get(b.key) ?? 0) - (use.get(a.key) ?? 0));
  const held = order.slice(top).filter((g) => keep.includes(g.key));
  if (!held.length) return order;
  const first = order.slice(0, top);
  for (let i = first.length - 1, out = held.length; i >= 0 && out > 0; i--) if (!keep.includes(first[i]!.key)) (first.splice(i, 1), out--);
  first.push(...held);
  return [...first, ...order.filter((g) => !first.includes(g))];
}

/** The group an agent (any of its variants) belongs to, or a group of itself alone when it is outside the catalogue. */
export function groupOf(groups: AgentGroup[], a: Pick<AgentInfo, "app" | "name">): AgentGroup | undefined {
  const key = groupKeyOf(a);
  return groups.find((g) => g.key === key);
}

/** The group whose variant carries this id. */
export function groupById(groups: AgentGroup[], id: string): AgentGroup | undefined {
  return groups.find((g) => g.machines.some((m) => m.id === id));
}

const MACHINE_KEY = "chat-machine:";

/** The machine the person last chose for this agent, as the peer's name, or "" for this machine; unset when never chosen. */
export function rememberedMachine(key: string): string | undefined {
  return stored.get(MACHINE_KEY + key) ?? undefined;
}

export function rememberMachine(key: string, peer: string | undefined): void {
  stored.set(MACHINE_KEY + key, peer ?? "");
}

/**
 * The variant a tile opens: the machine chosen last time when it is still listed and answering,
 * else the primary. The choice is kept, so it comes back once that machine answers again.
 */
export function preferredMachine(g: AgentGroup, remembered: string | undefined = rememberedMachine(g.key)): AgentInfo {
  if (remembered === undefined) return g.primary;
  const m = g.machines.find((x) => (x.peer ?? "") === remembered);
  return m && !m.stale ? m : g.primary;
}

/** One avatar of the chat's avatar bar on a phone: `agent` is the variant a tap opens, `ids` every variant with a conversation, and the shown one. */
export type ConversationTab = { key: string; agent: AgentInfo; ids: string[] };

/**
 * The avatar bar: one avatar per agent with an open conversation, however many machines it has
 * one on, as the sidebar lists the agents once; the machine is picked in the chat's head. The
 * shown agent always has its avatar, a new conversation before its first message too, since on a
 * phone the bar is the one place its icon shows. A tap opens the variant shown now, else the
 * machine chosen last while it answers, else the first answering one with a conversation, else the
 * first. Avatars keep the order their agents' first conversations have; the shown agent without
 * one comes last, where its conversation goes once it starts.
 */
export function conversationTabs(open: AgentInfo[], shown: AgentInfo, remembered: (key: string) => string | undefined = rememberedMachine): ConversationTab[] {
  const byKey = new Map<string, AgentInfo[]>();
  for (const a of [...open, shown]) {
    const key = groupKeyOf(a);
    const variants = byKey.get(key);
    if (!variants) byKey.set(key, [a]);
    else if (!variants.some((v) => v.id === a.id)) variants.push(a);
  }
  return [...byKey].map(([key, variants]) => {
    const peer = remembered(key);
    const agent =
      variants.find((v) => v.id === shown.id) ??
      (peer === undefined ? undefined : variants.find((v) => (v.peer ?? "") === peer && !v.stale)) ??
      variants.find((v) => !v.stale) ??
      variants[0]!;
    return { key, agent, ids: variants.map((v) => v.id) };
  });
}

/**
 * Screen items with every agent key pointed at its group's primary and repeats dropped, so a
 * layout pinned before the grouping (one key per machine) shows one tile; keys of agents the
 * catalogue does not list are kept as they are.
 */
export function canonicalItems(items: string[], groups: AgentGroup[]): string[] {
  const out: string[] = [];
  for (const key of items) {
    const id = key.startsWith("agent:") ? key.slice("agent:".length) : undefined;
    const g = id ? groupById(groups, id) : undefined;
    const next = g ? `agent:${g.primary.id}` : key;
    if (!out.includes(next)) out.push(next);
  }
  return out;
}
