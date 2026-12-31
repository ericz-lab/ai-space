import type { RunInfo, RunRegistry } from "../agents/runs.ts";
import { type TurnStart, startTurn } from "../agents/turn.ts";
import { finalText } from "../feedback/prompt.ts";
import { askedWords, nextUntold } from "../notify/turn.ts";
import { clip } from "../text.ts";
import { DIRECTOR_ROLE, PERMISSION_MODE, type TeamMember, type TeamStore } from "../team/store.ts";
import { type GroupMember, type GroupMessage, PERSON, SPACE_SPEAKER } from "./group-store.ts";
import { endsWithQuestion, lastWords, stripStatus } from "./status.ts";
import type { OrdersStore } from "./store.ts";
import { ANOTHER_WAITS_MS, MAX_ORDER_TEXT, MAX_SUMMARY, MAX_TITLE, OrdersError, type Topic, type TopicState } from "./types.ts";
import type { Handler as ChatHandler } from "../http.ts";

/**
 * Groups in Orders (docs/orders.md#groups): the person chats with several team members at once.
 *
 * - The person's message goes to the members it @mentions, in the order it names them; with no
 *   mention to the group's lead; `@all` (`@所有人`, `@everyone`) to every member, the lead first.
 * - The members addressed answer one after another, never two at once, so the transcript reads as
 *   a conversation. Each member has its own session of the group; a turn is given what was said in
 *   the group since that member's last turn (who said what), the message addressed to it marked, and
 *   a short preface (this is a group, who is in it, how to hand over).
 * - A member's reply that starts a line with `@<member>` hands over: that member takes a turn. At most
 *   `MAX_AGENT_TURNS` turns handed over by members follow one another without a message from the
 *   person; the next hand-over is held and the group waits for the person (`needs-you`).
 * - A turn runs with the member's team permission and model (for a conversation not started yet),
 *   interactive, so its approvals and questions are answered on the page; it gets no run token, so a
 *   member does not delegate from a group (it hands over with @ instead).
 */

/** Turns handed over by members in a row, without a message from the person, before the next one is held. */
export const MAX_AGENT_TURNS = 4;
/** A group's members, at least and at most. */
export const MIN_GROUP_MEMBERS = 2;
export const MAX_GROUP_MEMBERS = 12;
/** What a turn is given of what was said since the member's last turn, at most (the chat route takes 20,000). */
const MAX_CONTEXT = 14_000;
/** One message in that context, at most. */
const MAX_LINE = 4_000;

/** The words that address every member. */
export const ALL_NAMES = ["all", "everyone", "所有人", "全体"] as const;

// ---------------------------------------------------------------- mentions (pure)

/** A member as a mention can name it: its role, its title and its Chinese title. */
export type Named = { role: string; names: string[] };

const WORD = /[A-Za-z0-9_-]/;
const BEFORE = /[A-Za-z0-9_.]/;

/**
 * The members `text` names with @, in the order it names them; `all` when it addresses everyone. A
 * mention is a whole name (not `@engineering` for `engineer`, not in an address) and the longest one
 * that stands there: `@Code Review` is not `@Code` too.
 */
export function mentioned(text: string, members: Named[]): { roles: string[]; all: boolean } {
  const names = [
    ...ALL_NAMES.map((n) => ({ role: null, name: n.toLowerCase() })),
    ...members.flatMap((m) => m.names.filter(Boolean).map((n) => ({ role: m.role, name: n.toLowerCase() }))),
  ].sort((a, b) => b.name.length - a.name.length);
  const low = text.toLowerCase();
  const roles = new Set<string>();
  let all = false;
  for (let i = low.indexOf("@"); i >= 0; i = low.indexOf("@", i + 1)) {
    if (i > 0 && BEFORE.test(low[i - 1]!)) continue;
    const here = names.filter((x) => low.startsWith(x.name, i + 1) && !WORD.test(low[i + 1 + x.name.length] ?? ""));
    // Two members may share a name: both are meant.
    for (const x of here.filter((y) => y.name.length === here[0]!.name.length)) {
      if (x.role === null) all = true;
      else roles.add(x.role);
    }
  }
  return { roles: [...roles], all };
}

/**
 * Who answers the person's message: the members it names in the order it names them; with `@all`
 * every member, the lead first; with no name the lead.
 */
export function addressed(text: string, members: Named[], lead: string): string[] {
  const m = mentioned(text, members);
  if (m.all) return [lead, ...members.map((x) => x.role).filter((r) => r !== lead)].filter((r) => members.some((x) => x.role === r));
  return m.roles.length ? m.roles : [lead];
}

/**
 * The members a reply hands over to: those named by `@<member>` at the start of a line (after a list
 * or quote mark), in the order the lines name them, never the speaker itself. A name in the middle of
 * a sentence is a mention, not a hand-over; `@all` from a member hands over to no one.
 */
export function handovers(text: string, members: Named[], self: string): string[] {
  const out: string[] = [];
  const byLength = members.flatMap((m) => m.names.filter(Boolean).map((n) => ({ role: m.role, name: n.toLowerCase() }))).sort((a, b) => b.name.length - a.name.length);
  for (const raw of text.split("\n")) {
    let line = raw.replace(/^[\s>*+-]*(?:\*\*|__)?\s*/, "");
    for (;;) {
      if (!line.startsWith("@")) break;
      const low = line.toLowerCase();
      const hit = byLength.find((x) => low.startsWith(`@${x.name}`) && !WORD.test(line[x.name.length + 1] ?? ""));
      if (!hit) break;
      if (hit.role !== self && !out.includes(hit.role)) out.push(hit.role);
      line = line.slice(hit.name.length + 1).replace(/^[\s,，、]*(?:\*\*|__)?[\s,，、]*/, "");
    }
  }
  return out;
}

// ---------------------------------------------------------------- the turn's message (pure)

export type TurnLine = { who: string; text: string; mark?: boolean };


/**
 * The message of a member's turn: the preface (the group, its members, how to hand over), what was
 * said since its last turn with the message addressed to it marked ▶, and what to do now. The newest
 * lines are kept within `MAX_CONTEXT`; the ones left out are counted.
 */
export function groupTurnMessage(x: { title: string; me: { role: string; name: string }; members: { role: string; name: string; lead: boolean }[]; lines: TurnLine[]; by: string; handedOver: boolean }): string {
  const others = x.members.filter((m) => m.role !== x.me.role).map((m) => `- ${m.name} (@${m.role})${m.lead ? ", the lead" : ""}`);
  const lead = x.members.find((m) => m.lead);
  const preface = [
    `〔Group "${x.title}" · you are ${x.me.name} (@${x.me.role})${lead?.role === x.me.role ? ", the lead" : ""}〕`,
    "This is a group chat in Orders: the person and these team members, who all read what is said here:",
    ...(others.length ? others : ["- (no one else)"]),
    `A message from the person goes to the members it names with @, else to the lead${lead ? ` (${lead.name})` : ""}. You are given what was said since your last turn; answer as ${x.me.name}, in your own words only, and do not speak for the others.`,
    "To hand work to another member, start a line with @ and its role (for example `@engineer please check the build`): that member takes the next turn. A reply with no such line is just a reply. Hand over only when that member must act now; do not @ someone to thank or acknowledge. In a group you do not delegate with `space delegate`: hand over with @.",
  ].join("\n");
  const kept: string[] = [];
  let size = 0;
  let left = 0;
  for (let i = x.lines.length - 1; i >= 0; i--) {
    const l = x.lines[i]!;
    const line = `${l.mark ? "▶ " : ""}[${l.who}] ${clip(l.text.trim(), MAX_LINE)}`;
    if (size + line.length > MAX_CONTEXT && kept.length) {
      left = i + 1;
      break;
    }
    kept.unshift(line);
    size += line.length + 2;
  }
  const said = kept.length ? `${left ? `(${left} earlier message${left > 1 ? "s" : ""} left out)\n\n` : ""}${kept.join("\n\n")}` : "(nothing new)";
  const ask = x.handedOver ? `${x.by} handed over to you (the message marked ▶). Do what was asked, then reply.` : `${x.by} wrote to you (the message marked ▶). Reply.`;
  return `${preface}\n\nSaid since your last turn:\n\n${said}\n\n${ask}`;
}

// ---------------------------------------------------------------- the service

export type GroupServiceOptions = {
  store: OrdersStore;
  team: TeamStore;
  runs: RunRegistry;
  /** The agents' chat route, in process (as the orders service starts its turns). */
  chat: ChatHandler;
  /** Whether an agent of this Space exists; absent: assumed. */
  agentExists?: (agent: string) => boolean | Promise<boolean>;
  publish?: (name: string, data: Record<string, unknown>) => void;
  /** The `needs-you` notification, as the orders service sends it; the channel follows `orders.notify`. */
  notify?: (n: { title: string; text: string; plain?: string; url: string; key: string; channel?: string }) => Promise<void>;
  /** The `needs-you` notice with this key was answered, or the group went on. */
  settled?: (key: string) => void;
  panelBase?: string;
  /** How long after an answer another request that still waits is announced; default ANOTHER_WAITS_MS. */
  anotherWaitsMs?: number;
  log?: (line: string) => void;
};

/** A member's status on the rail: idle, its turn queued, its turn running, or waiting for the person. */
export type MemberStatus = "idle" | "queued" | "working" | "waiting";

export type GroupMemberView = { role: string; agent: string; title: string; i18n?: { zh?: { title: string } }; permission: "ask" | "edit" | "full"; status: MemberStatus; sessionId: string | null; runId?: string; lead: boolean; missing?: true };
export type GroupMessageView = { id: number; speaker: string; agent?: string; text: string; status: GroupMessage["status"]; trigger?: string; cause?: number; runId?: string; createdAt: string; endedAt?: string; error?: string };

const iso = (ms: number) => new Date(ms).toISOString();

export function groupMessageView(m: GroupMessage): GroupMessageView {
  return {
    id: m.id,
    speaker: m.speaker,
    ...(m.agent ? { agent: m.agent } : {}),
    text: m.text,
    status: m.status,
    ...(m.trigger ? { trigger: m.trigger } : {}),
    ...(m.cause !== null ? { cause: m.cause } : {}),
    ...(m.runId ? { runId: m.runId } : {}),
    createdAt: iso(m.createdAt),
    ...(m.endedAt !== null ? { endedAt: iso(m.endedAt) } : {}),
    ...(m.error ? { error: m.error } : {}),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class GroupService {
  private readonly store: OrdersStore;
  private readonly log: (line: string) => void;
  private readonly locks = new Map<number, Promise<void>>();
  /** Turns whose runs are followed, by run id: the group, the turn, the approvals and questions it waits on. */
  private readonly followed = new Map<string, { topicId: number; turnId: number; asking: Map<string, string> }>();
  /** The requests the person was told of since the group began to wait, and the groups' pending looks at what else waits. */
  private readonly told = new Map<number, Set<string>>();
  private readonly reminders = new Set<number>();

  constructor(private readonly opts: GroupServiceOptions) {
    this.store = opts.store;
    this.log = opts.log ?? ((l) => console.log(`[orders] ${l}`));
  }

  /** After a restart: a turn whose run did not live to its end is settled from the run's record; queued turns go on. */
  start(): void {
    for (const id of this.store.groups.groupsWithOpenTurns()) {
      for (const turn of this.store.groups.open(id)) {
        if (turn.status !== "running") continue;
        if (!turn.runId || !this.follow(turn.runId, id, turn.id)) this.finish(id, turn.id, null, [], "ai-space restarted during the turn");
      }
      this.kick(id);
    }
  }

  /** Resolves once every group's queue has settled (tests). */
  async idle(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      await Promise.all([...this.locks.values()]);
      await Bun.sleep(0);
      if (this.locks.size === 0) return;
    }
  }

  // ---------------------------------------------------------------- views

  group(id: number): Topic {
    const t = this.store.topic(id);
    if (!t || t.kind !== "group") throw new OrdersError(404, `unknown group ${id}`);
    return t;
  }

  /** The members as the page shows them: the team's names and permission, each one's status now. */
  memberViews(t: Topic): GroupMemberView[] {
    const open = this.store.groups.open(t.id);
    return this.store.groups.members(t.id).map((m) => {
      const team = this.opts.team.get(m.role);
      const running = open.find((o) => o.speaker === m.role && o.status === "running");
      const waits = running?.runId ? (this.followed.get(running.runId)?.asking.size ?? 0) > 0 : false;
      const status: MemberStatus = waits ? "waiting" : running ? "working" : open.some((o) => o.speaker === m.role) ? "queued" : "idle";
      const zh = team?.i18n?.zh?.title;
      return {
        role: m.role,
        agent: team?.agent ?? m.agent,
        title: team?.title ?? m.role,
        ...(zh ? { i18n: { zh: { title: zh } } } : {}),
        permission: team?.permission ?? "ask",
        status,
        sessionId: m.sessionId,
        ...(running?.runId ? { runId: running.runId } : {}),
        lead: m.role === t.groupLead,
        ...(team ? {} : { missing: true as const }),
      };
    });
  }

  /** What the group's running turn waits on: its approvals and questions. */
  asking(t: Topic): string[] {
    const out: string[] = [];
    for (const f of this.followed.values()) if (f.topicId === t.id) out.push(...f.asking.values());
    return out;
  }

  // ---------------------------------------------------------------- create and change

  /** The members a group may take: enabled members of the team, on this Space. */
  private async checkMember(role: unknown): Promise<TeamMember> {
    if (typeof role !== "string" || !role.trim()) throw new OrdersError(400, "a member is the role of a team member (director, engineer, ...)");
    const m = this.opts.team.get(role.trim());
    const roles = () => this.opts.team.list().filter((x) => x.enabled && x.agent.split("/").length === 2).map((x) => x.role).join(", ");
    if (!m) throw new OrdersError(400, `${role} is not a role of the team; a group takes ${roles() || "no one"}`);
    if (!m.enabled) throw new OrdersError(400, `${m.title} (${m.role}) is disabled on the team; enable it in Team first`);
    const parts = m.agent.split("/");
    if (parts.length === 3) throw new OrdersError(400, `${m.title} runs on ${parts[0]}; a group's members are agents of this Space`);
    if (this.opts.agentExists && !(await this.opts.agentExists(m.agent))) throw new OrdersError(400, `${m.title}'s agent ${m.agent} is not on this Space any more`);
    return m;
  }

  private async checkRoles(raw: unknown, what: string): Promise<TeamMember[]> {
    if (!Array.isArray(raw)) throw new OrdersError(400, `${what} must be a list of team roles`);
    const out: TeamMember[] = [];
    for (const r of raw) {
      const m = await this.checkMember(r);
      if (out.some((x) => x.role === m.role)) throw new OrdersError(400, `${m.role} is listed twice`);
      out.push(m);
    }
    return out;
  }

  /** A new group: `{ title, members: [role], lead? }`; the lead defaults to the Director when it is a member, else the first member. */
  async create(raw: Record<string, unknown>): Promise<Topic> {
    const extra = Object.keys(raw).filter((k) => !["title", "members", "lead"].includes(k));
    if (extra.length) throw new OrdersError(400, `unknown field ${extra.join(", ")}`);
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    if (!title) throw new OrdersError(400, "title must be a non-empty string");
    const members = await this.checkRoles(raw.members, "members");
    if (members.length < MIN_GROUP_MEMBERS) throw new OrdersError(400, `a group has at least ${MIN_GROUP_MEMBERS} members besides you`);
    if (members.length > MAX_GROUP_MEMBERS) throw new OrdersError(400, `a group has at most ${MAX_GROUP_MEMBERS} members`);
    let lead = members.some((m) => m.role === DIRECTOR_ROLE) ? DIRECTOR_ROLE : members[0]!.role;
    if (raw.lead !== undefined && raw.lead !== null) {
      if (typeof raw.lead !== "string" || !members.some((m) => m.role === raw.lead)) throw new OrdersError(400, "lead must be one of the group's members");
      lead = raw.lead;
    }
    const t = this.store.addGroup(clip(title, MAX_TITLE), lead);
    for (const m of members) this.store.groups.addMember(t.id, m.role, m.agent);
    this.publish("order.state", { topic: { id: t.id, title: t.title }, kind: "group", state: "done" });
    return this.group(t.id);
  }

  /** Rename, archive, set the lead, add and remove members: `{ title?, archived?, lead?, add?: [role], remove?: [role] }`. */
  async patch(id: number, raw: Record<string, unknown>): Promise<Topic> {
    const t = this.group(id);
    const extra = Object.keys(raw).filter((k) => !["title", "archived", "lead", "add", "remove"].includes(k));
    if (extra.length) throw new OrdersError(400, `unknown field ${extra.join(", ")}`);
    if (raw.title !== undefined && (typeof raw.title !== "string" || !raw.title.trim())) throw new OrdersError(400, "title must be a non-empty string");
    if (raw.archived !== undefined && typeof raw.archived !== "boolean") throw new OrdersError(400, "archived must be true or false");
    const current = this.store.groups.members(id);
    const add = raw.add === undefined ? [] : await this.checkRoles(raw.add, "add");
    for (const m of add) if (current.some((c) => c.role === m.role)) throw new OrdersError(400, `${m.title} is in the group already`);
    const remove = raw.remove === undefined ? [] : raw.remove;
    if (!Array.isArray(remove) || remove.some((r) => typeof r !== "string")) throw new OrdersError(400, "remove must be a list of the group's roles");
    const open = this.store.groups.open(id);
    for (const r of remove as string[]) {
      if (!current.some((c) => c.role === r)) throw new OrdersError(400, `${r} is not in the group`);
      if (open.some((o) => o.speaker === r && o.status === "running")) throw new OrdersError(409, `${this.nameOf(r)} is taking its turn; stop it first`);
    }
    const after = [...current.map((c) => c.role).filter((r) => !(remove as string[]).includes(r)), ...add.map((m) => m.role)];
    if (after.length < MIN_GROUP_MEMBERS) throw new OrdersError(400, `a group has at least ${MIN_GROUP_MEMBERS} members besides you`);
    if (after.length > MAX_GROUP_MEMBERS) throw new OrdersError(400, `a group has at most ${MAX_GROUP_MEMBERS} members`);
    if (raw.lead !== undefined && (typeof raw.lead !== "string" || !after.includes(raw.lead))) throw new OrdersError(400, "lead must be one of the group's members");
    for (const r of remove as string[]) {
      this.store.groups.cancelPending(id, r);
      this.store.groups.removeMember(id, r);
    }
    for (const m of add) this.store.groups.addMember(id, m.role, m.agent);
    const lead = typeof raw.lead === "string" ? raw.lead : after.includes(t.groupLead ?? "") ? t.groupLead! : after.includes(DIRECTOR_ROLE) ? DIRECTOR_ROLE : after[0]!;
    if (lead !== t.groupLead) this.store.setGroupLead(id, lead);
    this.store.patchTopic(id, { ...(typeof raw.title === "string" ? { title: clip(raw.title.trim(), MAX_TITLE) } : {}), ...(typeof raw.archived === "boolean" ? { archived: raw.archived } : {}) });
    this.refresh(id);
    return this.group(id);
  }

  // ---------------------------------------------------------------- the person writes

  /** The person's message: stored, then each member it addresses gets a turn, in order. A repeated id answers the first message. */
  post(id: number, input: { text?: unknown; clientId?: unknown }): { message: GroupMessage; turns: string[]; created: boolean } {
    const t = this.group(id);
    if (t.archived) throw new OrdersError(409, "the group is archived; bring it back to write in it");
    if (input.clientId !== undefined && (typeof input.clientId !== "string" || !UUID.test(input.clientId))) throw new OrdersError(400, "id must be a UUID, the same on every retry");
    const repeat = typeof input.clientId === "string" ? this.store.groups.byClientId(input.clientId) : undefined;
    if (repeat) return { message: repeat, turns: [], created: false };
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text) throw new OrdersError(400, "text is empty");
    if (text.length > MAX_ORDER_TEXT) throw new OrdersError(413, `text is ${text.length} characters; the limit is ${MAX_ORDER_TEXT}`);
    const members = this.store.groups.members(id);
    const roles = addressed(text, this.named(members), t.groupLead ?? members[0]!.role);
    const message = this.store.groups.addPersonMessage(id, text, typeof input.clientId === "string" ? input.clientId : null);
    const pending = new Set(this.store.groups.open(id).filter((o) => o.status === "pending").map((o) => o.speaker));
    const turns: string[] = [];
    for (const r of roles) {
      // A member already waiting for its turn will read this message then.
      if (pending.has(r)) continue;
      this.store.groups.addTurn(id, r, members.find((m) => m.role === r)!.agent, "person", message.id);
      turns.push(r);
    }
    this.store.touch(id);
    this.kick(id);
    this.refresh(id);
    return { message, turns, created: true };
  }

  /** Stop the group: its running turn is stopped and the turns still queued are dropped. */
  stop(id: number): { stopped: boolean; cancelled: number } {
    this.group(id);
    const cancelled = this.store.groups.cancelPending(id);
    const running = this.store.groups.open(id).find((o) => o.status === "running");
    const stopped = running?.runId ? this.opts.runs.stop(running.runId) : false;
    this.refresh(id);
    return { stopped, cancelled };
  }

  // ---------------------------------------------------------------- turns

  private named(members: GroupMember[]): Named[] {
    const team = members.map((m) => ({ role: m.role, row: this.opts.team.get(m.role) }));
    const named = team.map(({ role, row }) => ({ role, names: [role, row?.title ?? "", row?.i18n?.zh?.title ?? ""] }));
    // A name a member had before still finds it, unless another member of the group has it now.
    const taken = new Set(named.flatMap((n) => n.names.map((x) => x.toLowerCase())));
    return named.map((n, i) => {
      const former = team[i]!.row?.former;
      return former && !taken.has(former.toLowerCase()) ? { ...n, names: [...n.names, former] } : n;
    });
  }

  private nameOf(role: string): string {
    if (role === PERSON) return "The person";
    return this.opts.team.get(role)?.title ?? role;
  }

  /** Take the group's next queued turn, one group at a time; a turn that cannot start is recorded and the next one is taken. */
  private kick(id: number): void {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.then(() => this.next(id)).catch((e) => this.log(`group ${id}: ${(e as Error).message}`));
    this.locks.set(id, next);
    void next.finally(() => {
      if (this.locks.get(id) === next) this.locks.delete(id);
    });
  }

  private async next(id: number): Promise<void> {
    for (let i = 0; i < MAX_GROUP_MEMBERS * 4; i++) {
      const open = this.store.groups.open(id);
      if (open.some((o) => o.status === "running")) return;
      const turn = open.find((o) => o.status === "pending");
      if (!turn) return this.refresh(id);
      if (await this.startTurn(id, turn)) return;
    }
  }

  /** Start a member's turn on its session of the group; false when it could not start (recorded as the turn's error). */
  private async startTurn(id: number, turn: GroupMessage): Promise<boolean> {
    const t = this.group(id);
    const role = turn.speaker;
    const fail = (why: string) => {
      this.log(`group ${id}: ${role}'s turn did not start: ${why}`);
      this.finish(id, turn.id, null, [], why);
      return false;
    };
    let member = this.store.groups.member(id, role);
    if (!member) return fail(`${role} is not in the group any more`);
    let team: TeamMember;
    try {
      team = await this.checkMember(role);
    } catch (e) {
      return fail((e as Error).message);
    }
    if (team.agent !== member.agent) {
      // The team gave the role another agent: its old session is not this agent's.
      this.store.groups.setAgent(id, role, team.agent);
      member = this.store.groups.member(id, role)!;
    }
    const members = this.store.groups.members(id);
    const said = this.store.groups.saidAfter(id, member.seen);
    const lines = said
      .filter((m) => m.speaker !== role && (m.speaker === PERSON || m.status === "done" || (m.status === "stopped" && m.text.trim())))
      .map((m) => ({ who: m.speaker === PERSON ? "Person" : this.nameOf(m.speaker), text: m.text, mark: m.id === turn.cause }));
    const cause = turn.cause !== null ? this.store.groups.message(turn.cause) : undefined;
    // The message that addressed it was given in an earlier turn (it was queued again): show it once more, marked.
    if (cause && !lines.some((l) => l.mark) && (cause.speaker === PERSON || cause.status === "done")) lines.push({ who: cause.speaker === PERSON ? "Person" : this.nameOf(cause.speaker), text: cause.text, mark: true });
    const message = groupTurnMessage({
      title: t.title,
      me: { role, name: team.title },
      members: members.map((m) => ({ role: m.role, name: this.nameOf(m.role), lead: m.role === t.groupLead })),
      lines,
      by: cause ? (cause.speaker === PERSON ? "The person" : this.nameOf(cause.speaker)) : "The person",
      handedOver: turn.trigger === "agent",
    });
    const permissionMode = PERMISSION_MODE[team.permission];
    const body = {
      message,
      ...(member.sessionId ? { sessionId: member.sessionId } : team.model ? { model: team.model } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      interactive: true,
    };
    let started: TurnStart;
    try {
      // In process only: a group's turns get no run token, so no member delegates from a group.
      started = await startTurn(this.opts.chat, team.agent, body, { noRunToken: true });
    } catch (e) {
      return fail((e as Error).message);
    }
    if (!started.started && started.busy) return fail(`${team.title}'s conversation of this group has a turn running elsewhere (its chat window); write again once it ended`);
    if (!started.started) return fail(clip(started.reason || `HTTP ${started.status}`, MAX_SUMMARY));
    const { runId } = started;
    this.store.groups.started(turn.id, runId);
    // Only what this turn was given: what is said while it runs, or before a turn that does not start, is still to come.
    const lastSeq = said.at(-1)?.seq;
    if (lastSeq) this.store.groups.setSeen(id, role, lastSeq);
    this.store.touch(id);
    this.follow(runId, id, turn.id);
    this.refresh(id);
    return true;
  }

  /** Follow a member's run: its approvals and questions while it runs, its end. False for a run the registry does not know. */
  private follow(runId: string, topicId: number, turnId: number): boolean {
    if (this.followed.has(runId)) return true;
    const entry = { topicId, turnId, asking: new Map<string, string>() };
    this.followed.set(runId, entry);
    const lines: string[] = [];
    const off = this.opts.runs.subscribe(runId, 0, {
      onEvent: (ev) => {
        lines.push(ev.line);
        const kind = /^\s*\{\s*"type"\s*:\s*"(approval_request|approval_resolved)"/.exec(ev.line)?.[1];
        if (!kind) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(ev.line);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object" || !("id" in parsed) || typeof parsed.id !== "string") return;
        if (kind === "approval_request") {
          const p = parsed as { title?: unknown; tool?: unknown; questions?: { question?: unknown }[] };
          const q = Array.isArray(p.questions) ? p.questions[0]?.question : undefined;
          const role = this.store.groups.message(turnId)?.speaker ?? "";
          const asked = typeof q === "string" ? q : typeof p.title === "string" ? p.title : `Approve ${String(p.tool ?? "a step")}`;
          entry.asking.set(parsed.id, clip(`${this.nameOf(role)}: ${asked}`, 200));
        } else entry.asking.delete(parsed.id);
        this.refresh(topicId);
      },
      onEnd: (run) => {
        this.followed.delete(runId);
        this.finish(topicId, turnId, run, lines);
      },
    });
    if (!off) {
      this.followed.delete(runId);
      return false;
    }
    return true;
  }

  /**
   * A turn ended (or did not start: `run` null, with why): its reply is said, its session kept; a
   * reply that hands over queues the members it names, until the bound holds the next hand-over; the
   * group's next turn is taken.
   */
  private finish(topicId: number, turnId: number, run: RunInfo | null, lines: string[], why?: string): void {
    const turn = this.store.groups.message(turnId);
    if (!turn || (turn.status !== "running" && turn.status !== "pending")) return;
    const role = turn.speaker;
    const reply = stripStatus(finalText(lines)).trim();
    const status = run?.status === "done" ? "done" : run?.status === "stopped" ? "stopped" : "error";
    const error = status === "error" ? clip(why ?? run?.error ?? run?.status ?? "the turn failed", MAX_SUMMARY) : null;
    const sid = run?.sid ?? run?.sessionId;
    if (sid && this.store.groups.member(topicId, role)) this.store.groups.setSession(topicId, role, sid);
    const said = this.store.groups.ended(turnId, { status, text: reply, error });
    this.store.touch(topicId);
    if (reply) this.store.patchTopic(topicId, { summary: clip(`${this.nameOf(role)}: ${reply}`, MAX_SUMMARY) });
    if (status === "done" && reply) {
      const members = this.store.groups.members(topicId);
      const pending = new Set(this.store.groups.open(topicId).filter((o) => o.status === "pending").map((o) => o.speaker));
      for (const r of handovers(reply, this.named(members), role)) {
        if (pending.has(r)) continue;
        if (this.store.groups.agentTurnsSincePerson(topicId) >= MAX_AGENT_TURNS) {
          this.store.groups.addHeld(topicId, r, said.id);
          this.log(`group ${topicId}: ${role} handed over to ${r} after ${MAX_AGENT_TURNS} member turns in a row; held for the person`);
          break;
        }
        this.store.groups.addTurn(topicId, r, members.find((m) => m.role === r)!.agent, "agent", said.id);
        pending.add(r);
      }
    }
    this.kick(topicId);
    this.refresh(topicId);
  }

  // ---------------------------------------------------------------- state

  /**
   * The group's state now: `needs-you` while a turn waits for an approval or a question, or once the
   * last thing said is a held hand-over or a reply ending in a question; `working` while a turn runs or
   * waits its turn; `failed` when the last turn failed; else `done`.
   */
  private refresh(id: number): void {
    const t = this.store.topic(id);
    if (!t || t.kind !== "group") return;
    const asking = this.asking(t);
    const open = this.store.groups.open(id);
    const last = this.store.groups.lastSaid(id);
    let state: TopicState;
    let asked: string | undefined;
    if (asking.length) {
      state = "needs-you";
      asked = asking.at(-1);
    } else if (open.length) state = "working";
    else if (last?.status === "held") {
      state = "needs-you";
      asked = `${this.nameOf(last.cause !== null ? (this.store.groups.message(last.cause)?.speaker ?? "") : "")} handed over to ${this.nameOf(last.text)} after ${MAX_AGENT_TURNS} member turns in a row; write to go on.`;
    } else if (last && last.speaker !== PERSON && last.speaker !== SPACE_SPEAKER && last.status === "error") state = "failed";
    else if (last && last.speaker !== PERSON && last.status === "done" && endsWithQuestion(last.text)) {
      state = "needs-you";
      asked = `${this.nameOf(last.speaker)}: ${lastWords(last.text)}`;
    } else state = "done";
    if (t.state === state) return this.anotherWaits(id);
    this.store.patchTopic(id, { state });
    if (state === "needs-you") this.told.set(id, new Set(this.requests(id).map((r) => r.id)));
    else this.told.delete(id);
    this.publish("order.state", { topic: { id, title: t.title }, kind: "group", state, ...(t.summary && state !== "working" ? { summary: clip(t.summary, MAX_SUMMARY) } : {}) });
    if (state === "needs-you") void this.notifyWaiting(t, asked ?? t.summary);
    else if (state !== "failed") this.opts.settled?.(`orders:group:${id}`);
  }

  /** What a group's turn waits on now, each request with an id. */
  private requests(id: number): { id: string; words: string }[] {
    return [...this.followed].filter(([, f]) => f.topicId === id).flatMap(([run, f]) => [...f.asking].map(([request, words]) => ({ id: `${run}/${request}`, words })));
  }

  /** A request that came while another waited was not announced: once that one is answered they are told of it, after a moment, as in a topic (service.ts). */
  private anotherWaits(id: number): void {
    const untold = () => nextUntold(this.told.get(id), this.requests(id), (r) => r.id);
    if (this.reminders.has(id) || !untold()) return;
    this.reminders.add(id);
    setTimeout(() => {
      this.reminders.delete(id);
      const next = untold();
      const t = this.store.topic(id);
      if (!next || !t) return;
      this.told.get(id)!.add(next.id);
      void this.notifyWaiting(t, next.words);
    }, this.opts.anotherWaitsMs ?? ANOTHER_WAITS_MS).unref();
  }

  private async notifyWaiting(t: Topic, asked: string): Promise<void> {
    const setting = this.store.settings().notify;
    if (setting === "off" || !this.opts.notify) return;
    try {
      await this.opts.notify({ title: `Waiting for you: ${t.title}`, ...askedWords(asked, "A member of the group asks you something."), url: `${this.opts.panelBase ?? ""}/#group=${t.id}`, key: `orders:group:${t.id}`, ...(setting !== "default" ? { channel: setting } : {}) });
    } catch (e) {
      this.log(`group ${t.id}: notification not sent: ${(e as Error).message}`);
    }
  }

  private publish(name: string, data: Record<string, unknown>): void {
    try {
      this.opts.publish?.(name, data);
    } catch (e) {
      this.log(`space/${name} not published: ${(e as Error).message}`);
    }
  }
}
