import { RunStateError, type RunInfo, type RunRegistry } from "../agents/runs.ts";
import { type ChatImage, MAX_CHAT_IMAGES, MAX_CHAT_IMAGES_BYTES } from "../agents/images.ts";
import { DIRECTOR_AGENT } from "../agents/builtin.ts";
import { startTurn } from "../agents/turn.ts";
import { finalText } from "../feedback/prompt.ts";
import { type PendingRequest, pendingOf } from "../notify/reply.ts";
import { askedWords, nextUntold } from "../notify/turn.ts";
import { clip } from "../text.ts";
import { CHAT_EFFORTS, type ApprovalDecision, type ChatFeatures, type QuestionAnswers } from "../runtimes/types.ts";
import { DIRECTOR_ROLE, PERMISSION_MODE, type TeamMember, type TeamStore } from "../team/store.ts";
import { type Evaluate, GoalLoop, parseGoalInput } from "./goals.ts";
import { transcriptPrompt } from "./import.ts";
import { plainTurnMessage, turnMessage } from "./prompt.ts";
import { ScheduledOrders } from "./scheduled-orders.ts";
import type { OrderSchedule } from "./schedules.ts";
import { gatewayModelGone, gatewayModelOf } from "../runtimes/gateway-models.ts";
import { type Candidate, SORT_SYSTEM, fallbackTitle, parseDecision, sortPrompt } from "./sort.ts";
import { splitChoices } from "../agents/choices.ts";
import { endsWithQuestion, lastWords, parseStatus, stripStatus } from "./status.ts";
import type { NewOrder, OrdersStore } from "./store.ts";
import {
  MAX_CANDIDATES,
  MAX_IMAGE_BYTES,
  MAX_ORDER_TEXT,
  MAX_SUMMARY,
  MAX_TITLE,
  MAX_TOPIC_DAYS,
  MIN_TOPIC_DAYS,
  ORDER_VIA,
  type Order,
  type OrderVia,
  type OrdersSettings,
  OrdersError,
  type RoutedBy,
  SORT_TIMEOUT_MS,
  type Topic,
  type TopicIssue,
  type TopicMode,
  type TopicState,
  orderUrl,
  runtimeOf,
  sniffImage,
} from "./types.ts";
import type { Handler as ChatHandler } from "../http.ts";

/**
 * The orders service (docs/orders.md): stores an order, sorts it into a topic with one model call,
 * and starts a turn of the built-in Director (`space/director`) on the topic's session, in process
 * through the agents' own chat route as the feedback service starts the Fix Engineer. A topic's
 * state is computed from its runs and the Director's status line; each change is published as
 * `space/order.state`, and a topic that starts waiting for the person is notified once.
 *
 * An order for a topic whose turn is running is added to that turn (`steer`); when the runtime
 * cannot take it, or the turn has just ended, it waits and starts the next turn when this one ends.
 * Orders of one topic are handled one at a time, in order; sorting is one order at a time too.
 *
 * The command desk (docs/orders.md#the-command-desk-as-built): a topic may be led by another member
 * of the team instead of the Director (its turns go to that member's agent, with its team model and
 * permission), may run in plan mode and with an effort, an order may be queued for the next turn
 * instead of steered into the running one, and orders may be given on a schedule (`scheduled-orders.ts`).
 */


export type OrdersServiceOptions = {
  store: OrdersStore;
  team: TeamStore;
  runs: RunRegistry;
  /** The agents' chat route (`POST /api/agents/:app/:agent/chat`), called in process. */
  chat: ChatHandler;
  /** The sorting call: the model's answer, or undefined when it failed. */
  decide: (prompt: string, system: string, signal: AbortSignal) => Promise<string | undefined>;
  /** A topic's conversation, for the sorting prompt: the lead's session's messages, oldest first. */
  messages?: (sessionId: string, agent: string) => Promise<{ role: string; text: string }[]>;
  /** Publish a `space/<name>` event on the bus. */
  publish?: (name: string, data: Record<string, unknown>) => void;
  /**
   * Send the `needs-you` notification, or what became of a scheduled order (`level` info: it is done; absent: something is asked or went wrong); `channel` undefined is the default channel. `topic` is the reply
   * target: a reply in the inbox becomes an order in it (docs/notify.md#replying-from-the-inbox).
   */
  notify?: (n: { title: string; text: string; plain?: string; url: string; key: string; level?: "info"; channel?: string; topic?: number }) => Promise<void>;
  /** The `needs-you` notice with this key was answered, or the topic went on: it asks for nothing any more. */
  settled?: (key: string) => void;
  /** The panel's address for the notification's link (`https://panel.example`); empty: a path. */
  panelBase?: string;
  /** The notify channels that exist, for the setting's check. */
  channels?: () => string[];
  /**
   * The delegations of the Director's sessions (docs/orders.md#state): a topic is `working` while one
   * of its delegations runs and `needs-you` while a delegate waits for the person.
   */
  delegations?: {
    activity: (session: string) => { running: boolean; waiting: boolean; asking: string[]; /** `asking` with each request's id. */ requests?: { id: string; words: string }[]; full: boolean };
    onChange: (fn: (d: { id: number; label: string; from: { session: string | null }; root?: { session: string | null }; to: { title: string; role: string }; state: string; asking: string[] }) => void) => () => void;
    onHeld: (fn: (d: { id: number; label: string; from: { session: string | null }; root?: { session: string | null }; to: { title: string; role: string } }) => void) => () => void;
    /** The runs on this Space of the session's delegations that wait for the person (`waitingOn`). */
    waitingRuns?: (session: string) => { run: string; who: string }[];
  };
  /**
   * The models a topic may take (docs/orders.md#the-model-of-a-topic): the team route's options for
   * this Space, `runtime/tier`. Absent: no topic or order takes a model (400).
   */
  modelOptions?: () => { value: string; runtime: string }[];
  /** The runtime a lead's session ran on, from the chat sessions' record; undefined when unknown. */
  sessionRuntime?: (sessionId: string, agent: string) => string | undefined;
  /** Whether an agent of this Space exists (a member chosen as a topic's lead must still be there); absent: assumed. */
  agentExists?: (agent: string) => boolean | Promise<boolean>;
  /** The runtime a new conversation of an agent starts on when the turn names no model; undefined when unknown. */
  agentRuntime?: (agent: string) => string | undefined | Promise<string | undefined>;
  /**
   * What a runtime's interactive turns do with plan mode, an effort and an added message
   * (`chatFeatures` in runtimes/types.ts); undefined for a runtime it does not know: plan and effort go as asked.
   */
  chatFeatures?: (runtime: string) => ChatFeatures | undefined;
  /** The proposal call of a scheduled order (`orders.schedule`): the model's answer, or undefined when it failed. */
  propose?: (prompt: string, system: string, signal: AbortSignal) => Promise<string | undefined>;
  proposeTimeoutMs?: number;
  /** The schedules' ticker (every 30 s and once at start); false in tests that tick by hand. */
  scheduleTicker?: boolean;
  sortTimeoutMs?: number;
  /** A topic's goal check (`orders.goal`, docs/orders.md#goals); absent: a goal can be set, and its check says it could not run. */
  evaluateGoal?: Evaluate;
  goalTimeoutMs?: number;
  /** How long after an answer another request that still waits is announced; default ANOTHER_WAITS_MS. */
  anotherWaitsMs?: number;
  /** A topic waits for the person though none of its turns is asking: its goal stands still, or a delegate's result was held. */
  onWaits?: (topicId: number) => void;
  log?: (line: string) => void;
  now?: () => number;
};

export type SubmitInput = {
  clientId?: string;
  text: string;
  via?: string;
  image?: { bytes: Uint8Array; mime?: string };
  /** The person filed it under this topic themselves (the page's box in a topic). */
  topicId?: number;
  /** The model the person chose in the page's box; it becomes the topic's model (one of `modelOptions`). */
  model?: string;
  /**
   * The role of the team member the order is for: omitted or `director`, the Director (sorted unless a
   * topic is named); another enabled member of this Space, a new topic led by it (with a topic: its lead).
   */
  to?: string;
  /** Saved on the topic the order lands in: `plan`, or null for the lead's permission. */
  mode?: TopicMode | null;
  /** Saved on the topic the order lands in: one of `CHAT_EFFORTS`, or null for the runtime's default. */
  effort?: string | null;
  /** `now` (default): steered into a running turn; `queue`: waits for the running turn's end. */
  when?: "now" | "queue";
  /** A goal for the topic the order lands in, `{ text, doneWhen, maxRounds? }` (docs/orders.md#goals). */
  goal?: unknown;
  /** In process only (a scheduled order, an issue): open a new topic with this title, no sorting call; `issue` is kept on it. */
  newTopic?: { title: string; by: RoutedBy; issue?: TopicIssue };
  /**
   * In process only (a Fix this request, docs/feedback.md#through-orders): what a member's turn is given in
   * place of the words. The page and the events still show `text`. Never read from a request's body.
   */
  brief?: string;
};

/** A topic's lead: its agent, its team row (undefined when removed since), and whether it is the Director. */
export type Lead = { agent: string; member: TeamMember | undefined; director: boolean };

/** What `TopicView.lead` carries: who leads the topic, as the team names it. */
export type LeadView = { agent: string; role: string; title: string; i18n?: { zh?: { title?: string } }; permission: "ask" | "edit" | "full" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
/** A message on its way into a running turn, and the orders in it. */
type Given = { text: string; orders: number[]; read: boolean };
/** The chat route's longest message (agents/api.ts MAX_MESSAGE). */
const MAX_TURN_MESSAGE = 20_000;
/** Time to answer the other requests of a topic one after another before the next one is announced. */
const ANOTHER_WAITS_MS = 15_000;

export class OrdersService {
  private readonly store: OrdersStore;
  private readonly runs: RunRegistry;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private sorting: Promise<void> = Promise.resolve();
  private readonly locks = new Map<number, Promise<void>>();
  /** Runs whose events are followed, by run id: the topic and the approvals it waits on. */
  private readonly followed = new Map<string, Followed>();
  /** Topics whose turn is being started here, with their orders: that run is no turn of the person's in the chat. */
  private readonly starting = new Set<number>();
  private unwatch: (() => void) | null = null;
  private readonly offs: (() => void)[] = [];
  /** Topics' goals: checked when a turn ends done, one more round when not met (orders/goals.ts). */
  readonly goals: GoalLoop;
  /** Scheduled orders: their routes, the ticker and the proposal call (orders/scheduled-orders.ts). */
  readonly scheduled: ScheduledOrders;

  constructor(private readonly opts: OrdersServiceOptions) {
    this.store = opts.store;
    this.runs = opts.runs;
    this.log = opts.log ?? ((l) => console.log(`[orders] ${l}`));
    this.now = opts.now ?? Date.now;
    this.goals = new GoalLoop({
      store: opts.store.goals,
      orders: opts.store,
      evaluate: opts.evaluateGoal,
      timeoutMs: opts.goalTimeoutMs,
      log: this.log,
      host: {
        busy: (topic) => {
          const act = this.delegationActivity(topic);
          return Boolean(this.running(topic)) || act.running || act.waiting;
        },
        messages: async (topic) => (topic.sessionId && this.opts.messages ? await this.opts.messages(topic.sessionId, this.lead(topic).agent) : []),
        dispatch: (topicId) => void this.dispatch(topicId),
        needsYou: (topicId, words) => {
          this.lastReportedNeedsYou.add(topicId);
          this.setState(topicId, "needs-you", undefined, words);
          this.opts.onWaits?.(topicId);
        },
      },
    });
    this.scheduled = new ScheduledOrders({
      store: opts.store,
      team: opts.team,
      host: {
        submit: (input) => this.submit(input),
        sessionRuntime: (topic) => this.sessionRuntime(topic),
        leadFor: (to, filed) => this.leadFor(to, filed),
        lead: (topic) => this.lead(topic),
        checkModel: (model, topic) => this.checkModel(model, topic),
      },
      propose: opts.propose,
      proposeTimeoutMs: opts.proposeTimeoutMs,
      notify: (s, reason, topic) => this.notifySchedule(s, reason, topic),
      notifyDone: (s, answer, topic) => this.notifyScheduleDone(s, answer, topic),
      scheduleTicker: opts.scheduleTicker,
      log: this.log,
      now: this.now,
    });
  }

  // ---------------------------------------------------------------- lifecycle

  /**
   * After a restart: a topic whose turn did not live to its end shows `failed` (the run was marked
   * interrupted), a session reported before the end is kept, orders stored but not sorted are
   * sorted, and orders sorted but not taken start their topic's next turn.
   */
  start(): void {
    for (const t of [...this.store.topics(), ...this.store.topics({ archived: true })]) {
      if (!t.runId || (t.state !== "working" && t.state !== "needs-you")) continue;
      const run = this.runs.get(t.runId);
      if (run?.status === "running") {
        this.follow(run.id, t.id);
        continue;
      }
      const sid = run?.sid ?? run?.sessionId ?? null;
      if (sid && sid !== t.sessionId) this.store.patchTopic(t.id, { sessionId: sid });
      // needs-you from the status line of a turn that ended is still true; one from an approval is not.
      if (t.state === "needs-you" && run && (run.status === "done" || run.status === "stopped")) continue;
      const failed = !run || run.status === "error" || run.status === "timeout" || run.status === "interrupted";
      this.setState(t.id, failed ? "failed" : "done", run?.error ? clip(run.error, MAX_SUMMARY) : t.summary);
      if (failed) this.scheduled.turnEnded(t.id, { as: "failed", reason: clip(run?.error || "the Space restarted while its turn ran", MAX_SUMMARY), started: true });
    }
    // A turn the person starts on a topic's session from the chat (with the topic's lead) is part of the topic too.
    this.unwatch = this.runs.watch((news) => {
      if (news.type !== "run" || news.run.status !== "running" || this.followed.has(news.run.id)) return;
      const topic = (news.run.sessionId ? this.store.topicOfSession(news.run.sessionId) : undefined) ?? this.store.topicOfRun(news.run.id);
      if (!topic || this.lead(topic).agent !== news.run.agent) return;
      this.store.patchTopic(topic.id, { runId: news.run.id });
      this.store.touch(topic.id);
      if (!this.starting.has(topic.id)) this.personTurn(topic.id, news.run);
      this.follow(news.run.id, topic.id);
      this.refresh(topic.id);
    });
    // A delegation of a topic's session moves the topic's state; a result held at the limit asks the person.
    if (this.opts.delegations) {
      // A child's child belongs to the topic all of it started from.
      this.offs.push(this.opts.delegations.onChange((d) => {
        const session = d.root?.session ?? d.from.session;
        const topic = session ? this.store.topicOfSession(session) : undefined;
        if (topic) this.refresh(topic.id, d.asking[0] ? `${d.to.title || d.to.role}: ${d.asking[0]}` : undefined);
      }));
      this.offs.push(this.opts.delegations.onHeld((d) => {
        const session = d.root?.session ?? d.from.session;
        const topic = session ? this.store.topicOfSession(session) : undefined;
        if (!topic) return;
        this.lastReportedNeedsYou.add(topic.id);
        this.setState(topic.id, "needs-you", `${d.label} (${d.to.title || d.to.role}) came back and the Director has not read it; it waits for you to look.`);
        this.opts.onWaits?.(topic.id);
      }));
    }
    // Words given to a turn that is gone were read only if it said so.
    for (const runId of new Set(this.store.sentTo().map((o) => o.runId!))) {
      const run = this.runs.get(runId);
      if (run?.status !== "running") this.settleGiven(runId, run?.status ?? "interrupted");
    }
    this.goals.start();
    this.kickSort();
    for (const id of this.store.topicsWaiting()) void this.dispatch(id);
    this.scheduled.start();
  }

  stop(): void {
    this.unwatch?.();
    this.unwatch = null;
    for (const off of this.offs.splice(0)) off();
    for (const timer of this.reminders.values()) clearTimeout(timer);
    this.reminders.clear();
    this.scheduled.stop();
  }

  /** A turn on a topic's session that this service did not start: the person's own brings an archived topic back and takes its goal up, as an order of theirs does. */
  private personTurn(topicId: number, run: RunInfo): void {
    if (run.trigger !== "user" || this.runs.unattended(run.id)) return;
    this.bringBack(topicId);
    this.goals.personOrder(topicId);
  }

  /** The person goes on in an archived topic: it is among the others again, as an archived chat is when they write in it. */
  private bringBack(topicId: number): void {
    if (this.store.topic(topicId)?.archived) this.store.patchTopic(topicId, { archived: false });
  }

  // ---------------------------------------------------------------- the lead

  /** A topic's lead: the Director, or the member the topic names (its role; its agent on an older topic). */
  lead(topic: Pick<Topic, "agent" | "leadRole">): Lead {
    if (!topic.agent || topic.agent === DIRECTOR_AGENT) return { agent: DIRECTOR_AGENT, member: this.opts.team.director(), director: true };
    if (!topic.leadRole) return { agent: topic.agent, member: this.opts.team.byAgent(topic.agent), director: false };
    // Gone from the team, or given another agent: not another member that happens to use this one.
    const member = this.opts.team.get(topic.leadRole);
    return { agent: topic.agent, member: member?.agent === topic.agent ? member : undefined, director: false };
  }

  /** The lead as the views show it; a member removed since is named by its agent, with role "" and Ask. */
  leadView(topic: Pick<Topic, "agent" | "leadRole">): LeadView {
    const { agent, member } = this.lead(topic);
    if (!member) return { agent, role: "", title: agent, permission: "ask" };
    const zh = member.i18n?.zh?.title;
    return { agent, role: member.role, title: member.title, ...(zh ? { i18n: { zh: { title: zh } } } : {}), permission: member.permission };
  }

  /**
   * The lead an order names with `to` (a role of the team): null for the Director, else the member's
   * agent and role. Refused (400): an unknown role, a disabled member, a member on another machine, an agent that
   * left the Space; with a topic, a role that is not the topic's lead.
   */
  private async leadFor(to: unknown, filed: Topic | undefined): Promise<{ agent: string; role: string | null } | null> {
    if (to === undefined || to === null) return filed?.agent ? { agent: filed.agent, role: filed.leadRole } : null;
    if (typeof to !== "string" || !to.trim()) throw new OrdersError(400, "to must be the role of a team member (director, engineer, ...)");
    const role = to.trim();
    const member = this.opts.team.get(role);
    const roles = () => this.opts.team.list().filter((m) => m.enabled).map((m) => m.role).join(", ");
    if (!member) throw new OrdersError(400, `${role} is not a role of the team; the team has ${roles() || "no one"}`);
    const agent = member.role === DIRECTOR_ROLE || member.agent === DIRECTOR_AGENT ? null : member.agent;
    if (filed) {
      if ((filed.agent ?? null) !== agent || (agent !== null && this.lead(filed).member?.role !== role)) throw new OrdersError(400, `topic ${filed.id} is led by ${this.leadView(filed).title}; an order for it goes to its lead (leave to out)`);
      return agent === null ? null : { agent, role };
    }
    if (!member.enabled) throw new OrdersError(400, `${member.title} (${role}) is disabled on the team; enable it in Team, or give the order to the Director`);
    const parts = member.agent.split("/");
    if (parts.length === 3) throw new OrdersError(400, `${member.title} runs on ${parts[0]}; a topic's lead must be an agent of this Space. Give the order to the Director, who can delegate there.`);
    if (agent && this.opts.agentExists && !(await this.opts.agentExists(agent))) throw new OrdersError(400, `${member.title}'s agent ${agent} is not on this Space any more`);
    return agent === null ? null : { agent, role };
  }

  /** A topic's delegations now: running, waiting for the person, and under full permission. */
  delegationActivity(topic: Topic): { running: boolean; waiting: boolean; asking: string[]; requests?: { id: string; words: string }[]; full: boolean } {
    return topic.sessionId && this.opts.delegations ? this.opts.delegations.activity(topic.sessionId) : { running: false, waiting: false, asking: [], full: false };
  }

  /**
   * The state of a topic from what runs now: something waits for the person (the Director's run or
   * a delegate), something works (either), or, when nothing runs any more, the end of the work.
   */
  private refresh(topicId: number, asked?: string): void {
    const topic = this.store.topic(topicId);
    if (!topic) return;
    const act = this.delegationActivity(topic);
    const director = this.running(topic);
    const directorAsking = director ? (this.followed.get(director.id)?.asking.size ?? 0) > 0 : false;
    if (directorAsking || act.waiting) this.setState(topicId, "needs-you", undefined, asked ?? act.asking[0]);
    else if (director || act.running) this.setState(topicId, "working");
    else if (topic.state === "working") this.setState(topicId, "done");
    else if (topic.state === "needs-you" && !this.lastReportedNeedsYou.has(topicId)) this.setState(topicId, "done");
    this.anotherWaits(topicId);
  }

  /** What a topic's runs wait on now, each request with an id: its lead's, then its delegates'. */
  private requests(topic: Topic): { id: string; words: string }[] {
    const own = [...this.followed].filter(([, f]) => f.topicId === topic.id).flatMap(([run, f]) => [...f.asking].map(([id, words]) => ({ id: `${run}/${id}`, words })));
    return [...own, ...(this.delegationActivity(topic).requests ?? [])];
  }

  /** The requests the person was told of since the topic began to wait, and the topics' pending looks at what else waits. */
  private readonly told = new Map<number, Set<string>>();
  private readonly reminders = new Map<number, ReturnType<typeof setTimeout>>();

  /** The request to announce next: one still waits, and every one the person was told of has its answer. */
  private untold(topicId: number): { id: string; words: string } | undefined {
    const told = this.told.get(topicId);
    const topic = told?.size ? this.store.topic(topicId) : undefined;
    if (!told || topic?.state !== "needs-you") return undefined;
    return nextUntold(told, this.requests(topic), (r) => r.id);
  }

  /**
   * A request that came while another waited was not announced. Once that one is answered the topic
   * looks settled to the person, while it stands still: after a moment, in which they may answer the
   * rest too, they are told of the next one.
   */
  private anotherWaits(topicId: number): void {
    if (this.reminders.has(topicId) || !this.untold(topicId)) return;
    const timer = setTimeout(() => {
      this.reminders.delete(topicId);
      const next = this.untold(topicId);
      if (!next) return;
      this.told.get(topicId)!.add(next.id);
      void this.notifyWaiting(this.store.topic(topicId)!, next.words);
    }, this.opts.anotherWaitsMs ?? ANOTHER_WAITS_MS);
    (timer as { unref?: () => void }).unref?.();
    this.reminders.set(topicId, timer);
  }

  /** Topics whose `needs-you` comes from the Director's own status line (not from an approval that is answered now). */
  private readonly lastReportedNeedsYou = new Set<number>();

  /** Resolves once the sorting queue and every topic's dispatch have settled (tests, shutdown). */
  async idle(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const sorting = this.sorting;
      await Promise.all([sorting, ...this.locks.values()]);
      await Bun.sleep(0);
      if (sorting === this.sorting && this.locks.size === 0) return;
    }
  }

  // ---------------------------------------------------------------- settings

  settings(): OrdersSettings {
    return this.store.settings();
  }

  setSettings(raw: unknown): OrdersSettings {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new OrdersError(400, "body must be { topicDays?, notify? }");
    const b = raw as Record<string, unknown>;
    const extra = Object.keys(b).filter((k) => k !== "topicDays" && k !== "notify");
    if (extra.length) throw new OrdersError(400, `unknown setting ${extra.join(", ")}`);
    const patch: Partial<OrdersSettings> = {};
    if (b.topicDays !== undefined) {
      if (typeof b.topicDays !== "number" || !Number.isInteger(b.topicDays) || b.topicDays < MIN_TOPIC_DAYS || b.topicDays > MAX_TOPIC_DAYS) throw new OrdersError(400, `topicDays must be a whole number of days from ${MIN_TOPIC_DAYS} to ${MAX_TOPIC_DAYS}`);
      patch.topicDays = b.topicDays;
    }
    if (b.notify !== undefined) {
      const channels = this.opts.channels?.() ?? [];
      if (typeof b.notify !== "string" || !(b.notify === "off" || b.notify === "default" || channels.includes(b.notify))) throw new OrdersError(400, `notify must be off, default${channels.length ? ` or a channel (${channels.join(", ")})` : ""}`);
      patch.notify = b.notify;
    }
    return this.store.setSettings(patch);
  }

  // ---------------------------------------------------------------- orders in

  /**
   * Take an order. A repeated client id answers the first order and does nothing else. A new one
   * is stored, published as `space/order.issued`, then sorted (or filed under the topic the person
   * named) and handed to the Director; the answer does not wait for either.
   */
  async submit(input: SubmitInput): Promise<{ order: Order; created: boolean }> {
    const clientId = input.clientId ?? crypto.randomUUID();
    if (!UUID.test(clientId)) throw new OrdersError(400, "id must be a UUID, the same on every retry");
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text) throw new OrdersError(400, input.image ? "a picture needs the words of the order with it" : "text is empty");
    if (text.length > MAX_ORDER_TEXT) throw new OrdersError(413, `text is ${text.length} characters; the limit is ${MAX_ORDER_TEXT}`);
    if (input.via !== undefined && !(ORDER_VIA as readonly string[]).includes(input.via)) throw new OrdersError(400, `via must be one of ${ORDER_VIA.join(", ")}`);
    if (input.when !== undefined && input.when !== "now" && input.when !== "queue") throw new OrdersError(400, "when must be now or queue");
    if (input.brief !== undefined && (!input.brief.trim() || input.brief.length > MAX_TURN_MESSAGE)) throw new OrdersError(413, `the brief must be 1 to ${MAX_TURN_MESSAGE} characters`);
    const topicSettings = this.topicSettings(input);
    const repeat = this.store.byClientId(clientId);
    if (repeat) return { order: repeat, created: false };
    const filed = input.topicId === undefined ? undefined : this.store.topic(input.topicId);
    if (input.topicId !== undefined && !filed) throw new OrdersError(404, `unknown topic ${input.topicId}`);
    if (filed?.kind === "group") throw new OrdersError(400, `${filed.id} is a group; write in it with POST /api/orders/groups/${filed.id}/messages`);
    const lead = await this.leadFor(input.to, filed);
    if (input.model !== undefined) this.checkModel(input.model, filed);
    // A member's order, or a scheduled one, opens its own topic: no sorting call.
    const opens = filed ? undefined : input.newTopic ? { title: clip(input.newTopic.title, MAX_TITLE), by: input.newTopic.by } : lead !== null ? { title: fallbackTitle(text), by: "person" as const } : undefined;
    let opened: Topic | undefined;
    let image: NewOrder["image"];
    if (input.image) {
      if (input.image.bytes.byteLength > MAX_IMAGE_BYTES) throw new OrdersError(413, `the picture is ${input.image.bytes.byteLength} bytes; the limit is ${MAX_IMAGE_BYTES}`);
      const mime = sniffImage(input.image.bytes);
      if (!mime) throw new OrdersError(400, "the picture must be a PNG, JPEG, WebP or GIF");
      image = { bytes: input.image.bytes, mime };
    }
    // Published the moment the row exists, so `order.issued` always comes before the order's sorting.
    const { order, created } = await this.store.add({ clientId, text, ...(input.brief ? { brief: input.brief } : {}), ...(input.via ? { via: input.via as OrderVia } : {}), ...(image ? { image } : {}), ...(input.model ? { model: input.model } : {}), ...(input.when === "queue" ? { queued: true } : {}), ...(topicSettings ? { topicSettings } : {}) }, (o) => {
      this.publish("order.issued", {
        id: o.id,
        text: clip(o.text, MAX_SUMMARY),
        via: o.via,
        ...(o.imageMime ? { image: { mime: o.imageMime, bytes: o.imageBytes } } : {}),
        createdAt: new Date(o.createdAt).toISOString(),
        url: orderUrl(o.id),
      });
      // Filed by the person (or opened for its lead) before the sorting can see it.
      if (input.topicId !== undefined) this.file(o, this.store.topic(input.topicId)!, false, "person");
      else if (opens) {
        opened = this.store.addTopic(opens.title, lead?.agent, lead?.role);
        if (input.newTopic?.issue) this.store.setTopicIssue(opened.id, input.newTopic.issue);
        this.file(o, opened, true, opens.by);
        this.publish("order.state", { topic: { id: opened.id, title: opened.title }, state: "working", order: o.id });
      }
    });
    if (!created) return { order, created };
    if (input.topicId !== undefined) void this.dispatch(input.topicId);
    else if (opened) void this.dispatch(opened.id);
    else this.kickSort();
    return { order: this.store.get(order.id) ?? order, created };
  }

  /** The mode and effort given with an order, checked: what the topic it lands in takes (undefined: nothing given). */
  private topicSettings(input: { mode?: unknown; effort?: unknown; goal?: unknown }): Order["topicSettings"] | undefined {
    const out: NonNullable<Order["topicSettings"]> = {};
    if (input.mode !== undefined) out.mode = checkMode(input.mode);
    if (input.effort !== undefined) out.effort = checkEffort(input.effort);
    if (input.goal !== undefined) out.goal = parseGoalInput(input.goal);
    return Object.keys(out).length ? out : undefined;
  }

  /**
   * Release a waiting order now (`POST /api/orders/:id/now`): a queued one is queued no more, and the
   * topic's orders go into its running turn, or start one when it is idle. One that a turn ended without
   * reading is given again the same way. 409 when it is neither, so a second press cannot give it twice.
   */
  releaseNow(orderId: number): void {
    const order = this.store.get(orderId);
    if (!order) throw new OrdersError(404, `unknown order ${orderId}`);
    if (order.topicId === null) throw new OrdersError(409, "the order is still being sorted");
    if (order.given === "unread") this.store.taken([order.id], null);
    else if (order.runId !== null) throw new OrdersError(409, `${orderLabelOf(order.id)} is not waiting: a turn took it`);
    else this.store.unqueue(order.id);
    this.bringBack(order.topicId);
    void this.dispatch(order.topicId);
  }

  /**
   * The person moves an order to another topic, or to a new one. One a turn took is only put there. One that
   * still waits starts there, or goes into the turn that runs there; a queued one waits for that turn's end.
   */
  move(orderId: number, to: { topicId?: number; title?: string }): Order {
    const order = this.store.get(orderId);
    if (!order) throw new OrdersError(404, `unknown order ${orderId}`);
    let topic: Topic | undefined;
    if (to.topicId !== undefined) {
      topic = this.store.topic(to.topicId);
      if (!topic || topic.kind === "group") throw new OrdersError(404, `unknown topic ${to.topicId}`);
    } else {
      const title = to.title?.trim() ?? "";
      if (!title) throw new OrdersError(400, "name the topic, or give the new topic's title");
      topic = this.store.addTopic(clip(title, MAX_TITLE));
      if (order.runId !== null) this.setState(topic.id, "done");
    }
    const opened = to.topicId === undefined;
    this.file(order, topic, opened, "person");
    if (order.runId === null) {
      if (opened) this.publish("order.state", { topic: { id: topic.id, title: topic.title }, state: "working", order: order.id });
      void this.startMoved(order, topic.id, opened);
    }
    return this.store.get(orderId)!;
  }

  /** Hand over a moved order that waited, once the topic it left is not just giving it to a turn there: that one has it then. */
  private async startMoved(order: Order, topicId: number, opened: boolean): Promise<void> {
    if (order.topicId !== null) await this.locks.get(order.topicId);
    if (this.store.get(order.id)?.runId === null) return this.dispatch(topicId);
    if (opened) this.setState(topicId, "done");
  }

  /** Send an order to its topic's Director again (after a failed turn): it waits for the next turn. */
  resend(orderId: number): void {
    const order = this.store.get(orderId);
    if (!order) throw new OrdersError(404, `unknown order ${orderId}`);
    if (order.topicId === null) throw new OrdersError(409, "the order is still being sorted");
    if (order.given === "sent") throw new OrdersError(409, `${orderLabelOf(order.id)} is in the running turn, which reads it at its next step`);
    this.store.taken([order.id], null);
    this.bringBack(order.topicId);
    void this.dispatch(order.topicId);
  }

  /**
   * The person closes a topic that waits for them (`needs-you`) or failed, without an answer: it
   * becomes `done` (published as any change; nothing is archived or deleted). Refused (409) while the
   * lead's turn runs or a delegation of it runs or waits, since their end decides the state. A topic
   * already `done` answers as it is. A later order starts a turn and sets the state again as usual.
   */
  finishTopic(id: number): Topic {
    const topic = this.store.topic(id);
    if (!topic || topic.kind === "group") throw new OrdersError(404, `unknown topic ${id}`);
    if (topic.state === "done") return topic;
    if (topic.state === "working") throw new OrdersError(409, "the topic is working; stop it or wait for its turn to end");
    const act = this.delegationActivity(topic);
    if (this.running(topic) || act.running || act.waiting) throw new OrdersError(409, "something of this topic still runs or waits for an answer; answer or stop it first");
    this.lastReportedNeedsYou.delete(id);
    this.setState(id, "done");
    this.scheduled.turnEnded(id, { as: "closed" });
    return this.store.topic(id)!;
  }

  /**
   * The person forks a topic (docs/sessions.md#forking-a-topic): a new topic with the same lead and
   * settings whose first turn runs on a copy of this topic's conversation as it is now, so the two go
   * on apart. Refused for a group, a topic with no conversation yet, and a runtime that cannot fork.
   */
  forkTopic(id: number): Topic {
    const topic = this.store.topic(id);
    if (!topic || topic.kind === "group") throw new OrdersError(404, `unknown topic ${id}`);
    if (!topic.sessionId) throw new OrdersError(409, "this topic has no conversation to fork yet");
    const runtime = this.sessionRuntime(topic);
    if (runtime && this.opts.chatFeatures?.(runtime)?.fork === false) throw new OrdersError(501, `runtime ${runtime} cannot fork a conversation`);
    const fork = this.store.forkTopic(topic, clip(`${topic.title} (fork)`, MAX_TITLE));
    this.log(`topic ${fork.id}: forked from topic ${topic.id}`);
    this.publish("order.state", { topic: { id: fork.id, title: fork.title }, state: fork.state });
    return fork;
  }

  /**
   * The person sets a topic's goal (`PUT /api/orders/topics/:id/goal`): it replaces any goal it had,
   * counts its rounds from 0 and, on a topic that is done and idle, is checked at once.
   */
  setGoal(id: number, raw: unknown): Topic {
    const topic = this.store.topic(id);
    if (!topic) throw new OrdersError(404, `unknown topic ${id}`);
    this.goals.set(topic, parseGoalInput(raw), { checkNow: true });
    return this.store.topic(id)!;
  }

  /** The person clears a topic's goal; a check in flight is not acted on. False when it had none. */
  clearGoal(id: number): boolean {
    const topic = this.store.topic(id);
    if (!topic || topic.kind === "group") throw new OrdersError(404, `unknown topic ${id}`);
    return this.goals.clear(topic);
  }

  /** The person renames, archives or sets the model, mode or effort of a topic; each applies to the next turn that starts. */
  renameTopic(id: number, patch: { title?: unknown; archived?: unknown; model?: unknown; mode?: unknown; effort?: unknown }): Topic {
    const topic = this.store.topic(id);
    if (!topic || topic.kind === "group") throw new OrdersError(404, `unknown topic ${id}`);
    const out: Partial<Topic> = {};
    if (patch.model !== undefined) {
      if (patch.model !== null && typeof patch.model !== "string") throw new OrdersError(400, "model must be null (the Director's setting) or one of this Space's chat models");
      if (patch.model !== null) this.checkModel(patch.model, topic);
      out.model = patch.model;
    }
    if (patch.title !== undefined) {
      if (typeof patch.title !== "string" || !patch.title.trim()) throw new OrdersError(400, "title must be a non-empty string");
      out.title = clip(patch.title.trim(), MAX_TITLE);
    }
    if (patch.archived !== undefined) {
      if (typeof patch.archived !== "boolean") throw new OrdersError(400, "archived must be true or false");
      out.archived = patch.archived;
    }
    if (patch.mode !== undefined) out.mode = checkMode(patch.mode);
    if (patch.effort !== undefined) out.effort = checkEffort(patch.effort);
    return this.store.patchTopic(id, out)!;
  }

  /** The runtime of the topic's conversation, when it has one and the record knows it. */
  sessionRuntime(topic: Topic | undefined): string | undefined {
    // A fork's conversation runs on the runtime of the one it copies.
    const sid = topic?.sessionId ?? topic?.forkSession;
    return topic && sid ? this.opts.sessionRuntime?.(sid, this.lead(topic).agent) : undefined;
  }

  /**
   * A model the person chose for a topic (or for an order filed in it): one of the team route's
   * options, and for a topic that has a conversation, one of its runtime's. The chat route refuses
   * another runtime on an existing session ("start a new conversation to switch runtimes"), so the
   * turn would fail; a new topic is how to change runtime.
   */
  private checkModel(model: string, topic: Topic | undefined): void {
    const options = this.opts.modelOptions?.() ?? [];
    const option = options.find((o) => o.value === model);
    const gateway = gatewayModelOf(model);
    if (!option && gateway) throw new OrdersError(400, gatewayModelGone(gateway));
    if (!option) throw new OrdersError(400, `model must be one of this Space's chat models (${options.map((o) => o.value).join(", ") || "none"})`);
    const runtime = this.sessionRuntime(topic);
    if (runtime && runtimeOf(model) !== runtime) throw new OrdersError(400, `this topic's conversation runs on ${runtime}; pick one of ${runtime}'s models, or give a new order to use ${runtimeOf(model)}`);
  }

  // ---------------------------------------------------------------- in process (Fix this)

  /**
   * The turn that took an order, once its topic's hand-over has settled: the run it started, or the
   * running turn it was added to. An order that waits behind a turn that cannot take a message is
   * waited for. Throws when no turn started (the topic is `failed` and its summary says why).
   */
  async turnOf(orderId: number): Promise<string> {
    for (let round = 0; round < 50; round++) {
      const order = this.store.get(orderId);
      if (!order) throw new OrdersError(404, `unknown order ${orderId}`);
      if (order.runId) return order.runId;
      if (order.topicId === null) throw new OrdersError(409, "the order is still being sorted");
      const lock = this.locks.get(order.topicId);
      if (lock) {
        await lock;
        continue;
      }
      const topic = this.store.topic(order.topicId);
      const run = topic ? this.running(topic) : undefined;
      if (!run) throw new OrdersError(502, topic?.summary || "the turn did not start");
      // It waits for the running turn's end, which hands it over (`ended`).
      await new Promise<void>((resolve) => {
        if (!this.runs.subscribe(run.id, Number.MAX_SAFE_INTEGER, { onEvent: () => {}, onEnd: () => resolve() })) resolve();
      });
      await Bun.sleep(0);
    }
    throw new OrdersError(502, `${orderLabelOf(orderId)} was not taken by a turn`);
  }

  /**
   * What a member's turn came to, said by the caller that read its reply (Fix this reads the Fix
   * Engineer's `RESULT:` line): the topic's state and summary in place of what the turn's end gave it.
   * `needs-you` is notified as any wait. Nothing changes while a turn of the topic runs.
   */
  conclude(topicId: number, state: "done" | "needs-you" | "failed", summary: string): void {
    const topic = this.store.topic(topicId);
    if (!topic || topic.kind === "group" || this.running(topic)) return;
    if (state === "needs-you") this.lastReportedNeedsYou.add(topicId);
    else this.lastReportedNeedsYou.delete(topicId);
    this.store.patchTopic(topicId, { summary: clip(summary.trim(), MAX_SUMMARY) });
    this.setState(topicId, state, undefined, state === "needs-you" ? summary : undefined);
  }

  // ---------------------------------------------------------------- sorting

  private kickSort(): void {
    this.sorting = this.sorting.then(() => this.sortAll()).catch((e) => this.log(`sorting failed: ${(e as Error).message}`));
  }

  private async sortAll(): Promise<void> {
    for (const order of this.store.unsorted()) {
      const { into, by } = await this.decide(order);
      // Moved (and started there) or deleted by the person while the model was deciding: theirs stands, and no topic is opened for it.
      if (this.store.get(order.id)?.topicId !== null) continue;
      const created = typeof into === "string";
      const topic = created ? this.store.addTopic(into) : this.store.topic(into)!;
      this.file(order, topic, created, by);
      // A new topic starts working at once: say so, as for any later change.
      if (created) this.publish("order.state", { topic: { id: topic.id, title: topic.title }, state: "working", order: order.id });
      void this.dispatch(topic.id);
    }
  }

  private file(order: Order, topic: Topic, created: boolean, by: RoutedBy): void {
    this.store.sort(order.id, topic.id, by);
    this.store.touch(topic.id);
    // One a turn took already is only put there.
    if (order.runId === null && order.via !== "goal") this.bringBack(topic.id);
    // The model chosen with the order becomes its topic's; a topic whose conversation runs on another
    // runtime keeps its own (the sorting put the order there, and the session cannot switch runtime).
    if (order.model && order.model !== topic.model) {
      const runtime = this.sessionRuntime(topic);
      if (runtime && runtimeOf(order.model) !== runtime) this.log(`order #${order.id}: ${order.model} is not a model of topic ${topic.id}'s runtime (${runtime}); the topic keeps its model`);
      else this.store.patchTopic(topic.id, { model: order.model });
    }
    // The mode and effort chosen with the order become the topic's, like the model.
    if (order.topicSettings) {
      const { mode, effort } = order.topicSettings;
      this.store.patchTopic(topic.id, { ...(mode !== undefined ? { mode } : {}), ...(effort !== undefined ? { effort } : {}) });
    }
    // A goal given with the order becomes the topic's; any other order of the person's counts its rounds from 0 again.
    if (order.topicSettings?.goal) this.goals.set(topic, order.topicSettings.goal);
    else if (order.via !== "goal") this.goals.personOrder(topic.id);
    this.publish("order.sorted", { id: order.id, topic: { id: topic.id, title: topic.title, new: created }, by });
  }

  /** Where an order goes: the id of the topic the model chose among the recent ones, else the title of a new one. */
  private async decide(order: Order): Promise<{ into: number | string; by: RoutedBy }> {
    const since = this.now() - this.settings().topicDays * 86_400_000;
    // Only the Director's topics: a member's topic is the person's own line to that member.
    const topics = this.store.topics({ since, limit: MAX_CANDIDATES, director: true });
    const candidates: Candidate[] = await Promise.all(topics.map(async (t) => ({
      id: t.id,
      title: t.title,
      lastActiveAt: t.lastActiveAt,
      waiting: t.state === "needs-you",
      orders: this.store.ofTopic(t.id).slice(-3).map((o) => o.text),
      messages: await this.recentMessages(t),
    })));
    let answer: string | undefined;
    const ctrl = new AbortController();
    const timeoutMs = this.opts.sortTimeoutMs ?? SORT_TIMEOUT_MS;
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      answer = await Promise.race([
        this.opts.decide(sortPrompt({ text: order.text, image: Boolean(order.imagePath) }, candidates, this.now()), SORT_SYSTEM, ctrl.signal),
        new Promise<undefined>((resolve) => ctrl.signal.addEventListener("abort", () => resolve(undefined))),
      ]);
    } catch (e) {
      this.log(`order #${order.id}: the topic call failed: ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
    const decision = answer === undefined ? undefined : parseDecision(answer, candidates.map((c) => c.id));
    if (decision?.kind === "continue") return { into: decision.topicId, by: "model" };
    if (decision?.kind === "new") return { into: decision.title, by: "model" };
    this.log(`order #${order.id}: no usable topic decision (${answer === undefined ? "no answer" : JSON.stringify(clip(answer, 120))}); a new topic`);
    return { into: fallbackTitle(order.text), by: "fallback" };
  }

  private async recentMessages(t: Topic): Promise<string[]> {
    if (!t.sessionId || !this.opts.messages) return [];
    try {
      const all = await this.opts.messages(t.sessionId, this.lead(t).agent);
      return all.slice(-3).map((m) => `${m.role === "user" ? "person" : "director"}: ${m.role === "user" ? m.text : stripStatus(m.text)}`);
    } catch {
      return [];
    }
  }

  // ---------------------------------------------------------------- turns

  /** Hand a topic's waiting orders to its lead, one topic at a time. */
  private dispatch(topicId: number): Promise<void> {
    const prev = this.locks.get(topicId) ?? Promise.resolve();
    const next = prev.then(() => this.deliver(topicId)).catch((e) => this.log(`topic ${topicId}: ${(e as Error).message}`));
    this.locks.set(topicId, next);
    void next.finally(() => {
      if (this.locks.get(topicId) === next) this.locks.delete(topicId);
    });
    return next;
  }

  /** The lead's turn on the topic's session that is running now, if any. */
  private running(topic: Topic): RunInfo | undefined {
    const known = topic.runId ? this.runs.get(topic.runId) : null;
    if (known?.status === "running") return known;
    if (!topic.sessionId) return undefined;
    const agent = this.lead(topic).agent;
    return this.runs.running().find((r) => r.agent === agent && (r.sessionId === topic.sessionId || r.sid === topic.sessionId));
  }

  private async deliver(topicId: number): Promise<void> {
    // Three rounds at most: a turn that ends between the busy answer and the steer is followed by a start.
    for (let round = 0; round < 3; round++) {
      // An order of the person's goes before a goal's round that waits with it (orders/goals.ts).
      const waiting = await this.goals.yieldToPerson(topicId, this.store.waiting(topicId));
      const topic = this.store.topic(topicId);
      if (!waiting.length || !topic) return;
      const lead = this.lead(topic);
      const messageOf = (orders: Order[]) => (lead.director ? turnMessage(orders) : plainTurnMessage(orders));
      const run = this.running(topic);
      if (run) {
        // A queued order is not steered: it starts the next turn when this one ends.
        const all = waiting.filter((o) => !o.queued);
        const now = withPictures(all);
        if (!now.length) {
          this.follow(run.id, topicId);
          return;
        }
        // Followed from before the words go: the runtime may report them read before it answers.
        const followed = this.follow(run.id, topicId);
        const images = await this.images(now);
        const given: Given = { text: messageOf(now), orders: now.map((o) => o.id), read: false };
        followed?.given.push(given);
        try {
          await this.runs.steer(run.id, { message: given.text, images });
          this.store.taken(given.orders, run.id, given.read ? null : "sent");
          this.store.touch(topicId);
          this.log(`topic ${topicId}: order${now.length > 1 ? "s" : ""} ${now.map((o) => `#${o.id}`).join(", ")} added to the running turn`);
          const after = this.runs.get(run.id)?.status ?? "interrupted";
          // It ended while the words were on their way: its end had nothing to settle yet.
          if (after !== "running") return this.settleGiven(run.id, after);
          this.setState(topicId, this.followed.get(run.id)?.asking.size ? "needs-you" : "working");
          // Those whose pictures did not fit go in a message of their own.
          if (now.length < all.length) void this.dispatch(topicId);
          return;
        } catch (e) {
          if (followed) followed.given = followed.given.filter((g) => g !== given);
          if (!(e instanceof RunStateError)) throw e;
          // The runtime cannot take a message now: the orders wait for this turn's end, which dispatches again.
          if (this.runs.get(run.id)?.status === "running") {
            this.follow(run.id, topicId);
            this.log(`topic ${topicId}: the running turn cannot take the order (${e.message}); it waits for the turn's end`);
            return;
          }
          continue; // it ended just now: start the next turn
        }
      }
      // As many of them, oldest first, as one message takes; the rest wait for this turn's end.
      const batch = waiting.slice(0, 1);
      for (const o of withPictures(waiting).slice(1)) {
        if (messageOf([...batch, o]).length > MAX_TURN_MESSAGE) break;
        batch.push(o);
      }
      const one = messageOf(batch);
      // An order as long as an order may be has no room for its label: the words go without it.
      const message = one.length > MAX_TURN_MESSAGE ? plainTurnMessage(batch) : one;
      const images = await this.images(batch);
      // The lead's team row: its model for a new conversation and its permission (the Director's, or the member's).
      const model = this.turnModel(topic, lead.member?.model ?? null);
      const { permissionMode, effort } = await this.turnSettings(topic, lead, model);
      // An imported topic's first turn: the old room's conversation goes before the orders, trimmed to what the chat takes.
      const imported = topic.sessionId || !lead.director ? undefined : this.store.transcript(topicId);
      const room = imported && imported.givenAt === null && imported.lines.length ? Math.min(12_000, MAX_TURN_MESSAGE - message.length - 400) : 0;
      const body = {
        message: room >= 1_000 ? `${transcriptPrompt(imported!.source, imported!.lines, room)}\n\n${message}` : message,
        ...(images.length ? { images } : {}),
        // A forked topic's first turn copies the conversation it was forked from (docs/sessions.md#forking-a-topic).
        ...(topic.sessionId ? { sessionId: topic.sessionId } : topic.forkSession ? { sessionId: topic.forkSession, fork: true } : {}),
        ...(model ? { model } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(effort ? { effort } : {}),
        interactive: true,
      };
      this.starting.add(topicId);
      const turn = await startTurn(this.opts.chat, lead.agent, body).finally(() => this.starting.delete(topicId));
      // Another turn on the session is running (one the person started in the chat): add to it next round.
      if (!turn.started && turn.busy) {
        const other = this.running(topic);
        if (other) this.personTurn(topicId, other);
        continue;
      }
      if (!turn.started) {
        const reason = clip(turn.reason || `HTTP ${turn.status}`, MAX_SUMMARY);
        const who = lead.director ? "The Director" : this.leadView(topic).title;
        this.log(`topic ${topicId}: ${who}'s turn did not start: ${reason}`);
        // The orders stay waiting: the next order, or a resend from the page, tries again.
        this.setState(topicId, "failed", `${who}'s turn did not start: ${reason}`);
        this.scheduled.turnEnded(topicId, { as: "failed", reason: `${who}'s turn did not start: ${reason}`, started: false });
        return;
      }
      const { runId } = turn;
      this.store.taken(batch.map((o) => o.id), runId);
      if (room >= 1_000) this.store.transcriptGiven(topicId);
      this.store.patchTopic(topicId, { runId });
      this.store.touch(topicId);
      this.setState(topicId, "working");
      this.follow(runId, topicId);
      return;
    }
    this.log(`topic ${topicId}: the session stayed busy; the orders wait for its turn's end`);
  }

  /**
   * The permission mode and effort a turn of the topic starts with: plan mode instead of the lead's
   * permission when the topic is in plan mode, and the topic's effort, each left out (with a log line)
   * when the runtime the turn runs on cannot take it, so a turn never fails to start because of them.
   * A runtime it does not know gets them as asked; the chat route refuses neither.
   */
  private async turnSettings(topic: Topic, lead: Lead, model: string | undefined): Promise<{ permissionMode: string | undefined; effort: string | undefined }> {
    let permissionMode = PERMISSION_MODE[lead.member?.permission ?? "ask"];
    let effort = topic.effort ?? undefined;
    if (topic.mode !== "plan" && !effort) return { permissionMode, effort };
    let runtime = this.sessionRuntime(topic) ?? (model?.includes("/") ? runtimeOf(model) : undefined);
    if (!runtime) {
      try {
        runtime = await this.opts.agentRuntime?.(lead.agent);
      } catch { /* unknown */ }
    }
    const features = runtime ? this.opts.chatFeatures?.(runtime) : undefined;
    if (topic.mode === "plan") {
      if (features && !features.plan) this.log(`topic ${topic.id}: ${runtime} has no plan mode; the turn runs with the lead's permission`);
      else permissionMode = "plan";
    }
    if (effort && features && !features.effort) {
      this.log(`topic ${topic.id}: ${runtime} takes no effort setting; the turn runs without ${effort}`);
      effort = undefined;
    }
    return { permissionMode, effort };
  }

  /**
   * The model a turn of the topic's lead starts with: the topic's own; else, for a conversation
   * not started yet, the lead's team model; else none, so a session keeps the model it ran on
   * (the chat route reads it from the session's record). A topic model of another runtime than the
   * session's (a record that changed under it) is left out rather than fail the turn.
   */
  private turnModel(topic: Topic, leadModel: string | null): string | undefined {
    if (!topic.sessionId && !topic.forkSession) return topic.model ?? leadModel ?? undefined;
    if (!topic.model) return undefined;
    const runtime = this.sessionRuntime(topic);
    if (runtime && runtimeOf(topic.model) !== runtime) {
      this.log(`topic ${topic.id}: its model ${topic.model} is not of its conversation's runtime (${runtime}); the turn keeps the session's model`);
      return undefined;
    }
    return topic.model;
  }

  /** The waiting orders' screenshots as chat images; one that cannot be read is left out. */
  private async images(orders: Order[]): Promise<ChatImage[]> {
    const out: ChatImage[] = [];
    for (const o of orders) {
      if (!o.imagePath || !o.imageMime) continue;
      try {
        const bytes = new Uint8Array(await Bun.file(o.imagePath).arrayBuffer());
        out.push({ name: `order-${o.id}.${o.imageMime.split("/")[1]}`, mediaType: o.imageMime, data: Buffer.from(bytes).toString("base64") });
      } catch (e) {
        this.log(`order #${o.id}: screenshot not read: ${(e as Error).message}`);
      }
    }
    return out;
  }

  /** Follow a run of a topic's lead: its approvals and the added words it read while it runs, its end. Undefined when it is over. */
  private follow(runId: string, topicId: number): Followed | undefined {
    const known = this.followed.get(runId);
    if (known) return known;
    const entry: Followed = { topicId, asking: new Map(), given: [] };
    this.followed.set(runId, entry);
    const lines: string[] = [];
    const off = this.runs.subscribe(runId, 0, {
      onEvent: (ev) => {
        lines.push(ev.line);
        const kind = /^\s*\{\s*"type"\s*:\s*"(approval_request|approval_resolved|steer)"/.exec(ev.line)?.[1];
        if (!kind) return;
        let parsed: { id?: unknown; text?: unknown; title?: unknown; tool?: unknown; questions?: { question?: unknown }[] };
        try {
          parsed = JSON.parse(ev.line) as typeof parsed;
        } catch {
          return;
        }
        if (kind === "steer") {
          const given = typeof parsed.text === "string" ? entry.given.find((g) => !g.read && flat(g.text) === flat(parsed.text as string)) : undefined;
          if (!given) return;
          given.read = true;
          // Only those recorded as sent: before the runtime's answer they still wait, and `deliver` records them read.
          const sent = this.store.sentTo(runId).filter((o) => given.orders.includes(o.id));
          this.store.taken(sent.map((o) => o.id), runId);
          return;
        }
        if (typeof parsed.id !== "string") return;
        if (kind === "approval_request") {
          const asked = typeof parsed.questions?.[0]?.question === "string" ? parsed.questions[0].question : typeof parsed.title === "string" ? parsed.title : `Approve ${String(parsed.tool ?? "a step")}`;
          entry.asking.set(parsed.id, clip(String(asked), 200));
          this.setState(entry.topicId, "needs-you", [...entry.asking.values()].pop());
        } else {
          entry.asking.delete(parsed.id);
          if (!entry.asking.size && this.runs.get(runId)?.status === "running") this.refresh(entry.topicId);
          else this.anotherWaits(entry.topicId);
        }
      },
      onEnd: (run) => {
        this.followed.delete(runId);
        this.settleGiven(runId, run.status);
        this.ended(entry.topicId, run, lines);
      },
    });
    if (!off) this.followed.delete(runId);
    return this.followed.get(runId);
  }

  /**
   * A turn ended: the orders added to it that it never reported read. A turn that failed or was cut
   * short leaves them waiting, for the next turn, as orders that were never handed over. After the
   * person's Stop they are kept as `unread` until the person sends them again: a Stop that started a new
   * turn by itself would be none. So are those of a turn that ended well without a word about them: it
   * may have read them, and nothing is given twice unasked.
   */
  private settleGiven(runId: string, status: RunInfo["status"]): void {
    const orders = this.store.sentTo(runId);
    if (!orders.length) return;
    const again = status === "error" || status === "timeout" || status === "interrupted";
    this.store.taken(orders.map((o) => o.id), again ? null : runId, again ? null : "unread");
    this.log(`${orders.map((o) => `#${o.id}`).join(", ")}: not read before the turn ended (${status}); ${again ? "the next turn takes them" : "kept for the person to send again"}`);
    if (again) for (const id of new Set(orders.flatMap((o) => o.topicId ?? []))) void this.dispatch(id);
  }

  /**
   * A turn of the topic's lead ended: its session, state and summary; then the orders that waited for
   * it. The Director's status line decides; a lead that writes none (a member), or a reply without one,
   * waits for the person when its last line is a question.
   */
  private ended(topicId: number, run: RunInfo, lines: string[]): void {
    const topic = this.store.topic(topicId);
    if (!topic) return;
    const sid = run.sid ?? run.sessionId;
    if (sid && sid !== topic.sessionId) this.store.patchTopic(topicId, { sessionId: sid });
    // A later turn of the topic took over: its own end decides the state.
    if (topic.runId && topic.runId !== run.id && this.runs.get(topic.runId)?.status === "running") return;
    const text = finalText(lines);
    // The Director's answers to press stand above its status.
    const reply = splitChoices(stripStatus(text)).text.trim();
    let state: TopicState;
    let summary: string;
    if (run.status === "error" || run.status === "timeout" || run.status === "interrupted") {
      state = "failed";
      summary = clip(run.error || reply || run.status, MAX_SUMMARY);
    } else {
      const reported = this.lead(topic).director ? parseStatus(text) : undefined;
      const asks = reported === "needs-you" || (reported === undefined && endsWithQuestion(text));
      state = run.status === "stopped" ? "done" : asks ? "needs-you" : reported === "failed" ? "failed" : "done";
      summary = clip(reply, MAX_SUMMARY);
    }
    if (state === "needs-you") this.lastReportedNeedsYou.add(topicId);
    else this.lastReportedNeedsYou.delete(topicId);
    // A delegation of the topic still running keeps it working; one waiting for the person makes it wait.
    const act = this.delegationActivity(this.store.topic(topicId) ?? topic);
    if (act.waiting) state = "needs-you";
    else if (act.running && state === "done") state = "working";
    this.store.touch(topicId);
    this.setState(topicId, state, summary, state === "needs-you" ? lastWords(text) : undefined);
    if (state === "failed") this.scheduled.turnEnded(topicId, { as: "failed", reason: summary || "its turn failed", started: true });
    else if (state === "done") this.scheduled.turnEnded(topicId, run.status === "stopped" ? { as: "closed" } : { as: "done", answer: summary });
    // A goal is checked when the turn ended done with nothing else to do (docs/orders.md#goals).
    this.goals.turnEnded(this.store.topic(topicId) ?? topic, run, state, text);
    if (this.store.waiting(topicId).length) void this.dispatch(topicId);
  }

  /** Record a topic's state; a change is published, and a new `needs-you` is notified once (what else waits: `anotherWaits`). */
  private setState(topicId: number, state: TopicState, summary?: string, asked?: string): void {
    const before = this.store.topic(topicId);
    if (!before) return;
    const changed = before.state !== state;
    const topic = this.store.patchTopic(topicId, { state, ...(summary !== undefined ? { summary } : {}) })!;
    if (!changed) return;
    if (state === "needs-you") this.told.set(topicId, new Set(this.requests(topic).map((r) => r.id)));
    else this.told.delete(topicId);
    const last = this.store.ofTopic(topicId).pop();
    this.publish("order.state", { topic: { id: topic.id, title: topic.title }, state, ...(last ? { order: last.id } : {}), ...(topic.summary && state !== "working" ? { summary: clip(topic.summary, MAX_SUMMARY) } : {}) });
    if (state === "needs-you") void this.notifyWaiting(topic, asked ?? summary ?? topic.summary);
    else if (state !== "failed") this.opts.settled?.(`orders:${topicId}`);
  }

  private async notifyWaiting(topic: Topic, asked: string): Promise<void> {
    const setting = this.settings().notify;
    if (setting === "off" || !this.opts.notify) return;
    const url = `${this.opts.panelBase ?? ""}${this.store.topicUrl(topic.id)}`;
    try {
      const who = this.lead(topic).director ? "The Director" : this.leadView(topic).title;
      await this.opts.notify({ title: `Waiting for you: ${topic.title}`, ...askedWords(asked, `${who} asks you something.`), url, key: `orders:${topic.id}`, topic: topic.id, ...(setting !== "default" ? { channel: setting } : {}) });
    } catch (e) {
      this.log(`topic ${topic.id}: notification not sent: ${(e as Error).message}`);
    }
  }

  /** A scheduled order could not be given, or its turn in `topic` failed: what and why, where a `needs-you` goes. */
  private async notifySchedule(s: OrderSchedule, reason: string, topic?: number): Promise<void> {
    const setting = this.settings().notify;
    if (setting === "off" || !this.opts.notify) return;
    const then = s.nextAt === null ? `It ${topic === undefined ? "is switched off now" : "has no next time"}; run it from Orders, Scheduled.` : "It tries again at its next time; you are not told again until it worked.";
    try {
      await this.opts.notify({ title: `Scheduled order ${topic === undefined ? "not given" : "failed"}: ${s.title}`, text: `${clip(reason.replace(/\s+/g, " ").trim(), 300)}\n${then}`, url: `${this.opts.panelBase ?? ""}${topic === undefined ? "/#orders" : this.store.topicUrl(topic)}`, key: `order-schedule:${s.id}`, ...(topic === undefined ? {} : { topic }), ...(setting !== "default" ? { channel: setting } : {}) });
    } catch (e) {
      this.log(`schedule ${s.id}: notification not sent: ${(e as Error).message}`);
    }
  }

  /** A scheduled order is done, and its schedule says to tell: the start of the answer, where a `needs-you` goes. */
  private async notifyScheduleDone(s: OrderSchedule, answer: string, topic: number): Promise<void> {
    const setting = this.settings().notify;
    if (setting === "off" || !this.opts.notify) return;
    try {
      await this.opts.notify({ level: "info", title: `Scheduled order done: ${s.title}`, text: clip(answer.replace(/\s+/g, " ").trim(), 300) || "Its turn ended without words.", url: `${this.opts.panelBase ?? ""}${this.store.topicUrl(topic)}`, key: `order-schedule:${s.id}`, topic, ...(setting !== "default" ? { channel: setting } : {}) });
    } catch (e) {
      this.log(`schedule ${s.id}: notification not sent: ${(e as Error).message}`);
    }
  }

  private publish(name: string, data: Record<string, unknown>): void {
    try {
      this.opts.publish?.(name, data);
    } catch (e) {
      this.log(`space/${name} not published: ${(e as Error).message}`);
    }
  }

  // ---------------------------------------------------------------- views

  /** The number of orders stored and not sorted yet. */
  sortingCount(): number {
    return this.store.unsorted().length;
  }

  /** What a topic's runs wait on now: its lead's approvals and questions, then its delegates'. */
  asking(topic: Topic, activity = this.delegationActivity(topic)): string[] {
    const own: string[] = [];
    for (const [, f] of this.followed) if (f.topicId === topic.id) own.push(...f.asking.values());
    return [...own, ...activity.asking];
  }

  /**
   * The approvals and questions a topic waits on now, each with the run that asks: its lead's running
   * turn, then its delegates' runs on this Space. What the inbox answers (docs/notify.md#replying-from-the-inbox).
   */
  waitingOn(topicId: number): PendingRequest[] {
    const topic = this.store.topic(topicId);
    if (!topic) return [];
    const runs: { run: string; who?: string }[] = [];
    const lead = this.running(topic);
    if (lead) runs.push({ run: lead.id });
    if (topic.sessionId) runs.push(...(this.opts.delegations?.waitingRuns?.(topic.sessionId) ?? []));
    return runs.flatMap(({ run, who }) => this.runs.openRequests(run).flatMap((line) => pendingOf(run, line, who) ?? []));
  }

  /** Answer one of `waitingOn(topicId)`; false when it no longer waits (or was never the topic's). */
  answer(topicId: number, run: string, request: string, decision: ApprovalDecision, answers?: QuestionAnswers): boolean {
    if (!this.waitingOn(topicId).some((p) => p.run === run && p.id === request)) return false;
    return this.runs.respond(run, request, decision, answers);
  }

  /** Whether full permission is in force on a topic: its lead's (not in plan mode), or a delegation of it that runs with it. */
  full(topic: Topic, activity = this.delegationActivity(topic)): boolean {
    return (topic.mode !== "plan" && this.lead(topic).member?.permission === "full") || activity.full;
  }
}

/** A followed run of a topic: what it waits on, and the words given to it while it ran. */
type Followed = { topicId: number; asking: Map<string, string>; given: Given[] };

/** As many of the orders, oldest first, as one message takes the pictures of. */
function withPictures(orders: Order[]): Order[] {
  let count = 0;
  let bytes = 0;
  const over = orders.findIndex((o) => o.imagePath !== null && (++count > MAX_CHAT_IMAGES || (bytes += o.imageBytes ?? 0) > MAX_CHAT_IMAGES_BYTES));
  return over < 0 ? orders : orders.slice(0, over);
}

const orderLabelOf = (id: number) => `Order #${id}`;

function checkMode(raw: unknown): TopicMode | null {
  if (raw === null) return null;
  if (raw !== "plan") throw new OrdersError(400, "mode must be plan or null");
  return "plan";
}

function checkEffort(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== "string" || !(CHAT_EFFORTS as readonly string[]).includes(raw)) throw new OrdersError(400, `effort must be one of ${CHAT_EFFORTS.join(", ")}, or null`);
  return raw;
}
