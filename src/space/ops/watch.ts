import type { CheckView } from "../panel/api.ts";
import type { Run, Task } from "../scheduler/types.ts";
import { inspect } from "./inspections.ts";
import { type PeerState, type Sample, type ServiceState, hostSamples, peerSample, serviceSample, taskSample } from "./samples.ts";
import type { OpsStore } from "./store.ts";
import type { HostResources, Inspection, OpsMachine, OpsView, Problem } from "./types.ts";

/**
 * The watch over this Space (docs/ops.md): every five minutes it looks at the apps' services, the
 * scheduled tasks and backups, this machine and the peers, opens a problem for what keeps failing,
 * closes it when that works again, and says so once each time. It runs in the Server and reads what the
 * Server already holds, so it cannot report the Server itself being down: a peer does that.
 */

export const SCAN_MS = 5 * 60_000;
/** After a start: services come up, peers connect. */
const FIRST_SCAN_MS = 60_000;
/** More than this many at once go out as one message: a machine coming apart is one piece of news. */
const DIGEST_ABOVE = 3;

export type OpsNotice = { level: "warn" | "success"; title: string; text: string; key: string; url?: string };

export type OpsSources = {
  services: () => Promise<ServiceState[]>;
  tasks: () => Task[];
  /** A task's runs, newest first. */
  runs: (taskId: string) => Run[];
  host: (now: number) => Promise<HostResources>;
  /** Each peer, with what its own watch last said. */
  peers: () => (PeerState & { ops?: OpsView })[];
  checks: () => CheckView[];
  /** GET a declared check's JSON. */
  readCheck: (c: CheckView) => Promise<unknown>;
  backups: boolean;
  /** Whether a notification leaves this machine: its default channel is set up. */
  outbound: () => boolean;
  /** A task whose failures are already reported another way (`SPACE_NOTIFY_TASKS`, its own `notify`). */
  reported: (task: Task) => boolean;
  send: (n: OpsNotice) => Promise<void>;
  /** The status page's address, for a notification to open. */
  url?: () => string | undefined;
  now?: () => number;
  log?: (message: string) => void;
};

type Count = { fails: number; passes: number };

export class OpsWatch {
  private readonly counts = new Map<string, Count>();
  private first: ReturnType<typeof setTimeout> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  private scannedAt: number | undefined;
  private watching = 0;
  private resources: HostResources | undefined;
  private inspections: Inspection[] = [];
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(
    readonly store: OpsStore,
    private readonly sources: OpsSources,
  ) {
    this.now = sources.now ?? Date.now;
    this.log = sources.log ?? ((m) => console.error(`[ops] ${m}`));
  }

  start(): void {
    if (this.timer) return;
    this.first = setTimeout(() => void this.scan(), FIRST_SCAN_MS);
    this.timer = setInterval(() => void this.scan(), SCAN_MS);
    this.first.unref?.();
    this.timer.unref?.();
  }

  /** Resolves when a scan under way has ended, so nothing is written once space.db closes. */
  async stop(): Promise<void> {
    clearTimeout(this.first);
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  /** One scan; a call during a scan joins it. Never rejects. */
  scan(): Promise<void> {
    this.running ??= this.collect()
      .catch((e) => this.log(`scan failed: ${(e as Error).message}`))
      .finally(() => (this.running = undefined));
    return this.running;
  }

  view(): OpsView {
    return {
      ...(this.scannedAt !== undefined ? { scannedAt: new Date(this.scannedAt).toISOString() } : {}),
      watching: this.watching,
      problems: this.store.open(),
      recent: this.store.recent(this.now()),
      ...(this.resources ? { resources: this.resources } : {}),
      inspections: this.inspections,
      backups: this.sources.backups,
      outbound: this.outbound(),
    };
  }

  machines(): OpsMachine[] {
    const sleeps = this.store.marked("sleeps");
    const ignored = this.store.marked("ignored");
    return this.sources.peers().map(({ ops, ...p }) => ({ ...p, sleeps: sleeps.has(`peer:${p.name}`), ...(ops ? { ops: { ...ops, problems: ignoredHere(ops.problems, p.name, ignored) } } : {}) }));
  }

  /** How many problems are open here and on the peers, without what the person ignores. A peer's own peers are its business. */
  openProblems(): number {
    const peers = this.machines().flatMap((m) => m.ops?.problems.filter((p) => p.kind !== "peer") ?? []);
    return [...this.store.open(), ...peers].filter((p) => !p.ignored).length;
  }

  private outbound(): boolean {
    return this.store.settings().notify && this.sources.outbound();
  }

  private async collect(): Promise<void> {
    const now = this.now(), settings = this.store.settings();
    const open = new Map(this.store.open().map((p) => [p.check, p]));
    // A source that does not answer leaves its checks as they were: `lost` names the kinds nothing is known about.
    const lost = new Set<Sample["kind"]>();
    const [services, resources] = await Promise.all([
      this.sources.services().catch((e) => (this.log(`services: ${(e as Error).message}`), lost.add("service"), [])),
      this.sources.host(now).catch((e) => (this.log(`host: ${(e as Error).message}`), lost.add("host"), undefined)),
    ]);
    const sleeps = this.store.marked("sleeps");
    const tasks = this.sources.tasks(), peers = this.sources.peers();
    const samples = [
      ...services.flatMap((s) => serviceSample(s) ?? []),
      ...tasks.flatMap((t) => taskSample(t, () => this.sources.runs(t.id), now) ?? []),
      ...(resources ? hostSamples(resources, settings, new Set(open.keys())) : []),
      ...peers.map((p) => peerSample(p, sleeps.has(`peer:${p.name}`), now)),
    ];

    const notices: OpsNotice[] = [];
    const taskOf = new Map(tasks.map((t) => [`task:${t.id}`, t]));
    const say = (p: Problem, over: boolean) => {
      const task = taskOf.get(p.check);
      if (p.ignored || (p.code === "task_errors" && task && this.sources.reported(task))) return;
      notices.push(notice(p, over));
    };
    const seen = new Set<string>();
    for (const s of samples) {
      seen.add(s.check);
      const count = this.count(s), p = open.get(s.check);
      if (p) {
        if (s.verdict === "fail") this.store.update(p, s);
        else if (s.verdict === "pass" && count.passes >= s.closeAfter) {
          this.store.resolve(p.id, now);
          say(p, true);
        }
      } else if (s.verdict === "fail" && count.fails >= s.openAfter) say(this.store.add(s, now), false);
    }
    // What is no longer there (an app uninstalled, a task turned off, a peer taken off) is over, without news.
    // A host figure without a reading stays as it was: the CPU has none on the first scan after a start.
    for (const [check, p] of open) if (!seen.has(check) && p.kind !== "host" && !lost.has(p.kind)) this.store.resolve(p.id, now);
    for (const check of this.counts.keys()) if (!seen.has(check)) this.counts.delete(check);

    this.inspections = await pool(this.sources.checks(), 4, (c) => inspect(c, this.sources.readCheck, now));
    if (resources) this.resources = resources;
    this.watching = samples.length;
    this.scannedAt = this.now();
    this.store.prune(now);
    if (this.outbound()) for (const p of peers) notices.push(...this.passOn(p, now));
    if (settings.notify) await this.announce(notices);
  }

  private count(s: Sample): Count {
    const c = this.counts.get(s.check) ?? { fails: 0, passes: 0 };
    if (s.verdict === "fail") Object.assign(c, { fails: c.fails + 1, passes: 0 });
    if (s.verdict === "pass") Object.assign(c, { fails: 0, passes: c.passes + 1 });
    this.counts.set(s.check, c);
    return c;
  }

  /** The news of a peer that has no channel of its own, from its last snapshot; a peer out of reach has none. */
  private passOn(peer: PeerState & { ops?: OpsView }, now: number): OpsNotice[] {
    if (peer.health !== "ok" || !peer.ops) return [];
    const told = this.store.relayed(peer.name), out: OpsNotice[] = [];
    const problems = ignoredHere(peer.ops.problems, peer.name, this.store.marked("ignored"));
    const open = new Set(problems.filter((p) => !p.ignored).map((p) => p.id));
    if (!peer.ops.outbound) {
      for (const p of problems) {
        // What the peer says of its own peers is not passed on: this machine sees those itself, or they are not its business.
        if (p.ignored || p.kind === "peer" || told.has(p.id)) continue;
        const n = notice(p, false, peer.name);
        this.store.relay(peer.name, p, n.title, now);
        out.push(n);
      }
    }
    for (const [id, title] of told) {
      if (open.has(id)) continue;
      this.store.unrelay(peer.name, id);
      const over = peer.ops.recent.find((p) => p.id === id);
      if (over && !over.ignored && !peer.ops.outbound) out.push({ ...notice(over, true, peer.name), title: `Over: ${title}` });
    }
    return out;
  }

  private async announce(notices: OpsNotice[]): Promise<void> {
    const url = this.sources.url?.();
    const send = (n: OpsNotice) => this.sources.send({ ...n, ...(url ? { url } : {}) }).catch((e) => this.log(`notification not sent: ${(e as Error).message}`));
    for (const level of ["warn", "success"] as const) {
      const list = notices.filter((n) => n.level === level);
      if (list.length <= DIGEST_ABOVE) for (const n of list) await send(n);
      else await send({ level, title: level === "warn" ? `${list.length} new problems` : `${list.length} problems are over`, text: list.map((n) => `- ${n.title}`).join("\n"), key: `ops:digest:${level}` });
    }
  }
}

/** A peer's problems, with those this machine was asked not to speak of marked too: the last of the list, as its own are. */
function ignoredHere(problems: Problem[], peer: string, marks: ReadonlySet<string>): Problem[] {
  const all = problems.map((p) => (marks.has(`${peer}/${p.check}`) ? { ...p, ignored: true } : p));
  return [...all.filter((p) => !p.ignored), ...all.filter((p) => p.ignored)];
}

function notice(p: Problem, over: boolean, machine?: string): OpsNotice {
  const title = machine ? `${machine}: ${p.detail}` : p.detail;
  return { level: over ? "success" : "warn", title: over ? `Over: ${title}` : title, text: over ? "It works again." : p.error ?? "See Settings, Status.", key: `ops:${machine ? `${machine}/` : ""}${p.check}` };
}

async function pool<T, R>(items: T[], width: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await run(items[i]!);
  }));
  return out;
}
