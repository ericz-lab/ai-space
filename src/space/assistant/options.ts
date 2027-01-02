import { type ChoiceOption, type LocalAgentChoices, supportsChatImages } from "../agents/api.ts";
import type { PeerSnapshot } from "../peers/client.ts";
import { gatewayModelGone, gatewayModelOf, type GatewayChoices } from "../runtimes/gateway-models.ts";
import { SPACE_APP } from "../space-app.ts";
import { DEVELOPER_NAME, ENGINEER_NAME } from "../agents/builtin.ts";
import type { AssistantChoice } from "./store.ts";

/**
 * What an app agent's chat may run on, for the panel's agent chat and the assistant widget
 * (docs/assistant.md#choices-and-options): the machines that have the agent, this one first, then
 * the peers whose snapshot lists the same `app/agent`; each machine's model options as
 * `GET /api/agents` lists them (this machine's own values, a peer's from its snapshot); and what is
 * in effect: the person's stored pick, else the agent's declaration, else the Space's default.
 */

export type MachineOptions = {
  /** "" for this machine, else the peer's name: what a pick stores and the chat routes are reached by. */
  machine: string;
  /** The name to show: this machine's `SPACE_NAME`, or the peer's. */
  name: string;
  local: boolean;
  /** False for a peer that does not answer; its entry is its last snapshot. */
  online: boolean;
  /** Why an offline peer is offline. */
  reason?: string;
  /** The runtime a new chat starts on when nothing names a model. */
  runtime: string;
  /** What runs when nothing names a model; a peer's is its own to resolve, so its `model` is absent and its source `default`. */
  default: LocalAgentChoices["default"];
  /** The runtime/tier values, each with whether a turn on it takes images; null from an older peer that lists none. */
  models: ChoiceOption[] | null;
  /** The machine's model gateway's own models, which a pick may name too (docs/model-gateway.md#in-a-conversation); absent when it offers none. */
  gateway?: GatewayChoices;
};

export type FallbackReason = "machine-gone" | "machine-offline" | "model-gone" | "model-unavailable";

export type Effective = {
  machine: string;
  runtime: string;
  /** The value a chat request names as `model`; "" names none: the agent's default on that machine. */
  model: string;
  /** What decided the model: the person's pick, the agent's (or app's) declaration, or the Space's default. */
  source: "choice" | "manifest" | "default";
  /** A stored pick that is no longer offered, and why; what is in effect is the next layer. */
  fallback?: { machine: string; model: string; reason: FallbackReason };
};

/** The part of the peer hub (peers/hub.ts) this reads. */
export type PeerSource = {
  names(): string[];
  get(name: string): { health(): string; error: string | undefined; snapshot: Pick<PeerSnapshot, "agents" | "implicitAgents" | "inventory"> | undefined } | undefined;
};

export type OptionSources = {
  /** This machine's name, to show. */
  name: string;
  local: (app: string, agent: string) => LocalAgentChoices | undefined;
  peers?: PeerSource;
};

/**
 * Every machine with the agent `app/agent`: this one first, then the peers in the hub's order. Empty when none has it.
 * The Developer is not in a peer's snapshot; it has the models and the default of that Space's Engineer.
 */
export function machinesFor(src: OptionSources, app: string, agent: string): MachineOptions[] {
  const out: MachineOptions[] = [];
  const own = src.local(app, agent);
  if (own) out.push({ machine: "", name: src.name, local: true, online: true, runtime: own.runtime, default: own.default, models: own.models, ...(own.gateway ? { gateway: own.gateway } : {}) });
  for (const peer of src.peers?.names() ?? []) {
    const client = src.peers?.get(peer);
    const snap = client?.snapshot;
    const listed = app === SPACE_APP && agent === DEVELOPER_NAME ? ENGINEER_NAME : agent;
    // An app without an agent is talked to through its assistant, which a snapshot keeps apart.
    const view = [...(snap?.agents ?? []), ...(snap?.implicitAgents ?? [])].find((a) => a.app === app && a.name === listed);
    if (!client || !snap || !view) continue;
    const online = client.health() === "ok";
    // The peer's runtimes by kind, from its inventory, for the images rule; an older peer without one: no images.
    const kindOf = (runtime: string) => snap.inventory?.clis.find((c) => c.runtimes.includes(runtime))?.kind;
    const runtime = view.runtime ?? "";
    out.push({
      machine: peer,
      name: peer,
      local: false,
      online,
      ...(online ? {} : { reason: client.error || "the peer has not answered since this Space started" }),
      runtime,
      default: { runtime, source: "default" },
      models: view.modelOptions ? view.modelOptions.map((o) => ({ ...o, images: supportsChatImages(kindOf(o.runtime), true) })) : null,
      ...(view.gateway ? { gateway: view.gateway } : {}),
    });
  }
  return out;
}

/** What a machine offers under a pick's value: a runtime's tier, or a model of its gateway on a harness it has. */
function offered(m: MachineOptions, value: string): { runtime: string; unavailable?: string } | undefined {
  const tier = m.models?.find((x) => x.value === value);
  if (tier) return tier;
  const id = gatewayModelOf(value);
  const runtime = value.slice(0, value.indexOf("/"));
  const at = id ? m.gateway?.models.find((x) => x.model === id) : undefined;
  // An older peer has the one runtime its values name.
  if (!at || (at.value !== value && (!m.gateway?.runs?.[runtime] || m.gateway.runs[runtime] === m.gateway.missing))) return undefined;
  // Claude Code does not speak the API of every vendor.
  if (at.only && m.gateway?.runs?.[runtime] && m.gateway.runs[runtime] !== at.only) return undefined;
  return { runtime };
}

/** What a new chat runs on, given the machines (non-empty) and the stored pick. */
export function effectiveChoice(machines: MachineOptions[], choice: Pick<AssistantChoice, "machine" | "model"> | undefined): Effective {
  const byDefault = (m: MachineOptions): Effective => ({ machine: m.machine, runtime: m.default.runtime, model: "", source: m.default.source });
  const first = machines.find((m) => m.online) ?? machines[0]!;
  if (!choice) return byDefault(first);
  const fallback = (m: MachineOptions, reason: FallbackReason): Effective => ({ ...byDefault(m), fallback: { machine: choice.machine, model: choice.model, reason } });
  const m = machines.find((x) => x.machine === choice.machine);
  if (!m) return fallback(first, "machine-gone");
  if (!m.online) return fallback(first, "machine-offline");
  if (!choice.model) return byDefault(m);
  const o = offered(m, choice.model);
  if (!o) return fallback(m, "model-gone");
  if (o.unavailable) return fallback(m, "model-unavailable");
  return { machine: m.machine, runtime: o.runtime, model: choice.model, source: "choice" };
}

/** Why a pick cannot be stored, or null when it can: a listed machine, and the default or one of its offered models. */
export function pickError(machines: MachineOptions[], pick: { machine: string; model: string }): string | null {
  const m = machines.find((x) => x.machine === pick.machine);
  if (!m) return pick.machine ? `${pick.machine} has no such agent` : "this machine has no such agent";
  if (!pick.model) return null;
  const o = offered(m, pick.model);
  const gateway = gatewayModelOf(pick.model);
  if (!o) return gateway ? gatewayModelGone(gateway) : `${pick.model} is not offered on ${m.name}`;
  if (o.unavailable) return `${pick.model} is not available on ${m.name} now (${o.unavailable})`;
  return null;
}
