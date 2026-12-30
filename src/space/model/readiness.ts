import type { ManagerGuard } from "../auth/manager.ts";
import { array, bodyFields, boolean, type Decoder, lenient, object, oneOf, optional, string } from "../decode.ts";
import { json } from "../http.ts";
import type { AgentView } from "../panel/view.ts";
import type { GatewayChoices } from "../runtimes/gateway-models.ts";
import type { RuntimeRegistry } from "../runtimes/registry.ts";
import { FAILURE_KINDS, type FailureKind } from "./failure.ts";
import { type RuntimeHealth, availabilityOf } from "./health.ts";
import { type CliEntry, type MachineInventory, peerRow } from "./inventory.ts";

/**
 * Whether a conversation can get an answer on a machine (docs/model-machines.md#readiness), in one
 * word and with what is there to change it. It adds no probe: it reads the status table, the
 * inventory and the model gateway, which a start page would otherwise have to put together itself.
 *
 *   GET  /api/model/readiness             { ok, name, machines: Readiness[] }, this space first (machine ""); `name` is this space's
 *   POST /api/model/readiness {machine?}  look again now, here or on that peer, then answer as GET (operator only)
 *   POST /api/peer/model/readiness        the same for a hub: this space alone
 */

/**
 * - `ready`: something answers.
 * - `unknown`: not probed yet, a probe that ran out of time or had no network, or a peer that does not answer.
 * - `limited`: what could answer rests after a credit, quota, rate or transport failure.
 * - `key-refused`: the gateway's only providers refused their keys.
 * - `needs-claude`: the gateway has models, but Claude Code, which runs them, is not there.
 * - `signed-out`: an agent CLI is there, and none can be used.
 * - `none`: nothing is there.
 */
const STATES = ["ready", "unknown", "limited", "key-refused", "needs-claude", "signed-out", "none"] as const;
export type ReadinessState = (typeof STATES)[number];

export type ReadinessCli = Pick<CliEntry, "cli" | "kind" | "installed" | "signedIn" | "configured" | "misplaced">;

export type Readiness = {
  /** "" for this space, else the peer. */
  machine: string;
  state: ReadinessState;
  /**
   * Whether a message may go. False only when it is certain that nothing answers: what is not known,
   * may have come back since, or was only worked out for an older peer, never holds a person up.
   */
  canSend: boolean;
  clis: ReadinessCli[];
  /** The vendors whose key was refused, as the model menu names them, with the provider to change. */
  refused: { provider: string; vendor: string }[];
  /** Why the best of them rests, and until when. */
  limited?: { name: string; kind?: FailureKind; until: string };
};

/** A peer's own answer in its snapshot. One this version cannot read (a state it does not know) counts as none: `readinessOfPeer` works it out then. */
export const readinessView: Decoder<Readiness> = object({
  machine: string,
  state: oneOf(STATES),
  canSend: boolean,
  clis: array(object({ cli: string, kind: string, installed: optional(boolean), signedIn: optional(boolean), configured: boolean })),
  refused: array(object({ provider: string, vendor: string })),
  limited: lenient(object({ name: string, kind: lenient(oneOf(FAILURE_KINDS)), until: string })),
});

/** What `GET /api/model/readiness` answers. */
export type ReadinessAnswer = { ok: true; name: string; machines: Readiness[] };

/** What one source of answers is worth now. */
type Part = "usable" | "unknown" | "limited" | "refused" | "no";

const HELD: ReadonlySet<ReadinessState> = new Set(["key-refused", "needs-claude", "signed-out", "none"]);

function stateOf(parts: Part[], clis: ReadinessCli[], gateway: GatewayChoices | undefined): ReadinessState {
  if (parts.includes("usable")) return "ready";
  if (parts.includes("unknown")) return "unknown";
  if (parts.includes("limited")) return "limited";
  if (parts.includes("refused")) return "key-refused";
  if (gateway?.problem === "no-claude") return "needs-claude";
  return clis.some((c) => c.installed) ? "signed-out" : "none";
}

const refusedOf = (gateway: GatewayChoices | undefined): Readiness["refused"] => {
  const out = new Map<string, string>();
  for (const m of gateway?.models ?? []) if (m.unavailable) out.set(m.model.slice(0, m.model.indexOf("/")), m.vendor);
  return [...out].map(([provider, vendor]) => ({ provider, vendor }));
};

const cliOf = ({ cli, kind, installed, signedIn, configured, misplaced }: CliEntry): ReadinessCli => ({ cli, kind, ...(installed !== undefined ? { installed } : {}), ...(signedIn !== undefined ? { signedIn } : {}), configured, ...(misplaced ? { misplaced } : {}) });

/** This space's own answer, from its own probes. `resting`: the gateway's provider, when it rests. */
export function readinessHere(deps: { health: RuntimeHealth; runtimes: RuntimeRegistry; resting: (provider: string) => { kind: FailureKind; until: string } | undefined }): Readiness {
  const { health, runtimes } = deps;
  const clis = peerRow(health, runtimes).clis.map(cliOf);
  const gateway = runtimes.gatewayChoices();
  const parts: Part[] = [];
  const rests: NonNullable<Readiness["limited"]>[] = [];
  for (const r of runtimes.list()) {
    if (!r.capabilities.chat) continue;
    const cell = health.get("", r.name);
    if (availabilityOf(cell).state !== "ok") parts.push("no");
    else if (cell?.installed === undefined || cell.signedIn === undefined) parts.push("unknown");
    else {
      const rest = health.resting("", r.name);
      if (rest) rests.push({ name: r.name, ...rest });
      parts.push(rest ? "limited" : "usable");
    }
  }
  // Until Claude Code was looked for, the gateway's models are offered on trust.
  const looked = clis.some((c) => c.kind === "claude-code" && c.installed !== undefined);
  for (const m of gateway?.models ?? []) {
    const rest = deps.resting(m.model.slice(0, m.model.indexOf("/")));
    if (m.unavailable) parts.push("refused");
    else if (!looked) parts.push("unknown");
    else if (rest) {
      rests.push({ name: m.vendor, ...rest });
      parts.push("limited");
    } else parts.push("usable");
  }
  // Nothing was probed yet: with no runtime to wait for, the inventory still has to be.
  if (!clis.some((c) => c.installed !== undefined)) parts.push("unknown");
  const state = stateOf(parts, clis, gateway);
  const limited = state === "limited" ? rests.sort((a, b) => a.until.localeCompare(b.until))[0] : undefined;
  return { machine: "", state, canSend: !HELD.has(state), clis, refused: refusedOf(gateway), ...(limited ? { limited } : {}) };
}

/** What a hub knows of a peer: its own answer when it sends one, else what its choices and its inventory say. */
export type PeerReadinessSource = { machine: string; stale: boolean; readiness?: Readiness; inventory?: MachineInventory; assistant?: Pick<AgentView, "modelOptions" | "gateway"> };

export function readinessOfPeer(p: PeerReadinessSource): Readiness {
  const clis = p.readiness?.clis ?? (p.inventory?.clis ?? []).map(cliOf);
  const none = { machine: p.machine, clis, refused: p.readiness?.refused ?? refusedOf(p.assistant?.gateway) };
  if (p.stale) return { ...none, state: "unknown", canSend: true };
  if (p.readiness) return { ...p.readiness, machine: p.machine };
  // An older peer: a choice it offers without a reason against it is one it can run. That is worked out, not said by it
  // (its "signed out" may be a CLI with a key of its own), so it is told and holds nothing.
  if (!p.inventory || !p.assistant?.modelOptions) return { ...none, state: "unknown", canSend: true };
  const parts: Part[] = [...p.assistant.modelOptions.map((o): Part => (o.unavailable ? "no" : "usable")), ...(p.assistant.gateway?.models ?? []).map((m): Part => (m.unavailable ? "refused" : "usable"))];
  const state = stateOf(parts, clis, p.assistant.gateway);
  return { ...none, state, canSend: true };
}

export type ReadinessOptions = {
  /** This space's name, for a page opened from another computer. */
  name: string;
  here: () => Readiness;
  peers: () => PeerReadinessSource[];
  /** Probe this space's runtimes and CLIs again, and try the refused keys once more. */
  recheck: () => Promise<void>;
  /** Have a peer look again and read its snapshot; false when there is no such peer. One that does not answer is left as it is known. */
  recheckPeer: (machine: string) => Promise<boolean>;
  /** The Space's manager only (auth/manager.ts). */
  manager: ManagerGuard;
};

export function createReadinessRoutes(opts: ReadinessOptions) {
  const answer = () => json({ ok: true, name: opts.name, machines: [opts.here(), ...opts.peers().map(readinessOfPeer)] } satisfies ReadinessAnswer);
  return {
    "/api/model/readiness": {
      GET: answer,
      POST: async (req: Request) => {
        const no = await opts.manager(req);
        if (no) return no;
        const machine = (await bodyFields(req))?.machine;
        if (typeof machine !== "string" || !machine) await opts.recheck();
        else if (!(await opts.recheckPeer(machine))) return json({ ok: false, error: `no machine named ${machine}` }, 404);
        return answer();
      },
    },
  };
}

/** What a hub may ask of this space: to look again, before it reads the snapshot. The caller is checked by the peer routes. */
export function createPeerReadinessRoutes(opts: Pick<ReadinessOptions, "here" | "recheck">) {
  return { "/api/model/readiness": { POST: async () => (await opts.recheck(), json({ ok: true, ...opts.here() })) } };
}
