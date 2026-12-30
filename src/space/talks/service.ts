import { realpath } from "node:fs/promises";
import { ASSISTANT_AGENT, DEVELOPER_AGENT } from "../agents/builtin.ts";
import { type RunInfo, type RunRegistry, isOwnRequest } from "../agents/runs.ts";
import { NO_RUNTIME, type TurnStart, agentParts, startTurn } from "../agents/turn.ts";
import type { ConversationService } from "../conversations/service.ts";
import type { DevelopService } from "../develop/service.ts";
import type { Project } from "../develop/store.ts";
import { finalText } from "../feedback/prompt.ts";
import type { Handler } from "../http.ts";
import { nextUntold, requestIds } from "../notify/turn.ts";
import type { PermissionService } from "../permissions/service.ts";
import { LEVEL_MODE, type Level, type SwitchValue, narrower } from "../permissions/types.ts";
import { SPACE_APP } from "../space-app.ts";
import type { TalkRow, TalkStore } from "./store.ts";
import type { TalkGrantsView, TalkView } from "./types.ts";

/**
 * Conversations apps start (docs/talks.md). An app names a thing of its own and gives the first message; what
 * comes of it is an ordinary conversation of the person's, which the app may follow and write to.
 *
 * Nothing runs before the person agreed: ai-space asks them in the conversation itself (`RunRegistry.ask`), once
 * for conversations and once for each project's folder. The turn then starts like any other, at the level the
 * person set for that place or a narrower one the app asked for; the level is read at that moment, not when the
 * app asked.
 */

export class TalkError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type TalkInput = { ref: string; title: string; text: string; project?: string; agent?: string; model?: string; permission?: Level };

/** An app of this Space, as far as this needs to know it: its names, and the agents it brings (its own assistant too). */
export type TalkApp = { title: string; zh?: string; agents: string[] };

export type TalkOptions = {
  store: TalkStore;
  runs: RunRegistry;
  conversations: ConversationService;
  develop: Pick<DevelopService, "createSession" | "session" | "removeSession" | "noted">;
  projects: { projectAt(path: string): Project | undefined; project(id: number): Project | undefined };
  permissions: Pick<PermissionService, "resolve" | "appLevel">;
  /** The agents' chat route, called in process. */
  chat: Handler;
  app: (name: string) => TalkApp | undefined;
  /** Apps that may reach every app's agents (SPACE_AGENT_CALLERS). */
  agentCallers?: readonly string[];
  /** The panel's address. */
  base: string;
  notify?: (n: { level: "warn"; title: string; text: string; url: string; key: string }) => Promise<void>;
  /** How long a turn's question waits before the inbox tells of it. */
  unansweredMs?: number;
  now?: () => number;
};

const HOUR = 3_600_000;
/** How much one app may do in an hour, and how many questions of its may wait for the person at once. */
export const LIMITS = { starts: 20, messages: 30, asking: 5 } as const;
const LISTED = 200;
const SUMMARY = 240;

const LEVEL_WORDS: Record<Level, [en: string, zh: string]> = {
  plan: ["reads and plans, changes nothing", "只看和计划，什么都不改"],
  ask: ["asks you before it changes anything", "改动之前都先问你"],
  edit: ["changes files, asks before commands", "可以改文件，跑命令先问你"],
  full: ["runs commands as you, without asking", "用你的身份跑命令，不再问你"],
};

export class TalkService {
  /** The question each waiting conversation asks, by conversation: its run. */
  private readonly questions = new Map<string, string>();
  /** Agreed to, their first turn not running yet. */
  private readonly beginning = new Set<string>();
  /** Each app's last call, for the next to wait on. */
  private readonly lines = new Map<string, Promise<unknown>>();
  /** When each app wrote, in the last hour. */
  private readonly written = new Map<string, number[]>();
  /** The requests of a turn that waits which the inbox was told of. */
  private readonly said = new Map<string, Set<string>>();
  private readonly offs: (() => void)[];

  constructor(private readonly opts: TalkOptions) {
    this.offs = [
      opts.runs.watch((news) => {
        if (news.type !== "run") return;
        if (news.run.status !== "running") this.said.delete(news.run.id);
        if (news.run.runtime !== NO_RUNTIME) this.follow(news.run);
      }),
      opts.runs.onChange((change, run) => {
        if (change !== "session" && run.runtime !== NO_RUNTIME) this.waits(run);
      }),
    ];
  }

  /** After a restart: what still waited for the person is asked again. */
  resume(): void {
    for (const t of this.opts.store.asking()) this.ask(t);
  }

  close(): void {
    for (const off of this.offs) off();
  }

  // ------------------------------------------------------------------ what an app may call

  start(app: string, input: TalkInput): Promise<TalkView> {
    return this.inTurn(app, () => this.startNow(app, input));
  }

  write(app: string, id: string, text: string): Promise<TalkView> {
    return this.inTurn(app, () => this.writeNow(app, id, text));
  }

  private async startNow(app: string, input: TalkInput): Promise<TalkView> {
    const { store, conversations, develop } = this.opts;
    const known = this.opts.app(app);
    if (!known) throw new TalkError(404, `no app ${app} on this Space`);
    const project = input.project === undefined ? null : (this.opts.projects.projectAt(await realpath(input.project).catch(() => "")) ?? null);
    if (input.project !== undefined && !project) throw new TalkError(400, `${input.project} is not a Develop project of this Space: the person adds a folder there first`);
    const agent = this.agentFor(app, known, input.agent, project !== null);
    const may = this.may(app, project?.id ?? null);
    if (may === "off") throw new TalkError(403, `the person does not let ${app} ${project ? "work in this folder" : "start conversations"}. They can change this in Settings, Permissions`);
    const waiting = store.asking(app);
    // The button pressed twice.
    const same = waiting.find((t) => t.ref === input.ref && t.text === input.text && t.projectId === (project?.id ?? null));
    if (same) return this.view(same);
    if (may === "ask" && waiting.length >= LIMITS.asking) throw new TalkError(429, `${waiting.length} conversations of this app wait for the person's yes already`);
    if (store.startedSince(app, this.now() - HOUR) >= LIMITS.starts) throw new TalkError(429, `an app may start ${LIMITS.starts} conversations in an hour`);

    const session = project ? (await develop.createSession({ projectId: project.id, mode: "checkout", title: input.title, model: input.model ?? null, permission: this.level({ app, agent, projectId: project.id, level: input.permission ?? null }) })).id : null;
    const id = session === null ? conversations.create(agent, input.title) : conversations.ofSession(session);
    const talk: TalkRow = { removed: 0, id, app, ref: input.ref, title: input.title, text: input.text, agent, projectId: project?.id ?? null, session, model: input.model ?? null, level: input.permission ?? null, status: "asking", error: null, summary: "", createdAt: this.now() };
    store.add(talk);
    if (may === "ask") {
      this.ask(talk);
      this.tell(talk);
    } else {
      const turn = await this.begin(talk);
      if (!turn.started) {
        // Nothing was said yet, so nothing is left behind.
        store.remove(id);
        if (session === null) conversations.drop(id);
        else develop.removeSession(session);
        throw new TalkError(turn.status, turn.reason || "the conversation could not start");
      }
    }
    return this.view(store.get(id) ?? talk);
  }

  list(app: string, ref: string | null): TalkView[] {
    const talks = this.opts.store.of(app, ref, LISTED);
    if (!talks.length) return [];
    const all = new Map(this.opts.conversations.local().map((c) => [c.id, c]));
    return talks.map((t) => this.view(t, all.get(t.id) ?? null));
  }

  private async writeNow(app: string, id: string, text: string): Promise<TalkView> {
    const talk = this.own(app, id);
    if (this.may(app, talk.projectId) === "off" || this.may(app, null) === "off") throw new TalkError(403, `the person does not let ${app} go on with this. They can change this in Settings, Permissions`);
    if (talk.status === "asking") throw new TalkError(409, "the person has not said yet whether this conversation may start");
    // Up to 0.6.x a removal wrote an error on a started one, in place of `removed`.
    if (talk.status !== "started" || talk.error) throw new TalkError(409, talk.error ?? "this conversation did not start");
    const now = this.opts.conversations.local().find((c) => c.id === id);
    if (!now) throw new TalkError(404, "the conversation is gone");
    if (now.archived) throw new TalkError(409, "the person put this conversation away");
    // Not into a running turn: the person may have let that one do more.
    if (now.state === "working" || now.state === "needs-you") throw new TalkError(409, "a turn is running; write again when it has ended");
    const recent = (this.written.get(app) ?? []).filter((at) => at > this.now() - HOUR);
    if (recent.length >= LIMITS.messages) throw new TalkError(429, `an app may write ${LIMITS.messages} messages in an hour`);
    this.written.set(app, [...recent, this.now()]);
    const turn = await this.turn(talk, text);
    if (!turn.started) throw new TalkError(turn.status, turn.reason || "the message could not be sent");
    return this.view(talk);
  }

  /**
   * Whether a run or a session is a conversation an app started here. The agents' routes ask before an app's token or
   * page writes to it, answers for the person or stops it: that goes through this service alone.
   */
  holds(agent: string, at: { run?: string; sid?: string; conversation?: string }): boolean {
    const run = at.run ? this.opts.runs.get(at.run) : null;
    const ids = [at.conversation?.slice(at.conversation.lastIndexOf("/") + 1), run && this.opts.conversations.ofRun(run), at.sid && this.opts.conversations.bySid(agent, at.sid)];
    return ids.some((id) => !!id && !!this.opts.store.get(id));
  }

  // ------------------------------------------------------------------ the person's word

  /** What the person lets every app do that ever asked. */
  grants(): TalkGrantsView {
    const apps = new Map<string, TalkGrantsView["apps"][number]>();
    for (const { app, project } of this.opts.store.places()) {
      const folder = project === null ? null : this.opts.projects.project(project);
      if (!this.opts.app(app) || folder === undefined) continue;
      const row = apps.get(app) ?? { app, grants: [{ project: null, value: this.may(app, null) }] };
      if (folder) row.grants.push({ project: { id: folder.id, name: folder.name }, value: this.opts.store.grant(app, folder.id) ?? "ask" });
      apps.set(app, row);
    }
    return { ok: true, apps: [...apps.values()] };
  }

  /** Set it; the questions that wait on it are settled the same way. */
  setGrant(app: string, project: number | null, value: SwitchValue): void {
    if (!this.opts.app(app)) throw new TalkError(404, `no app ${app} on this Space`);
    if (project !== null && !this.opts.projects.project(project)) throw new TalkError(404, `no Develop project #${project}`);
    this.opts.store.setGrant(app, project, value, this.now());
    this.settle(app);
  }

  /** The app was removed: one of the same name later is another app, and asks again. */
  forget(app: string): void {
    const waiting = this.opts.store.asking(app);
    this.opts.store.forget(app);
    for (const t of waiting) this.answer(t.id, "deny");
  }

  // ------------------------------------------------------------------ internals

  /** One of an app's calls after the other: the limits, and the button pressed twice, are judged on what the one before left. */
  private inTurn<T>(app: string, call: () => Promise<T>): Promise<T> {
    const done = (this.lines.get(app) ?? Promise.resolve()).then(call);
    this.lines.set(app, done.catch(() => {}));
    return done;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private own(app: string, id: string): TalkRow {
    const talk = this.opts.store.get(id);
    // The same answer for another app's, one of the same name that was removed too: nothing tells that there is one.
    if (!talk || talk.app !== app || talk.removed) throw new TalkError(404, "no such conversation of this app");
    return talk;
  }

  /** Off for the app is off everywhere; a project's folder needs a word of its own. */
  private may(app: string, project: number | null): SwitchValue {
    const anywhere = this.opts.store.grant(app, null) ?? "ask";
    return project === null || anywhere === "off" ? anywhere : (this.opts.store.grant(app, project) ?? "ask");
  }

  /** Who answers: the Space's assistant, or an agent the app may reach already. In a project's folder, the Developer. */
  private agentFor(app: string, known: TalkApp, asked: string | undefined, inProject: boolean): string {
    if (inProject) {
      if (asked && asked !== DEVELOPER_AGENT) throw new TalkError(400, "with a project the Developer answers: leave agent out");
      return DEVELOPER_AGENT;
    }
    if (!asked || asked === ASSISTANT_AGENT) return ASSISTANT_AGENT;
    const agent = asked.includes("/") ? asked : `${app}/${asked}`;
    const owner = agentParts(agent).app;
    const brings = owner === app ? known : owner !== SPACE_APP && this.opts.agentCallers?.includes(app) ? this.opts.app(owner) : undefined;
    if (!brings?.agents.includes(agent)) throw new TalkError(400, `agent must be ${ASSISTANT_AGENT} or one of ${app}'s own agents`);
    return agent;
  }

  /** The level a turn the app asks for runs at now: never above what the person set for the place, or for the app. */
  private level(t: Pick<TalkRow, "app" | "agent" | "projectId" | "level">): Level {
    const place = this.opts.permissions.resolve({ agent: t.agent, ...(t.projectId !== null ? { project: t.projectId } : {}) }).level;
    return [t.level, this.opts.permissions.appLevel(t.app)].reduce<Level>((l, x) => (x ? narrower(l, x) : l), place);
  }

  /** Put the question into the conversation. */
  private ask(t: TalkRow): void {
    const app = t.removed ? undefined : this.opts.app(t.app);
    const folder = t.projectId === null ? null : this.opts.projects.project(t.projectId);
    if (!app || folder === undefined) return this.refused(t, app ? "the project is gone" : "the app is gone");
    const [level, zhLevel] = LEVEL_WORDS[this.level(t)];
    const zhApp = app.zh ?? app.title;
    const spec = {
      agent: t.agent,
      message: t.text,
      ask: {
        title: folder ? `Let ${app.title} work in ${folder.name}?` : `Let ${app.title} start this conversation?`,
        detail: [folder?.path, `It ${level}.`].filter(Boolean).join(" · "),
        zh: { title: folder ? `让「${zhApp}」在 ${folder.name} 里干活？` : `让「${zhApp}」开始这段对话？`, detail: [folder?.path, `它${zhLevel}。`].filter(Boolean).join(" · ") },
        always: () => this.opts.store.setGrant(t.app, t.projectId, "allow", this.now()),
      },
      onEnd: (run: RunInfo) => {
        this.questions.delete(t.id);
        // Asked again after the restart.
        if (run.status === "interrupted") return;
        if (run.status === "done") void this.agreed(t);
        else this.refused(t, "the person said no");
      },
    };
    this.questions.set(t.id, this.shown(t, () => this.opts.runs.ask(spec)).id);
  }

  /** A run that is no turn, as the conversation's newest. */
  private shown(t: TalkRow, open: () => RunInfo): RunInfo {
    const { conversations, develop } = this.opts;
    if (t.session === null) conversations.expect(t.id);
    try {
      const run = open();
      if (t.session !== null) develop.noted(t.session, run);
      return run;
    } finally {
      conversations.expect(null);
    }
  }

  /** A turn an app started asks for something, and maybe nobody is there: said when it still waits a little later; once for a wait, and for what is left when they answered what they were told of (`nextUntold`). */
  private waits(run: RunInfo): void {
    const open = () => requestIds(this.opts.runs.openRequests(run.id));
    if (!open().length) return void this.said.delete(run.id);
    const id = this.opts.conversations.ofRun(run);
    const talk = id ? this.opts.store.get(id) : undefined;
    if (!talk) return;
    setTimeout(() => {
      const said = this.said.get(run.id), ids = open();
      if (!ids.length || (said && nextUntold(said, ids, (r) => r) === undefined)) return;
      this.said.set(run.id, new Set([...(said ?? []), ids[0]!]));
      this.tell(talk);
    }, this.opts.unansweredMs ?? 60_000).unref();
  }

  private tell(t: TalkRow): void {
    // A Develop session that waits tells of itself (develop/status.ts).
    if (t.session !== null) return;
    const app = this.opts.app(t.app)?.title ?? t.app;
    this.opts.notify?.({ level: "warn", title: `Waiting for you: ${t.title}`, text: t.status === "asking" ? `${app} wants to start a conversation.` : `The conversation ${app} started asks you something.`, url: this.url(t.id), key: `talk:${t.id}` }).catch((e: Error) => console.error(`[talks] ${t.id}: notification not sent: ${e.message}`));
  }

  private async agreed(t: TalkRow): Promise<void> {
    const turn = await this.begin(t);
    if (!turn.started) {
      const why = turn.reason || "the turn could not start";
      this.opts.store.setStatus(t.id, "failed", why);
      this.shown(t, () => this.opts.runs.refuse({ agent: t.agent, message: t.text, error: why }));
    }
    // "Always" answers what else the app asked for the same place.
    this.settle(t.app);
  }

  private refused(t: TalkRow, why: string): void {
    this.opts.store.setStatus(t.id, "refused", why);
    this.opts.conversations.patchLocal(t.id, { archived: true }).catch((e: Error) => console.error(`[talks] ${t.id}: not put away: ${e.message}`));
  }

  /** The first turn, at the level that holds now. */
  private async begin(t: TalkRow): Promise<TurnStart> {
    this.opts.store.setStatus(t.id, "started");
    this.beginning.add(t.id);
    try {
      return await this.turn(t, t.text);
    } finally {
      this.beginning.delete(t.id);
    }
  }

  private async turn(t: TalkRow, message: string): Promise<TurnStart> {
    let level = this.level(t);
    let model = t.model;
    if (t.session !== null) {
      // The person may have set the session lower, or on another model.
      const s = this.opts.develop.session(t.session);
      level = narrower(level, s.permission);
      model = s.model;
    }
    try {
      // "Ask first" is said too, as the shell does (web/shell/talk-state.ts).
      return await startTurn(this.opts.chat, t.agent, { message, conversationId: t.id, permissionMode: LEVEL_MODE[level] ?? "default", interactive: true, ...(model ? { model } : {}) });
    } catch (e) {
      const reason = (e as Error).message;
      return { started: false, status: 500, busy: false, reason, text: reason };
    }
  }

  /** The app's waiting questions that the person's word now answers. */
  private settle(app: string): void {
    for (const t of this.opts.store.asking(app)) {
      const may = this.may(app, t.projectId);
      if (may !== "ask") this.answer(t.id, may === "allow" ? "allow" : "deny");
    }
  }

  private answer(id: string, decision: "allow" | "deny"): void {
    const run = this.questions.get(id);
    const request = run && this.opts.runs.askingOf(run).find(isOwnRequest);
    if (run && request) this.opts.runs.respond(run, request, decision);
  }

  /** A turn of a conversation here began or ended, whoever started it. */
  private follow(run: RunInfo): void {
    const id = this.opts.conversations.ofRun(run);
    const talk = id ? this.opts.store.get(id) : undefined;
    // One they refused and went on with themselves is no business of the app's, nor is any once the app was removed.
    if (!talk || talk.removed || talk.status === "refused") return;
    // The person tried again where the first turn could not start.
    if (run.status === "running") return void (talk.status === "failed" && this.opts.store.setStatus(talk.id, "started"));
    const lines: string[] = [];
    this.opts.runs.subscribe(run.id, 0, { onEvent: (e) => lines.push(e.line), onEnd: () => {} })?.();
    const said = finalText(lines).replace(/\s+/g, " ").trim();
    if (said) this.opts.store.setSummary(talk.id, said.length > SUMMARY ? `…${said.slice(1 - SUMMARY)}` : said);
  }

  private url(id: string): string {
    return `${this.opts.base}/#/talk/${encodeURIComponent(id)}`;
  }

  private view(t: TalkRow, now = this.opts.conversations.local().find((c) => c.id === t.id) ?? null): TalkView {
    const error = t.status === "refused" || t.status === "failed" ? (t.error ?? "it did not start") : now ? null : "the conversation is gone";
    return {
      id: t.id,
      ref: t.ref,
      title: now?.title || t.title,
      state: error !== null || !now ? "failed" : t.status === "asking" ? "needs-you" : this.beginning.has(t.id) ? "working" : now.state,
      summary: t.summary,
      url: this.url(t.id),
      createdAt: new Date(t.createdAt).toISOString(),
      updatedAt: new Date(Math.max(t.createdAt, now?.lastActiveAt ?? 0)).toISOString(),
      ...(error !== null ? { error } : {}),
    };
  }
}
