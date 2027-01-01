import type { AgentView, AppView, ServiceView } from "../panel/view.ts";
import type { WidgetView } from "../panel/widgets.ts";
import type { AppCapabilities } from "../bus/bus.ts";
import { PeerClient, type PeerClientOptions, type PeerHealth, type PeerStatus } from "./client.ts";
import type { PeerConfig } from "./config.ts";
import { mergeAgents, mergeApps, mergeImplicitAgents, mergeServices, mergeWidgets } from "./merge.ts";

/**
 * Every configured peer, in name order, and the merged views the panel lists
 * append after its local entries. Reads never wait on a peer. The peers of
 * `SPACE_PEER_*` are given at construction; peers reached over a package
 * connection come and go with their connections (connection-peers.ts `attach`, `detach`).
 */
export class PeerHub {
  private clients = new Map<string, PeerClient>();
  private started = false;

  /**
   * `keep`: more names whose stored snapshot and cursor survive the start-up prune, those of the peers
   * package connections will add once their catalogue is read (connections.ts `peerLabel`).
   */
  constructor(
    configs: PeerConfig[],
    private readonly opts: PeerClientOptions = {},
    keep: string[] = [],
  ) {
    for (const c of configs) this.clients.set(c.name, new PeerClient(c, opts));
    opts.store?.prune([...configs.map((c) => c.name), ...keep]);
  }

  /**
   * Add a peer reached over a package connection under `config.name`. Its client starts from what is
   * stored under that name, so a machine that moves from `SPACE_PEER_*` to a connection under the same name
   * keeps its snapshot, event cursor and everything else the hub keeps by name.
   */
  attach(config: PeerConfig): PeerClient {
    if (!config.connection) throw new Error("only a connection peer is attached");
    if (this.clients.has(config.name)) throw new Error(`peer ${config.name} already exists`);
    const client = new PeerClient(config, this.opts);
    this.clients = new Map([...this.clients, [config.name, client] as [string, PeerClient]].sort(([a], [b]) => a.localeCompare(b)));
    if (this.started) client.start();
    return client;
  }

  /** Take a connection peer off (its connection was removed, disabled or no longer grants the panel). What is stored under its name stays. */
  detach(name: string): void {
    const c = this.clients.get(name);
    if (!c?.config.connection) return;
    c.stop();
    this.clients.delete(name);
  }

  /**
   * Take a `SPACE_PEER_*` peer off in the running hub (`space peer migrate`, docs/peers.md#moving-a-legacy-peer):
   * its client stops after a refresh under way has written, and everything stored under its name stays, so
   * a connection peer attached under that name next starts from its snapshot and event cursor.
   */
  async remove(name: string): Promise<void> {
    const c = this.clients.get(name);
    if (!c) throw new Error(`unknown peer: ${name}`);
    if (c.config.connection) throw new Error(`peer ${name} is a package connection, not a SPACE_PEER_* peer`);
    await c.settle();
    this.clients.delete(name);
  }

  names(): string[] {
    return [...this.clients.keys()];
  }

  get(name: string): PeerClient | undefined {
    return this.clients.get(name);
  }

  start(): void {
    this.started = true;
    for (const c of this.clients.values()) c.start();
  }

  stop(): void {
    this.started = false;
    for (const c of this.clients.values()) c.stop();
  }

  /**
   * Rename a peer in place (docs/peers.md#renaming-a-peer). `move` runs between the old client's
   * last write and the new one's first read: it moves the stored rows, so the new client starts
   * from the old one's snapshot and event cursor. When `move` throws, the old client goes on.
   */
  async rename(from: string, to: string, move: () => void): Promise<PeerClient> {
    const old = this.clients.get(from);
    if (!old) throw new Error(`unknown peer: ${from}`);
    if (old.config.connection) throw new Error(`peer ${from} is a package connection: set the connection's alias instead`);
    if (this.clients.has(to)) throw new Error(`peer ${to} already exists`);
    await old.settle();
    try {
      move();
    } catch (e) {
      if (this.started) old.start();
      throw e;
    }
    const next = new PeerClient({ ...old.config, name: to }, this.opts);
    this.clients = new Map([...this.clients].map(([n, c]): [string, PeerClient] => (n === from ? [to, next] : [n, c])).sort(([a], [b]) => a.localeCompare(b)));
    if (this.started) next.start();
    return next;
  }

  refreshAll(): Promise<void> {
    return Promise.all([...this.clients.values()].map((c) => c.refresh())).then(() => undefined);
  }

  status(): PeerStatus[] {
    return [...this.clients.values()].map((c) => c.status());
  }

  apps(hidden: Set<string>): AppView[] {
    return this.collect((c) => mergeApps(c.name, c.snapshot!, hidden, c.health() !== "ok"));
  }

  agents(hidden: Set<string>): AgentView[] {
    return this.collect((c) => mergeAgents(c.name, c.snapshot!, hidden, c.health() !== "ok"));
  }

  /** The assistants of the peers' apps that declare no agent, apart from `agents`: only a list that asks gets them. */
  implicitAgents(hidden: Set<string>): AgentView[] {
    return this.collect((c) => mergeImplicitAgents(c.name, c.snapshot!, hidden, c.health() !== "ok"));
  }

  /**
   * The apps connected Spaces share (catalogue.ts `views`) with the agents each declares, which the catalogue does not carry:
   * the peer's snapshot names those this Space may talk with. An app of a Space that is no peer keeps none.
   */
  withAgents(shared: AppView[], hidden: Set<string>): AppView[] {
    const agents = shared.length ? this.agents(hidden) : [];
    return shared.map((v) => (v.peer !== undefined && v.connection !== undefined && this.get(v.peer)?.config.connection === v.connection ? { ...v, agents: agents.filter((a) => a.peer === v.peer && a.app === v.name) } : v));
  }

  widgets(hidden: Set<string>): WidgetView[] {
    return this.collect((c) => mergeWidgets(c.name, c.snapshot!, hidden, c.health() !== "ok"));
  }

  services(hidden: Set<string>): ServiceView[] {
    return this.collect((c) => mergeServices(c.name, c.snapshot!, hidden, c.health() !== "ok"));
  }

  /** The peers' catalogues, each app under `<peer>/<app>` and marked with its peer, the peer's health and its snapshot's time. */
  capabilities(): (AppCapabilities & { peer: string; health: PeerHealth; asOf: string })[] {
    return this.collect((c) => {
      const health = c.health();
      return c.snapshot!.capabilities.map((a) => ({ ...a, app: `${c.name}/${a.app}`, peer: c.name, health, asOf: c.snapshot!.asOf }));
    });
  }

  /** The peer whose snapshot lists the app as a provider (and of the capability, when given); several = ambiguous, none = undefined. */
  providerOf(app: string, capability?: string): { peer: PeerClient } | { ambiguous: string[] } | undefined {
    const found = [...this.clients.values()].filter((c) => c.provides(app, capability));
    if (!found.length) return undefined;
    if (found.length > 1) return { ambiguous: found.map((c) => c.name) };
    return { peer: found[0]! };
  }

  private collect<T>(fn: (c: PeerClient) => T[]): T[] {
    const out: T[] = [];
    for (const c of this.clients.values()) if (c.snapshot) out.push(...fn(c));
    return out;
  }
}
