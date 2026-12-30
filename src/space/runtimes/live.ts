import { isFields } from "../decode.ts";
import { cutText } from "../text.ts";
import { COMPACTION_FAILED } from "../model/failure.ts";
import type { AgentQuestion, ApprovalDecision, ChatCallbacks, ChatHandle, ChatTurn, QuestionAnswers } from "./types.ts";

/**
 * Live chat (docs/runtimes.md#live-chat): a conversation keeps one runtime process across its
 * turns instead of starting the CLI for each. The process stays connected while a turn runs, so
 * the person can answer the runtime's approval requests and add messages to the turn, and it stays
 * open after the turn for the next one. Each runtime implements `LiveProcess` over its own
 * protocol; this file holds what they share: the pool and the events the panel reads.
 *
 * Events added to the runtime's stream (Claude Code's `stream-json` shapes otherwise):
 *
 *   {"type":"approval_request","id","tool","title","body"?,"detail"?,"input"?,"questions"?}  the turn waits for an answer
 *   {"type":"approval_resolved","id","decision":"allow"|"deny"|"cancelled","answers"?}
 *
 * A question the agent asks (`tool` "AskUserQuestion") is an approval request with `questions`;
 * the person answers it with `allow` and `answers` (question id → chosen labels or typed text).
 *   {"type":"steer","text"}  the agent has read a message the person added to the turn
 *   {"type":"answered","text"}  the runtime answered in full while a message added to the turn waited; the
 *                               turn goes on with that message, and its own answer follows
 *   {"type":"notice","kind":"limit","text"}  the agent's turns of its own after background reports
 *                                            are no longer shown (docs/runtimes.md#background-work)
 *   {"type":"notice","kind":"restart","text"}  the process was started again for the turn's settings
 *                                              while its background jobs ran, which ended with it
 */

/** An idle process is closed this long after its last turn. */
export const LIVE_IDLE_MS = 10 * 60_000;
/** A process opened before its first turn (`LivePool.warm`) is closed this long after it was last asked for. */
export const LIVE_WARM_MS = 3 * 60_000;
/** At most this many idle processes per runtime; the oldest goes first. */
export const LIVE_MAX_IDLE = 6;
/** A stop that the runtime has not answered by then kills the process. */
export const LIVE_STOP_GRACE_MS = 4_000;
/** A switch of model or permission a process has not answered by then counts as refused. */
export const LIVE_SWITCH_MS = 15_000;
/**
 * A process whose background jobs still run is kept past the idle time, up to this long after its
 * last turn (SPACE_CHAT_BACKGROUND_MINUTES; default 2 hours, Claude Code's own cap on a background
 * command in a non-interactive run). Closing the process stops its jobs.
 */
export function backgroundMs(minutes: string | undefined): number {
  const n = Number(minutes);
  return minutes !== undefined && minutes.trim() !== "" && Number.isFinite(n) && n >= 0 ? n * 60_000 : 120 * 60_000;
}

export interface LiveProcess {
  /** Conversation the process holds (the runtime's session id); null until it reports one. */
  readonly sid: string | null;
  /** What a turn must share with the process to reuse it: directory, identity, environment. */
  readonly fingerprint: string;
  readonly alive: boolean;
  /** A turn runs: the person's, or one the process started by itself. */
  readonly busy: boolean;
  /** Background jobs (docs/runtimes.md#background-work) still run; a runtime without them leaves it out. */
  readonly background?: boolean;
  /** When the process last said anything (ms); the idle time counts from it when given. */
  readonly lastActive?: number;
  /**
   * Put the process on the turn's model, permission and effort before `turn` is called: null when it is on them,
   * else why the runtime refused, once it answered. A process that refused must not run the turn: it is
   * still on the settings of before. Absent: the runtime takes them with the turn.
   */
  switchTo?(turn: ChatTurn): Promise<string | null> | null;
  /** Run one turn. Only called on an idle, live process. */
  turn(turn: ChatTurn, cb: ChatCallbacks): ChatHandle;
  close(): void;
  /** Settles when the process has exited. */
  readonly whenExited?: Promise<unknown>;
}

/** What a turn must match to go to an existing process. */
export function liveFingerprint(turn: ChatTurn): string {
  const env = Object.entries(turn.env ?? {}).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
  return String(Bun.hash(JSON.stringify([turn.cwd, turn.systemPrompt ?? "", turn.allowedTools ?? [], env, ...(turn.addDirs?.length ? [turn.addDirs] : []), ...(turn.workDirs?.length ? [{ work: turn.workDirs }] : [])])));
}

/** The event every runtime's compaction begins with: Claude Code's own, said by the other adapters too. */
export const COMPACTING = JSON.stringify({ type: "system", subtype: "status", status: "compacting" });
/** Where the context was compacted, and what it held before when the runtime said. */
export const compactedLine = (trigger: "manual" | "auto", preTokens?: number): string =>
  JSON.stringify({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger, ...(preTokens ? { pre_tokens: preTokens } : {}) } });

/** The error of a turn that ended because the context could not be compacted, with the runtime's reason. */
export const compactionFailed = (why: string): string => `${COMPACTION_FAILED}${why ? `: ${why.slice(0, 700)}` : ""}`;

/** One turn on a process of its own, outside the pool and closed when the turn ends: a side question's. */
export function runApart(turn: ChatTurn, cb: ChatCallbacks, proc: LiveProcess): ChatHandle {
  return proc.turn(turn, {
    ...cb,
    onFinish: (error) => {
      proc.close();
      cb.onFinish(error);
    },
  });
}

/** One runtime's live processes: reuse by conversation, close when idle, close all on shutdown. */
export class LivePool {
  private readonly procs = new Map<LiveProcess, { /** The fingerprint of its first turn without the system prompt. */ identity: string; timer?: ReturnType<typeof setTimeout>; idleSince: number; /** Opened before its first turn, and not taken yet. */ warm?: { model?: string; fresh: boolean } }>();
  /** Every process opened here that has not exited yet, kept or not: what `closeAll` waits for. */
  private readonly exiting = new Set<Promise<unknown>>();
  /** Nothing new comes here any more: a process ends with the turn it runs. */
  private retired = false;

  /** `fingerprint`: what a turn must match to reuse a process, `liveFingerprint` unless the runtime fixes more at spawn. */
  constructor(private readonly opts: { idleMs?: number; maxIdle?: number; backgroundMs?: number; warmMs?: number; fingerprint?: (turn: ChatTurn) => string; /** The session of a new conversation whose process closed without a turn, for a runtime that stores it at once. */ unused?: (sid: string, turn: ChatTurn) => void } = {}) {}

  /**
   * Open the process of a turn the person is still writing (docs/runtimes.md#a-process-before-the-turn), so the turn finds
   * it started. One spare per runtime for a new conversation; a conversation's own process is resumed under the cap of the idle
   * ones. `turn` is the turn to come without its words: the one that comes takes the process only when it matches.
   */
  warm(turn: ChatTurn, open: () => LiveProcess): void {
    if (turn.fork) return;
    const fingerprint = (this.opts.fingerprint ?? liveFingerprint)(turn);
    const ms = this.opts.warmMs ?? LIVE_WARM_MS;
    for (const [p, entry] of this.procs) {
      if (!p.alive) continue;
      if (turn.sessionId) {
        if (p.sid !== turn.sessionId) continue;
        // Here already. One of another identity is the turn's own to replace, once it does come.
        if (entry.warm) this.arm(p, ms, true);
        return;
      }
      if (!entry.warm?.fresh) continue;
      if (p.fingerprint === fingerprint && entry.warm.model === turn.model) return this.arm(p, ms, true);
      this.drop(p, true);
    }
    const p = this.add(open(), turn);
    const entry = this.procs.get(p)!;
    entry.warm = { ...(turn.model ? { model: turn.model } : {}), fresh: !turn.sessionId };
    entry.idleSince = Date.now();
    if (entry.warm.fresh && this.opts.unused) {
      const unused = this.opts.unused;
      void p.whenExited?.catch(() => {}).then(() => entry.warm && p.sid && unused(p.sid, turn));
    }
    this.arm(p, ms, true);
    this.cap();
  }

  /**
   * A turn on this pool: the idle process holding the turn's session when it matches, else a new
   * one from `open`. A process whose conversation does not match is never reused. One whose background
   * jobs still run is kept when only the system prompt changed (the memory index in it, after the agent
   * saved a memory): the jobs would end with it. The first turn after they ended starts it with the new prompt.
   */
  run(turn: ChatTurn, cb: ChatCallbacks, open: () => LiveProcess): ChatHandle {
    const fingerprint = (this.opts.fingerprint ?? liveFingerprint)(turn);
    let proc: LiveProcess | undefined;
    // A fork never goes to the process of the conversation it copies: it opens one of its own.
    if (turn.sessionId && !turn.fork) {
      for (const p of this.procs.keys()) {
        if (p.alive && !p.busy && p.sid === turn.sessionId) {
          if (p.fingerprint === fingerprint || (p.background && this.procs.get(p)?.identity === this.identity(turn))) proc = p;
          else this.drop(p, true); // same conversation, other identity: start it again with the new one
          break;
        }
      }
    }
    // A new conversation takes the process opened while its first message was written.
    if (!turn.sessionId) proc = [...this.procs].find(([p, e]) => e.warm?.fresh && p.alive && !p.busy && p.fingerprint === fingerprint && e.warm.model === turn.model)?.[0];
    const entry = proc && this.procs.get(proc);
    if (entry) {
      clearTimeout(entry.timer);
      delete entry.warm;
    }
    const switching = proc?.switchTo?.(turn);
    if (proc && switching) return this.runSwitched(proc, switching, turn, cb, open);
    return this.runOn(proc ?? this.add(open(), turn), turn, cb);
  }

  private runOn(p: LiveProcess, turn: ChatTurn, cb: ChatCallbacks): ChatHandle {
    return p.turn(turn, {
      ...cb,
      onFinish: (error) => {
        this.settle(p);
        cb.onFinish(error);
      },
    });
  }

  /**
   * A turn whose process is first put on another model, permission or effort. When the runtime refuses, the
   * turn runs on a new process, started with those on the same conversation: never on the old settings
   * under the new ones' name. What the runtime refuses there too ends the turn with its reason.
   */
  private runSwitched(p: LiveProcess, switching: Promise<string | null>, turn: ChatTurn, cb: ChatCallbacks, open: () => LiveProcess): ChatHandle {
    let handle: ChatHandle | null = null;
    let stopped = false;
    const started = switching.then((refused) => {
      if (stopped) return this.settle(p);
      // Closed meanwhile (a shutdown): nothing is started any more.
      if (!this.procs.has(p)) return cb.onFinish("stopped");
      try {
        if (refused === null) return void (handle = this.runOn(p, turn, cb));
        if (p.background) cb.onEvent(JSON.stringify({ type: "notice", kind: "restart", text: "The agent was started again to change its model, permission or effort, which ended its background jobs." }));
        this.drop(p, true);
        handle = this.runOn(this.add(open(), turn), turn, cb);
      } catch (e) {
        cb.onFinish((e as Error).message);
      }
    });
    return {
      kill: () => {
        if (handle) return handle.kill();
        if (stopped) return;
        stopped = true;
        queueMicrotask(() => cb.onFinish("stopped"));
      },
      steer: async (input) => {
        await started;
        if (stopped || !handle?.steer) throw new Error("the turn has ended; send the message as a new one");
        return handle.steer(input);
      },
      respond: (id, decision, answers, scope) => handle?.respond?.(id, decision, answers, scope) ?? false,
    };
  }

  private identity(turn: ChatTurn): string {
    return (this.opts.fingerprint ?? liveFingerprint)({ ...turn, systemPrompt: undefined });
  }

  private add(p: LiveProcess, turn: ChatTurn): LiveProcess {
    this.procs.set(p, { identity: this.identity(turn), idleSince: 0 });
    const exited = p.whenExited?.catch(() => {});
    if (exited) {
      this.exiting.add(exited);
      void exited.finally(() => this.exiting.delete(exited));
    }
    return p;
  }

  /** After a turn: keep the process for the next one, or forget it when it died. */
  private settle(p: LiveProcess): void {
    const entry = this.procs.get(p);
    if (!entry) return;
    if (!p.alive) return void this.procs.delete(p);
    if (this.retired && !p.busy && !p.background) return this.drop(p, true);
    entry.idleSince = Date.now();
    this.arm(p, this.opts.idleMs ?? LIVE_IDLE_MS);
    this.cap();
  }

  private cap(): void {
    // A process with background work is not idle: its jobs would die with it.
    const idle = [...this.procs.entries()].filter(([q]) => !q.busy && !q.background).sort(([, a], [, b]) => a.idleSince - b.idleSince);
    while (idle.length > (this.opts.maxIdle ?? LIVE_MAX_IDLE)) this.drop(idle.shift()![0], true);
  }

  /**
   * Close the process once it has been quiet for the idle time. A turn it started by itself, or a
   * background job still running, keeps it, up to the background limit after the person's last turn.
   * One nobody has written to yet (`warm`) goes when its time is up, whatever it said while starting.
   */
  private arm(p: LiveProcess, ms: number, warm = false): void {
    const entry = this.procs.get(p);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (!this.procs.has(p)) return;
      if (!p.alive) return this.drop(p, false);
      if (warm) return this.drop(p, true);
      const idleMs = this.opts.idleMs ?? LIVE_IDLE_MS;
      const now = Date.now();
      const held = (p.busy || p.background) && now - entry.idleSince < (this.opts.backgroundMs ?? backgroundMs(process.env.SPACE_CHAT_BACKGROUND_MINUTES));
      const quiet = now - Math.max(entry.idleSince, p.lastActive ?? 0);
      if (held) this.arm(p, idleMs);
      else if (quiet < idleMs && !p.busy && !p.background) this.arm(p, idleMs - quiet);
      else this.drop(p, true);
    }, Math.max(1, ms));
    entry.timer.unref?.();
  }

  private drop(p: LiveProcess, close: boolean): void {
    clearTimeout(this.procs.get(p)?.timer);
    this.procs.delete(p);
    if (close) p.close();
  }

  /**
   * Close the process holding conversation `sid` (Develop's CLI takes the conversation over,
   * docs/develop.md#chat-or-cli): `busy` when a turn runs in it or its background jobs do, and
   * nothing is closed; otherwise it is closed and this settles once it exited.
   */
  async closeSession(sid: string): Promise<"closed" | "none" | "busy"> {
    const held = [...this.procs.keys()].filter((p) => p.alive && p.sid === sid);
    if (!held.length) return "none";
    if (held.some((p) => p.busy || p.background)) return "busy";
    for (const p of held) this.drop(p, true);
    await Promise.all(held.map((p) => p.whenExited?.catch(() => {})));
    return "closed";
  }

  /** Processes alive now, busy or idle (tests, status). */
  get size(): number {
    return [...this.procs.keys()].filter((p) => p.alive).length;
  }

  /** Another configuration took this pool's place: close what is idle, and let what runs, background jobs too, finish first. */
  retire(): void {
    this.retired = true;
    for (const p of [...this.procs.keys()]) if (!p.busy && !p.background) this.drop(p, true);
  }

  /** Close every process; settles when every process opened here has exited, so nothing of theirs (a working directory) is held after. */
  closeAll(): Promise<void> {
    for (const p of [...this.procs.keys()]) this.drop(p, true);
    return Promise.all(this.exiting).then(() => {});
  }
}

/** The approvals a live turn is waiting on, by the id the panel answers with. */
export class PendingApprovals<T> {
  private readonly map = new Map<string, T>();

  constructor(private readonly emit: (event: unknown) => void) {}

  add(id: string, value: T, request: { tool: string; title: string; body?: string; detail?: string; input?: unknown; questions?: AgentQuestion[]; scopes?: string[] }): void {
    this.map.set(id, value);
    this.emit({ type: "approval_request", id, ...request });
  }

  /** Take an open request out, telling the stream how it ended; undefined when it is not open. */
  take(id: string, decision: ApprovalDecision | "cancelled", answers?: QuestionAnswers): T | undefined {
    const value = this.map.get(id);
    if (value === undefined) return undefined;
    this.map.delete(id);
    this.emit({ type: "approval_resolved", id, decision, ...(answers && decision === "allow" ? { answers } : {}) });
    return value;
  }

  ids(): string[] {
    return [...this.map.keys()];
  }
}

async function* chunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) return;
      yield r.value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** The longest event line a live runtime may write, in characters. */
export const MAX_EVENT_LINE = 8_000_000;

/**
 * Read a stream line by line; resolves when it ends. A line longer than `maxLine` rejects at once
 * with `lineTooLong`: the reader stops there, so the caller must end the process and the turn.
 */
export async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void, maxLine = MAX_EVENT_LINE): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of chunks(stream)) {
    rest += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = rest.indexOf("\n")) >= 0) {
      if (nl > maxLine) throw new Error(lineTooLong(maxLine));
      const line = rest.slice(0, nl).trim();
      rest = rest.slice(nl + 1);
      if (line) onLine(line);
    }
    if (rest.length > maxLine) throw new Error(lineTooLong(maxLine));
  }
  if (rest.trim()) onLine(rest.trim());
}

/** The turn's error when the runtime wrote a line over the limit. */
export function lineTooLong(maxLine = MAX_EVENT_LINE): string {
  return `the runtime wrote an event over ${Math.round(maxLine / 1_000_000)} MB, more than live chat reads; the turn was stopped`;
}

/** Keep the last `max` characters a stream writes (a runtime's stderr, for its error message). */
export function tail(stream: ReadableStream<Uint8Array>, max = 4000): { text: () => string } {
  let text = "";
  const decoder = new TextDecoder();
  void (async () => {
    for await (const chunk of chunks(stream)) text = (text + decoder.decode(chunk, { stream: true })).slice(-max);
  })().catch(() => {});
  return { text: () => text };
}

/**
 * An agent's questions in the panel's shape, from Codex's `request_user_input` or Claude Code's
 * `AskUserQuestion` input. A question without an id (Claude's) is `q<n>`.
 */
export function agentQuestions(raw: unknown): AgentQuestion[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 8).flatMap((q, i) => {
    if (!q || typeof q !== "object") return [];
    const r = q as { id?: unknown; header?: unknown; question?: unknown; options?: unknown; multiSelect?: unknown };
    const options = (Array.isArray(r.options) ? r.options : []).slice(0, 12).flatMap((o) => {
      const label = (o as { label?: unknown } | null)?.label;
      return typeof label === "string" ? [{ label: label.slice(0, 200), description: String((o as { description?: unknown }).description ?? "").slice(0, 500) }] : [];
    });
    return [{ id: typeof r.id === "string" && r.id ? r.id : `q${i}`, header: String(r.header ?? "").slice(0, 80), question: String(r.question ?? ""), options, multiSelect: r.multiSelect === true }];
  });
}

/** Answers that name only the asked questions; null when nothing was answered (the question is skipped). */
export function questionAnswers(questions: AgentQuestion[], answers: QuestionAnswers | undefined): QuestionAnswers | null {
  if (!answers) return null;
  const out: QuestionAnswers = {};
  for (const q of questions) {
    const given = (answers[q.id] ?? []).map((a) => a.trim()).filter(Boolean);
    if (given.length) out[q.id] = q.multiSelect ? given : given.slice(0, 1);
  }
  return Object.keys(out).length ? out : null;
}

/** The longest text of a request a card gets, in characters. Far over any command: it only keeps a page from drawing megabytes. */
export const MAX_ASKED = 200_000;

/** What the person is asked to allow, whole: they may not allow what they were not shown. Over the limit it says how much is missing. */
export function askedText(text: string): string {
  if (text.length <= MAX_ASKED) return text;
  const shown = cutText(text, MAX_ASKED);
  return `${shown}\n[${(text.length - shown.length).toLocaleString("en-US")} more characters are not shown]`;
}

const SUBJECTS = ["command", "file_path", "notebook_path", "path", "url", "query", "pattern", "plan"] as const;
/** The first of those the input has, when it can head a card. */
const subjectOf = (input: Record<string, unknown>) => {
  const key = SUBJECTS.find((k) => input[k] !== undefined && input[k] !== null);
  return key && typeof input[key] === "string" ? { key, text: input[key] } : undefined;
};

/** What heads an approval card: the command, the file, the URL, else the input as JSON. */
export function approvalTitle(input: unknown): string {
  if (!isFields(input)) return "";
  return askedText(subjectOf(input)?.text ?? JSON.stringify(input));
}

/** Said beside the title already (`detail`), or of no weight for a yes. */
const UNSAID = new Set(["description", "justification", "timeout"]);
const marked = (mark: string, text: unknown): string[] => (typeof text === "string" && text ? text.split("\n").map((line) => `${mark} ${line}`) : []);
const changed = (edit: Record<string, unknown>): string => [...marked("-", edit.old_string), ...marked("+", edit.new_string)].join("\n");

/** What else the input holds than its title: the text a file is given, an edit's old and new lines, every other parameter by name; "" for nothing. */
export function approvalBody(input: unknown): string {
  if (!isFields(input)) return "";
  const subject = subjectOf(input);
  // The title is the whole input.
  if (!subject) return "";
  const { [subject.key]: _, old_string, new_string, edits, content, new_source, ...rest } = input;
  const parts = [changed({ old_string, new_string })];
  if (Array.isArray(edits) && edits.every((e) => isFields(e) && typeof e.new_string === "string")) parts.push(edits.map(changed).join("\n\n"));
  else if (edits !== undefined) rest.edits = edits;
  for (const [name, text] of Object.entries({ content, new_source })) {
    if (typeof text === "string") parts.push(text);
    else if (text !== undefined) rest[name] = text;
  }
  const others = Object.entries(rest).filter(([k, v]) => !UNSAID.has(k) && v !== undefined && v !== null && v !== false && v !== "");
  parts.unshift(others.map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n"));
  return askedText(parts.filter(Boolean).join("\n\n"));
}

/** `body` of an approval request, left out when the title says it all. */
export const bodyOf = (body: string) => (body ? { body } : {});

/** Tool calls a chat process remembers for a later event that names one (an approval, a job): the newest, as a chat can live for days. */
const MAX_REMEMBERED_CALLS = 500;

/** Remember a tool call by its id; past the cap the oldest is forgotten. */
export function rememberCall<T>(calls: Map<string, T>, id: string, call: T): void {
  calls.set(id, call);
  if (calls.size > MAX_REMEMBERED_CALLS) calls.delete(calls.keys().next().value!);
}
