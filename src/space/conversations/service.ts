import { DEVELOPER_AGENT, DIRECTOR_AGENT } from "../agents/builtin.ts";
import type { RunInfo, RunRegistry } from "../agents/runs.ts";
import type { SessionStore } from "../agents/sessions.ts";
import type { DevelopService } from "../develop/service.ts";
import { sessionState } from "../develop/service.ts";
import type { DevelopSession, DevelopStore } from "../develop/store.ts";
import type { OrdersStore } from "../orders/store.ts";
import type { Topic } from "../orders/types.ts";
import { SPACE_APP } from "../space-app.ts";
import { cutText } from "../text.ts";
import { ConversationNames } from "./names.ts";
import { OpenConversations } from "./open.ts";
import type { PeerConversations } from "./peers.ts";
import { type ConversationRow, type ConversationStore, endedState, titleOf } from "./store.ts";
import type { ConversationAsk, ConversationList, ConversationPatch, ConversationPlan, ConversationState, ConversationView } from "./types.ts";

/**
 * The person's conversations as one list (docs/unified-shell.md#as-built-the-record-beside-the-stores): this machine's chat sessions,
 * Orders topics and Develop sessions, each under an id that never changes, and the other machines' (peers.ts).
 *
 * A chat's record follows its runs: it is there from the moment its first turn starts, before the runtime named
 * a session, and takes the session's id and every later one. A topic and a Develop session are read from their
 * own stores each time, so what the Orders and Develop windows show is what this shows; a change made here is
 * made there.
 */

export type ConversationsOptions = {
  store: ConversationStore;
  runs: Pick<RunRegistry, "get" | "running" | "waiting" | "watch" | "onChange" | "subscribe" | "askingOf" | "unattended">;
  sessions: Pick<SessionStore, "get" | "setTitle" | "onRename">;
  orders: Pick<OrdersStore, "topics" | "groupTopics" | "topic" | "groups">;
  /** Rename or archive a topic or a group, as the Orders window does. */
  patchTopic: (topic: Topic, patch: { title?: string; archived?: boolean }) => unknown;
  develop: Pick<DevelopStore, "sessions" | "session" | "updateSession" | "projects">;
  developService: Pick<DevelopService, "updateSession">;
  peers?: Pick<PeerConversations, "read" | "patch" | "onChange" | "attend" | "spaceOf">;
  spaceId?: string;
  /** What someone looks at now. */
  open?: OpenConversations;
  /** The conversations apps started (docs/talks.md), by id. */
  origins?: () => ReadonlyMap<string, NonNullable<ConversationView["from"]>>;
  /** Claude Code sessions started outside ai-space on this machine (work/outside.ts). */
  outside?: { views: () => ConversationView[]; onChange: (listener: () => void) => () => void };
  /** What a conversation that waits asks (work/asks.ts). */
  askOf?: (c: Pick<ConversationView, "source" | "ref" | "runId">) => ConversationAsk | undefined;
  /** The to-do list of a running turn (work/plan.ts). */
  planOf?: (run: string) => ConversationPlan | undefined;
  /** Whether something a session delegated waits for the person. */
  delegateWaits?: (session: string) => boolean;
  /** Ask a model for a chat's title (names.ts); absent: the first message stays the title. */
  askTitle?: (prompt: string) => Promise<string | undefined>;
  now?: () => number;
};

/** What the chat route asks about a turn that names a conversation (agents/api.ts). */
export type ConversationTurn =
  | { ok: true; sessionId?: string; develop?: number; /** No session yet: the turn's run becomes this conversation's (`expect`). */ expect?: string }
  | { ok: false; status: number; error: string };

export class ConversationError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// The other Space can match the run before a session exists, then the session across later turns.
// A peer list need not disclose the destination, agent or runtime session identifiers.
function childKeys(space: string, agent: string, session: string | null, run: string | null): string[] {
  const key = (kind: string, id: string) => new Bun.CryptoHasher("sha256").update(JSON.stringify([space, agent, kind, id])).digest("hex");
  return [...(session ? [key("session", session)] : []), ...(run ? [key("run", run)] : [])];
}

const TITLE_MAX = 80;
/** How often a watched list looks whether something changed that no run told of (a topic renamed in Orders). */
const LOOK_MS = 1_000;
const MANY = 1_000_000;

export class ConversationService {
  private readonly stops: (() => void)[];
  private readonly watchers = new Set<() => void>();
  private readonly names: ConversationNames | undefined;
  private looking: ReturnType<typeof setInterval> | undefined;
  private soon: ReturnType<typeof setTimeout> | undefined;
  /** The list as the watchers last heard of it, and the database's write count when it was read. */
  private seen = "";
  private writes = -1;
  /** Read once, at the first list (`linkAcross`). */
  private railLinks: Map<string, string> | undefined;
  /** Since when each run waits for the person. */
  private readonly waitsSince = new Map<string, number>();
  /** The conversation the run about to start goes on with (`expect`). */
  private expected: string | null = null;
  /** What someone looks at now (`GET /api/conversations/watch?open=`). */
  readonly open: OpenConversations;

  /** Made after the services that follow the runs for topics and Develop sessions: those are settled when this one hears of an end. */
  constructor(private readonly opts: ConversationsOptions) {
    this.open = opts.open ?? new OpenConversations();
    const ask = opts.askTitle;
    if (ask)
      this.names = new ConversationNames({
        store: opts.store,
        runs: opts.runs,
        ask,
        named: (agent, sid, title) => {
          opts.sessions.setTitle(agent, sid, title);
          this.nudge();
        },
      });
    this.reconcile();
    this.stops = [
      opts.runs.watch((news) => {
        if (news.type !== "run") return;
        if (news.run.status === "running") this.started(news.run);
        else {
          this.waitsSince.delete(news.run.id);
          this.ended(news.run);
        }
        this.nudge();
      }),
      opts.runs.onChange((change, run) => {
        if (change === "session" && run.sid) this.named(run, run.sid);
        else if (!opts.runs.askingOf(run.id).length) this.waitsSince.delete(run.id);
        else if (!this.waitsSince.has(run.id)) this.waitsSince.set(run.id, this.now());
        this.nudge();
      }),
      opts.peers?.onChange(() => this.nudge()) ?? (() => {}),
      opts.outside?.onChange(() => this.nudge()) ?? (() => {}),
    ];
    // A session renamed outside a run this service follows keeps its conversation too.
    opts.sessions.onRename((agent, from, to) => {
      const row = this.store.bySid(agent, from);
      if (row) this.setSid(row, to);
    });
  }

  /** Name the chats from before; called once the Space is up. */
  nameOlder(): void {
    this.names?.addOlder();
  }

  close(): void {
    this.names?.close();
    for (const stop of this.stops) stop();
    clearInterval(this.looking);
    clearTimeout(this.soon);
    this.watchers.clear();
  }

  private get store() {
    return this.opts.store;
  }
  private now() {
    return (this.opts.now ?? Date.now)();
  }

  // ------------------------------------------------------------------ the list

  /** `glance`: nobody looks at it, so the peers are not asked more often for it. */
  list(opts: { archived?: boolean; glance?: boolean } = {}): ConversationList {
    const peers = this.opts.peers?.read(opts.glance) ?? { conversations: [], machines: [] };
    const local = this.local();
    const shown = [...local, ...peers.conversations].filter((c) => opts.archived || !c.archived);
    this.linkAcross(shown);
    return { ok: true, conversations: shown.sort((a, b) => b.lastActiveAt - a.lastActiveAt), machines: peers.machines, outside: [...this.outside(local), ...(peers.outside ?? [])] };
  }

  /**
   * The children on another machine than their parent, for the rail alone: matched among the rows visible here,
   * never written as a conversation's parent, which decides permissions. A match is remembered, because the names it
   * was made by do not last: a session goes on under a new id, which the machine that delegated never hears.
   */
  private linkAcross(shown: ConversationView[]): void {
    const { peers, spaceId } = this.opts;
    const parents = new Map<string, string>();
    for (const row of shown) {
      for (const key of row.childKeys ?? []) if (!parents.has(key)) parents.set(key, row.id);
      delete row.childKeys;
    }
    if (!peers) return;
    this.railLinks ??= this.store.railLinks();
    if (!parents.size && !this.railLinks.size) return;
    const spaces = new Map<string | null, string | undefined>([[null, spaceId]]);
    const spaceOf = (row: ConversationView) => {
      if (!spaces.has(row.machine)) spaces.set(row.machine, peers.spaceOf(row.machine!));
      return spaces.get(row.machine);
    };
    /** A row's name that a renamed machine keeps. */
    const lasting = (row: ConversationView) => `${spaceOf(row)}/${row.machine ? row.id.slice(row.machine.length + 1) : row.id}`;
    const byId = new Map(shown.map((row) => [row.id, row]));
    const byLasting = new Map(shown.flatMap((row): [string, ConversationView][] => (spaceOf(row) ? [[lasting(row), row]] : [])));
    for (const row of shown) {
      const space = spaceOf(row);
      if (row.source !== "chat" || row.parentId || !space) continue;
      const child = lasting(row);
      const matched = byId.get(childKeys(space, row.agent, row.sid, row.runId).map((key) => parents.get(key)).find(Boolean) ?? "");
      const parent = matched ?? byLasting.get(this.railLinks.get(child) ?? "");
      if (!parent || parent === row) continue;
      row.railParentId = parent.id;
      if (!matched || !spaceOf(matched) || this.railLinks.get(child) === lasting(matched)) continue;
      this.railLinks.set(child, lasting(matched));
      this.store.setRailLink(child, lasting(matched));
    }
  }

  /** This machine's conversations, the archived ones too, in no order. */
  local(): ConversationView[] {
    const { store, orders, develop } = this.opts;
    store.adoptRefs();
    const rows = store.all();
    const byRef = new Map(rows.map((r) => [`${r.source}:${r.ref}`, r]));
    const live = this.opts.runs.running();
    const running = new Set(live.map((r) => r.id));
    const waiting = new Set(this.opts.runs.waiting().map((r) => r.id));
    const chats = rows.filter((r) => r.source === "chat" && !this.disowned(r));
    const topics = [false, true].flatMap((archived) => [...orders.topics({ archived, limit: MANY }), ...orders.groupTopics({ archived })]);
    const sessions = develop.sessions();
    const untitled = store.untitledSessions();
    const out = [
      ...chats.map((r) => chatView(r, running.has(r.runId ?? ""), waiting.has(r.runId ?? ""))),
      ...topics.map((t) => topicView(t, byRef.get(`topic:${t.id}`)!, t.kind === "group" ? (orders.groups.members(t.id).find((m) => m.role === t.groupLead)?.agent ?? DIRECTOR_AGENT) : undefined, this.blocked(t, running))),
      ...sessions.map((s) => developView(s, byRef.get(`develop:${s.id}`)!, running.has(s.runId ?? ""), waiting.has(s.runId ?? ""), untitled.has(s.id))),
    ];
    this.link(out);
    const startedAt = new Map(live.map((r) => [r.id, r.startedAt]));
    const projects = new Map(sessions.length ? develop.projects().map((p) => [p.id, p.name]) : []);
    const projectOf = new Map(sessions.map((s) => [s.id, projects.get(s.projectId)]));
    for (const v of out) {
      const project = v.source === "develop" ? projectOf.get(v.ref!) : undefined;
      if (project) v.project = project;
      this.standing(v, startedAt);
    }
    const origins = this.opts.origins?.();
    if (origins?.size) for (const v of out) {
      const from = origins.get(v.id);
      if (from) v.from = from;
    }
    return out;
  }

  /**
   * This machine's Claude Code sessions from outside ai-space. One that goes on with the session of a conversation
   * (docs/sessions.md) is told of while it is at work there; the conversation says the rest.
   */
  outside(local: ConversationView[] = this.local()): ConversationView[] {
    const views = this.opts.outside?.views() ?? [];
    if (!views.length) return views;
    const known = new Map(local.flatMap((c): [string, ConversationView][] => (c.sid ? [[c.sid, c]] : [])));
    const busy = (c: ConversationView) => c.state === "working" || c.state === "needs-you";
    return views.flatMap((v) => {
      const same = known.get(v.sid ?? "");
      if (same && (busy(same) || !busy(v))) return [];
      const ask = v.state === "needs-you" ? this.opts.askOf?.(v) : undefined;
      return [ask ? { ...v, ask } : v];
    });
  }

  /** What a conversation that waits or runs is at, for a list of the work (docs/work.md). */
  private standing(v: ConversationView, startedAt: ReadonlyMap<string, number>): void {
    if (v.state !== "needs-you" && v.state !== "working") return;
    const began = startedAt.get(v.runId ?? "");
    if (v.state === "needs-you") {
      const ask = this.opts.askOf?.(v);
      if (ask) v.ask = ask;
      // A topic may wait for a delegate's turn, which the request names.
      const since = this.waitsSince.get(ask?.id.slice(0, ask.id.indexOf("/")) ?? "") ?? this.waitsSince.get(v.runId ?? "") ?? began;
      if (since !== undefined) v.since = since;
      return;
    }
    if (began !== undefined) v.since = began;
    const plan = v.runId ? this.opts.planOf?.(v.runId) : undefined;
    if (plan) v.plan = plan;
  }

  /** The children delegations started, under the conversation that started them; a parent found is kept on the row. */
  private link(views: ConversationView[]): void {
    const orphans = views.filter((v) => v.source === "chat" && v.parentId === null);
    if (!orphans.length && !this.opts.peers) return;
    const links = this.store.links();
    if (!links.length) return;
    const key = (agent: string, session: string | null) => (session ? `${agent}\n${session}` : "");
    const at = (of: ConversationView[]) => new Map(of.flatMap((v): [string, ConversationView][] => [...(v.sid ? [[key(v.agent, v.sid), v] as [string, ConversationView]] : []), ...(v.runId ? [[v.runId, v] as [string, ConversationView]] : [])]));
    const children = at(orphans);
    const all = at(views);
    const byId = new Map(views.map((v) => [v.id, v]));
    const find = (map: Map<string, ConversationView>, agent: string, session: string | null, run: string | null) => map.get(key(agent, session)) ?? map.get(run ?? "");
    for (const l of links) {
      const child = l.toMachine ? undefined : find(children, l.toAgent, l.toSession, l.runId);
      if (!l.toMachine && (!child || child.parentId)) continue;
      const owner = this.store.owner(l.fromAgent, l.fromSession, l.fromRun);
      const parent = owner ? this.store.byRef(owner.source, owner.ref)?.id : find(all, l.fromAgent, l.fromSession, l.fromRun)?.id;
      if (!parent) continue;
      if (l.toMachine) {
        const space = this.opts.peers?.spaceOf(l.toMachine);
        const row = byId.get(parent);
        if (row && space) (row.childKeys ??= []).push(...childKeys(space, l.toAgent, l.toSession, l.runId));
        continue;
      }
      if (!child || parent === child.id) continue;
      child.parentId = parent;
      this.store.patch(child.id, { parentId: parent });
    }
  }

  /**
   * Whether a chat's record is really a topic's, a group's or a Develop session's turn: those services start their
   * first turn through the chat route and claim its run right after. The record goes; theirs shows it.
   */
  private disowned(row: ConversationRow): boolean {
    if (row.state !== "running" || !this.store.owner(row.agent, row.sid, row.runId)) return false;
    this.store.remove(row.id);
    return true;
  }

  // ------------------------------------------------------------------ the person's changes

  /** Change a conversation, on its own machine. The title and the archive go where the older windows read them. */
  async patch(id: string, patch: ConversationPatch): Promise<ConversationView> {
    if (id.includes("/")) {
      if (!this.opts.peers) throw new ConversationError(404, "no such conversation");
      return this.opts.peers.patch(id, patch);
    }
    return this.patchLocal(id, patch);
  }

  async patchLocal(id: string, patch: ConversationPatch): Promise<ConversationView> {
    const row = this.store.get(id);
    if (!row) throw new ConversationError(404, "no such conversation");
    const { pinned, archived } = patch;
    const title = patch.title === undefined ? undefined : cutText(patch.title.trim(), TITLE_MAX);
    const own = { ...(pinned !== undefined ? { pinned } : {}), ...(patch.read ? { unread: false } : {}) };
    if (row.source === "develop") {
      if (!this.opts.develop.session(row.ref!)) throw new ConversationError(404, "no such conversation");
      this.opts.developService.updateSession(row.ref!, { ...(title !== undefined ? { title } : {}), ...(archived !== undefined ? { archived } : {}), ...(pinned !== undefined ? { pinned } : {}), ...(patch.read ? { read: true } : {}) });
    } else if (row.source === "topic") {
      const topic = this.opts.orders.topic(row.ref!);
      if (!topic) throw new ConversationError(404, "no such conversation");
      if (title !== undefined || archived !== undefined) await this.opts.patchTopic(topic, { ...(title !== undefined ? { title } : {}), ...(archived !== undefined ? { archived } : {}) });
      this.store.patch(id, own);
    } else {
      this.store.patch(id, { ...own, ...(title !== undefined ? { title, titled: true } : {}), ...(archived !== undefined ? { archived } : {}) });
      if (title !== undefined && row.sid) this.opts.sessions.setTitle(row.agent, row.sid, title);
    }
    this.nudge();
    const view = this.local().find((c) => c.id === id);
    if (!view) throw new ConversationError(404, "no such conversation");
    return view;
  }

  // ------------------------------------------------------------------ the chat route's side

  /** How a turn goes on with a conversation; `id` may carry its machine's name (`<machine>/<uuid>`), as a hub lists it. */
  turn(id: string, agent: string): ConversationTurn {
    const c = this.local().find((v) => v.id === id.slice(id.lastIndexOf("/") + 1));
    if (!c) return { ok: false, status: 404, error: "no such conversation" };
    if (c.group) return { ok: false, status: 409, error: "this is a group; write to it in Orders" };
    if (c.agent !== agent) return { ok: false, status: 400, error: `this conversation is with ${c.agent}` };
    if (c.source === "develop") return { ok: true, develop: c.ref! };
    if (c.sid) return { ok: true, sessionId: c.sid };
    if (c.source === "topic") return { ok: false, status: 409, error: "this topic has no conversation to go on with yet; write to it in Orders" };
    if (c.state === "working" || c.state === "needs-you") return { ok: false, status: 409, error: "this conversation already has a turn running; stop it or wait for it to finish" };
    return { ok: true, expect: c.id };
  }

  /** A conversation made before its first turn, with the title it keeps. */
  create(agent: string, title: string): string {
    const { id } = this.store.add({ source: "chat", agent, title: cutText(title, TITLE_MAX), createdAt: this.now() });
    this.store.patch(id, { titled: true });
    this.nudge();
    return id;
  }

  /** The conversation of a Develop session. */
  ofSession(ref: number): string {
    this.store.adoptRefs();
    return this.store.byRef("develop", ref)!.id;
  }

  /** The conversation a chat session belongs to. */
  bySid(agent: string, sid: string): string | undefined {
    const owner = this.store.owner(agent, sid, null);
    return owner ? this.store.byRef(owner.source, owner.ref)?.id : this.store.bySid(agent, sid)?.id;
  }

  /** Take back one whose first turn never came to be. */
  drop(id: string): void {
    this.store.remove(id);
    this.nudge();
  }

  /** The run started next, in the same step, is this conversation's; null takes that back. */
  expect(id: string | null): void {
    this.expected = id;
  }

  /** The conversation a run is a turn of. */
  ofRun(run: Pick<RunInfo, "id" | "agent" | "sessionId" | "sid">): string | undefined {
    const owner = this.store.owner(run.agent, run.sid ?? run.sessionId, run.id);
    if (!owner) return this.store.byRun(run.id)?.id;
    this.store.adoptRefs();
    return this.store.byRef(owner.source, owner.ref)?.id;
  }

  /** The record of a run's conversation; a topic's and a Develop session's too. */
  rowOf(run: Pick<RunInfo, "id" | "agent" | "sessionId" | "sid">): ConversationRow | undefined {
    return this.store.get(this.ofRun(run) ?? "");
  }
  /** The record of the conversation a chat session belongs to. */
  rowAt(agent: string, session: string): ConversationRow | undefined {
    this.store.adoptRefs();
    return this.store.get(this.bySid(agent, session) ?? "");
  }

  // ------------------------------------------------------------------ following the runs

  private started(run: RunInfo): void {
    const expected = this.expected;
    this.expected = null;
    const byPerson = run.trigger === "user";
    const owner = this.store.owner(run.agent, run.sessionId, run.id);
    if (owner) {
      const row = this.store.byRef(owner.source, owner.ref);
      if (row && byPerson) this.store.patch(row.id, { unread: false });
      return;
    }
    // A Develop session records its own first run; a copy made of one is nobody's list entry.
    if (run.agent === DEVELOPER_AGENT) return;
    const row = (expected ? this.store.get(expected) : undefined) ?? (run.sessionId ? this.store.bySid(run.agent, run.sessionId) : undefined);
    if (!row) {
      const title = titleOf((run.sessionId && this.opts.sessions.get(run.agent, run.sessionId)?.title) || run.message);
      this.store.add({ source: "chat", agent: run.agent, sid: run.sessionId, title, state: "running", runId: run.id, quiet: this.opts.runs.unattended(run.id), createdAt: run.startedAt });
      return;
    }
    // Writing in an archived conversation brings it back.
    this.store.patch(row.id, { runId: run.id, state: "running", quiet: this.opts.runs.unattended(run.id), lastActiveAt: this.now(), ...(byPerson ? { unread: false, archived: false } : {}) });
  }

  /** The runtime named the session of a turn: the conversation's first id, or a new one for it. */
  private named(run: RunInfo, sid: string): void {
    const row = this.store.byRun(run.id);
    if (row && row.sid !== sid) this.setSid(row, sid);
  }

  /** Whether work of a topic stands still until the person answers: its lead's turn, or a delegate's. A group's turns are its members', and its state says it. */
  private blocked(t: Topic, running: ReadonlySet<string>): boolean {
    return t.kind === "group" || running.has(t.runId ?? "") || (!!t.sessionId && !!this.opts.delegateWaits?.(t.sessionId));
  }

  /** A topic began to wait for the person with no turn of its own that ended just now: news, as an end is. */
  topicWaits(id: number): void {
    this.store.adoptRefs();
    const row = this.store.byRef("topic", id);
    if (row && !row.unread) this.store.patch(row.id, { unread: true });
    this.nudge();
  }

  private setSid(row: ConversationRow, sid: string): void {
    // A runtime that answers a new conversation on a session known already: one record, the older.
    const known = this.store.bySid(row.agent, sid);
    if (known && known.id !== row.id) {
      this.store.remove(row.id);
      this.store.patch(known.id, { runId: row.runId, state: row.state, quiet: row.quiet, lastActiveAt: row.lastActiveAt });
    } else this.store.patch(row.id, { sid });
  }

  private ended(run: RunInfo): void {
    const state = endedState(run.status);
    const unread = state !== "idle";
    const row = this.store.byRun(run.id);
    const owner = this.store.owner(run.agent, run.sid ?? run.sessionId, run.id);
    if (owner) {
      if (row) this.store.remove(row.id);
      this.store.adoptRefs();
      const mine = this.store.byRef(owner.source, owner.ref);
      if (mine && unread) this.store.patch(mine.id, { unread });
    } else if (row) {
      this.store.patch(row.id, { state, lastActiveAt: this.now(), ...(unread ? { unread } : {}) });
      if (!row.titled && state !== "failed") this.names?.add(row.id);
    }
  }

  /** At boot: every conversation has its record, and none runs that the last process left running. */
  private reconcile(): void {
    this.store.adoptRefs();
    this.store.adoptChats();
    for (const row of this.store.all()) {
      if (row.state !== "running" || this.disowned(row)) continue;
      const status = this.opts.runs.get(row.runId ?? "")?.status ?? "interrupted";
      if (status !== "running") this.store.patch(row.id, { state: endedState(status), unread: status !== "stopped" });
    }
    // The Develop window reads a session's end from its row, which a crash left as the turn before had it.
    for (const s of this.opts.develop.sessions()) {
      if (s.state === "failed" || !s.runId || this.opts.runs.get(s.runId)?.status !== "interrupted") continue;
      this.opts.develop.updateSession(s.id, { state: "failed" });
      this.opts.developService.updateSession(s.id, { read: false });
    }
  }

  // ------------------------------------------------------------------ telling of a change

  /** Told each time the list changed (not what); the peers are asked more often meanwhile. Returns the function that stops it. */
  watch(listener: () => void): () => void {
    if (!this.watchers.size) {
      this.seen = this.digest();
      this.looking = setInterval(() => {
        if (this.store.writes() !== this.writes) this.look();
      }, LOOK_MS);
    }
    this.watchers.add(listener);
    const release = this.opts.peers?.attend();
    return () => {
      if (!this.watchers.delete(listener)) return;
      release?.();
      if (!this.watchers.size) clearInterval(this.looking);
    };
  }

  private nudge(): void {
    if (!this.watchers.size) return;
    this.soon ??= setTimeout(() => this.look(), 30);
  }

  private look(): void {
    clearTimeout(this.soon);
    this.soon = undefined;
    const now = this.digest();
    if (now === this.seen) return;
    this.seen = now;
    for (const w of this.watchers) w();
  }

  private digest(): string {
    const { conversations, machines, outside } = this.list({ archived: true });
    this.writes = this.store.writes();
    return digestOf([conversations, machines.map((m) => ({ ...m, heardAt: null })), outside]);
  }
}

/** A short stand-in for a value, the same as long as the value is. */
export const digestOf = (value: unknown): string => Bun.hash(JSON.stringify(value)).toString(36);

const appOf = (agent: string): string | null => {
  const app = agent.slice(0, agent.indexOf("/"));
  return app === SPACE_APP ? null : app;
};

const common = (r: ConversationRow) => ({ id: r.id, machine: null, source: r.source, ref: r.ref, parentId: r.parentId, createdAt: r.createdAt });

function chatView(r: ConversationRow, running: boolean, waiting: boolean): ConversationView {
  const state: ConversationState = r.state === "running" ? (running && waiting ? "needs-you" : "working") : sessionState(r.state, r.unread, null, false);
  return { ...common(r), agent: r.agent, sid: r.sid, app: appOf(r.agent), title: r.title, ...(r.titled ? {} : { derived: true as const }), state, runId: r.runId, unread: r.unread, pinned: r.pinned, archived: r.archived, ...(r.quiet ? { quiet: true as const } : {}), ...(r.state === "idle" && r.runId ? { stopped: true as const } : {}), lastActiveAt: r.lastActiveAt };
}

/**
 * A topic as Orders keeps it; `done` until the person read it, as everywhere. So is a question its lead ended
 * a turn with, where nothing is `blocked` on the answer: asked weeks ago and read, it would else wait here for ever.
 */
function topicView(t: Topic, r: ConversationRow, groupAgent: string | undefined, blocked: boolean): ConversationView {
  const agent = groupAgent ?? t.agent ?? DIRECTOR_AGENT;
  const over = t.state === "done" || (t.state === "needs-you" && !blocked);
  const state: ConversationState = over && !r.unread ? "idle" : t.state;
  return { ...common(r), agent, sid: t.sessionId, app: appOf(agent), title: t.title, state, runId: t.runId, unread: r.unread, pinned: r.pinned, archived: t.archived, lastActiveAt: t.lastActiveAt, ...(groupAgent ? { group: true as const } : {}) };
}

function developView(s: DevelopSession, r: ConversationRow, running: boolean, waiting: boolean, untitled: boolean): ConversationView {
  const state = sessionState(s.state, s.unread, running ? { status: "running" } : null, waiting);
  return { ...common(r), agent: DEVELOPER_AGENT, sid: s.sid, app: null, title: s.title, ...(untitled ? { derived: true as const } : {}), state, runId: s.runId, unread: s.unread, pinned: s.pinned, archived: s.archived, ...(!running && s.state === "idle" && s.runId ? { stopped: true as const } : {}), lastActiveAt: s.lastActiveAt };
}
