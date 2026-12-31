import type { ConversationView } from "../conversations/types.ts";
import { titleOf } from "../conversations/store.ts";
import { array, decodeValue, fields, isFields, lenient, object, string } from "../decode.ts";
import type { PendingRequest } from "../notify/reply.ts";
import { agentQuestions, approvalBody, approvalTitle, askedText, bodyOf } from "../runtimes/live.ts";
import { SESSION_ID_RE } from "../runtimes/transcripts.ts";
import type { ApprovalDecision } from "../runtimes/types.ts";
import { LATELY_MS } from "./list.ts";

/**
 * Claude Code sessions a person started outside ai-space (docs/work.md#work-started-outside-ai-space), as the hooks of
 * the plugin `plugins/space-link` tell of them. Kept in memory only: a session is there again with its next event.
 *
 * A permission request's hook waits here for the answer, while the prompt on the computer stays open: whichever is
 * answered first counts. Claude Code does not tell a waiting hook of an answer at the computer, so that is
 * read from the events after it.
 */

/** Who works, in the list. */
const AGENT = "outside/claude-code";
const MOST = 200;
/** They need more than a yes, so they are answered at the computer. */
const AT_COMPUTER = new Set(["AskUserQuestion", "ExitPlanMode"]);
/** Background work of these kinds brings the session back by itself; a shell may be a server that runs for ever. */
const COMES_BACK = new Set(["subagent", "workflow", "teammate"]);

/** What a hook hears: nothing, or the person's decision. */
export type Heard = ApprovalDecision | null;

type Ask = {
  request: Omit<PendingRequest, "run">;
  /** The call it is for, to know its end by. */
  call: string;
  /** The subagent that asks. */
  agent: string | undefined;
  at: number;
  /** Claude Code said that nobody answered it at the computer for a while. */
  unanswered: boolean;
  settle: (heard: Heard) => void;
};

type Session = {
  sid: string;
  pid: number | null;
  cwd: string;
  title: string;
  /** `new`: nothing was asked of it yet. */
  state: "new" | "working" | "done" | "failed" | "stopped";
  /** Its turn; null before the first. */
  turn: string | null;
  createdAt: number;
  since: number;
  lastActiveAt: number;
  asks: Map<string, Ask>;
  /** The answers given here, by request. */
  answered: Map<string, ApprovalDecision>;
};

const event = object({
  hook_event_name: string,
  session_id: string,
  cwd: lenient(string),
  prompt_id: lenient(string),
  prompt: lenient(string),
  session_title: lenient(string),
  tool_name: lenient(string),
  notification_type: lenient(string),
  agent_id: lenient(string),
  agent_type: lenient(string),
  background_tasks: lenient(array(object({ type: string }))),
});

export type OutsideOptions = { now?: () => number; /** Whether a process still runs. */ alive?: (pid: number) => boolean };

export class OutsideSessions {
  private readonly sessions = new Map<string, Session>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly opts: OutsideOptions = {}) {}

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * One hook's report, as Claude Code gave it to the hook. A permission request answers when the person did, or with
   * null when it is over without them: answered at the computer, or `gone` (the hook ended).
   */
  report(raw: unknown, from: { pid?: number | null; /** The hook's own name for this request: sent again, it is the same one. */ ask?: string; /** It waited for a Server before this one. */ again?: boolean; gone?: AbortSignal } = {}): Heard | Promise<Heard> {
    const e = decodeValue(raw, event, "the hook's report");
    if (!SESSION_ID_RE.test(e.session_id)) throw new Error("session_id must be a session id");
    const s = this.session(e.session_id);
    if (from.pid) s.pid = from.pid;
    if (e.cwd) s.cwd = e.cwd;
    if (e.session_title?.trim()) s.title = e.session_title.trim();
    s.lastActiveAt = this.now();
    try {
      switch (e.hook_event_name) {
        case "UserPromptSubmit":
          this.settle(s, (a) => a.agent === undefined);
          this.begin(s, e.prompt_id);
          if (!s.title && e.prompt) s.title = titleOf(e.prompt);
          return null;
        case "PermissionRequest": {
          const input = fields(raw, "the hook's report").tool_input;
          if (s.state !== "working") this.begin(s, e.prompt_id);
          return this.ask(s, e.tool_name ?? "tool", input, { id: from.ask ?? crypto.randomUUID(), again: from.again === true, agent: e.agent_id, who: e.agent_id ? e.agent_type : undefined }, from.gone);
        }
        case "Notification":
          if (e.notification_type === "permission_prompt") for (const a of s.asks.values()) a.unanswered = true;
          return null;
        case "PostToolUse":
        case "PostToolUseFailure": {
          const call = callOf(e.tool_name ?? "tool", fields(raw, "the hook's report").tool_input);
          this.settle(s, (a) => a.call === call && a.agent === e.agent_id);
          return null;
        }
        case "Stop":
          this.settle(s, (a) => a.agent === undefined);
          if (!e.background_tasks?.some((t) => COMES_BACK.has(t.type))) this.end(s, "done");
          return null;
        case "StopFailure":
          this.settle(s, () => true);
          this.end(s, "failed");
          return null;
        case "Interrupt":
          this.settle(s, () => true);
          this.end(s, "stopped");
          return null;
        case "SessionEnd":
          this.over(s);
          return null;
        default:
          return null;
      }
    } finally {
      this.changed();
    }
  }

  // ------------------------------------------------------------------ for the list and the answers (asks.ts)

  /** The sessions as conversations, for the work list. */
  views(): ConversationView[] {
    this.tidy();
    return [...this.sessions.values()].flatMap((s) => {
      if (s.state === "new") return [];
      const first = waiting(s)[0];
      const state = first ? "needs-you" : s.state === "stopped" ? "idle" : s.state;
      return [{
        id: s.sid, machine: null, source: "outside" as const, agent: AGENT, sid: s.sid, ref: null, app: null, title: s.title || projectOf(s.cwd) || "Claude Code", state, runId: s.turn,
        unread: s.state === "done" || s.state === "failed", pinned: false, archived: false, ...(projectOf(s.cwd) ? { project: projectOf(s.cwd) } : {}),
        ...(first ? { since: first.at } : s.state === "working" ? { since: s.since } : {}), ...(s.state === "stopped" ? { stopped: true as const } : {}), parentId: null, createdAt: s.createdAt, lastActiveAt: s.lastActiveAt,
      }];
    });
  }

  /** What a turn waits for the person with, oldest first. */
  requests(run: string): PendingRequest[] {
    const s = this.byTurn(run);
    return s ? waiting(s).map((a) => ({ run, ...a.request })) : [];
  }

  /** Whether a request has an answer from here already, and whether it was this one. */
  answeredBefore(run: string, request: string, decision: ApprovalDecision): boolean | undefined {
    const before = this.byTurn(run)?.answered.get(request);
    return before === undefined ? undefined : before === decision;
  }

  /** Hands the answer to the hook that waits; false when it waits no more. */
  respond(run: string, request: string, decision: ApprovalDecision): boolean {
    const s = this.byTurn(run), a = s?.asks.get(request);
    if (!s || !a || a.request.atComputer) return false;
    s.answered.set(request, decision);
    s.asks.delete(request);
    a.settle(decision);
    this.changed();
    return true;
  }

  // ------------------------------------------------------------------ internals

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }
  private changed(): void {
    for (const l of this.listeners) l();
  }

  private byTurn(run: string): Session | undefined {
    return [...this.sessions.values()].find((s) => s.turn === run);
  }

  private session(sid: string): Session {
    const known = this.sessions.get(sid);
    if (known) return known;
    this.tidy();
    const now = this.now();
    const s: Session = { sid, pid: null, cwd: "", title: "", state: "new", turn: null, createdAt: now, since: now, lastActiveAt: now, asks: new Map(), answered: new Map() };
    this.sessions.set(sid, s);
    return s;
  }

  private begin(s: Session, turn: string | undefined): void {
    // A turn that goes on by itself keeps its prompt's id, and is news again when it ends.
    s.turn = turn && turn !== s.turn ? turn : crypto.randomUUID();
    s.state = "working";
    s.since = this.now();
    s.answered.clear();
  }

  private end(s: Session, state: "done" | "failed" | "stopped"): void {
    if (s.state === "working") s.state = state;
  }

  /** The session is closed: what it was at is stopped. */
  private over(s: Session): void {
    this.settle(s, () => true);
    this.end(s, "stopped");
    s.pid = null;
    if (s.state === "new") this.sessions.delete(s.sid);
  }

  private ask(s: Session, tool: string, input: unknown, by: { id: string; again: boolean; agent: string | undefined; who: string | undefined }, gone: AbortSignal | undefined): Promise<Heard> {
    const { promise, resolve } = Promise.withResolvers<Heard>();
    const said = isFields(input) && typeof input.description === "string" ? input.description : "";
    const questions = tool === "AskUserQuestion" && isFields(input) ? agentQuestions(input.questions) : [];
    const before = s.asks.get(by.id);
    const ask: Ask = {
      request: {
        id: by.id, tool, title: questions.length ? askedText(questions.map((q) => q.question).join("\n")) : approvalTitle(input), ...(questions.length ? { questions } : bodyOf(approvalBody(input))), detail: askedText(said),
        ...(by.who ? { who: by.who } : {}), ...(AT_COMPUTER.has(tool) ? { atComputer: true as const } : {}),
      },
      call: callOf(tool, input), agent: by.agent, at: before?.at ?? this.now(), unanswered: before?.unanswered ?? by.again, settle: resolve,
    };
    before?.settle(null);
    s.asks.set(by.id, ask);
    const left = () => {
      if (s.asks.get(by.id) !== ask) return;
      s.asks.delete(by.id);
      resolve(null);
      this.changed();
    };
    if (gone?.aborted) left();
    else gone?.addEventListener("abort", left, { once: true });
    return promise;
  }

  /** Requests that are over without an answer from here. */
  private settle(s: Session, which: (a: Ask) => boolean): void {
    for (const [id, a] of s.asks) {
      if (!which(a)) continue;
      s.asks.delete(id);
      a.settle(null);
    }
  }

  /** A session whose program is gone said no goodbye; one that ended long ago is not work any more. */
  private tidy(): void {
    const alive = this.opts.alive ?? runs;
    for (const s of this.sessions.values()) {
      if (s.pid !== null && !alive(s.pid)) this.over(s);
      if (s.pid === null && this.now() - s.lastActiveAt > LATELY_MS) this.sessions.delete(s.sid);
    }
    const spare = [...this.sessions.values()].filter((s) => !s.asks.size).sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    for (const s of spare.slice(0, Math.max(0, this.sessions.size - MOST))) this.sessions.delete(s.sid);
  }
}

/** What waits for somebody who is not at the computer. */
const waiting = (s: Session): Ask[] => [...s.asks.values()].filter((a) => a.unanswered);

/** The answers of a question are in its input once it is over, so those tools go by their name. */
const callOf = (tool: string, input: unknown): string => JSON.stringify([tool, AT_COMPUTER.has(tool) ? null : (input ?? null)]);

/** The folder it works in, a Claude Code worktree under the project it is of. */
const projectOf = (cwd: string): string => cwd.replace(/[\\/]\.claude[\\/]worktrees[\\/].*$/, "").split(/[\\/]/).filter(Boolean).at(-1) ?? "";

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
}
