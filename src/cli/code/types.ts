import type { ConversationState } from "../../space/conversations/types.ts";
import type { ChatStep, ReplyStatus } from "../../space/agents/steps.ts";
import type { Level } from "../../space/permissions/types.ts";
import type { ApprovalScope, ChatEffort, QuestionAnswers } from "../../space/runtimes/types.ts";

/**
 * `space` in a terminal (docs/cli.md#space-in-a-terminal): the shapes between its three parts.
 *
 * - `space.ts`, `session.ts` (the session): what it asks the Space for, over a line that may drop (`wire.ts`). A
 *   conversation is a Develop session, on this machine or on a peer, so the same one goes on in the panel and on the
 *   phone; `history.ts` and `context.ts` read what was said and how full the context is.
 * - `ui/` (the screen): draws a `CodeView` and calls a `CodeSession`; it knows no route.
 * - `../code.ts` (the command): flags, `-p`, and which session to open.
 */

/** Where a conversation works. `machine`: a peer's name as the hub knows it, null for the Space the command talks to. */
export type Place = { machine: string | null; path: string; project: string };

/** How a turn ended; `lost`: the Space no longer says. */
export type TurnEnd = "running" | "done" | "stopped" | "failed" | "lost";

export type CodeTurn = {
  /** Stable while the turn is shown, also from running to ended. */
  id: string;
  /** The person's words; null for a turn the agent began by itself (a background job reported). */
  person: string | null;
  steps: ChatStep[];
  end: TurnEnd;
  /** Why it failed, in the Space's words. */
  error?: string;
  /** Unix ms; absent for a turn read back from the transcript. */
  startedAt?: number;
  endedAt?: number;
};

export type ModelOption = { value: string; runtime: string; model: string; unavailable?: "signed-out" | "offline" };

/** Everything the screen draws. A new object after each change; the turns that did not change keep their identity. */
export type CodeView = {
  place: Place;
  /** The Develop session's number on its machine; null before the first message makes one. */
  session: number | null;
  title: string;
  /** What the next turn runs with; `model` null is the Space's default, `modelLabel` what to call it. */
  model: string | null;
  modelLabel: string;
  permission: Level;
  effort: ChatEffort | null;
  /** How full the context window is, as the runtime last reported it; absent when it did not say. */
  context?: { used: number; window: number };
  /** Oldest first. The last one may be running. */
  turns: CodeTurn[];
  /**
   * Added to the running turn, not read by the agent yet; once read, a message is a `steer` step of the turn. What the
   * turn ended without reading stays here and is not sent again by itself, as in the panel: `stop()` hands it back, also
   * when no turn runs.
   */
  unread: string[];
  /** Messages written while a turn ran that could not be added to it: sent, in order, once it ends. */
  queued: string[];
  running: boolean;
  /** What the running turn is doing; null while its words stream. */
  activity: ReplyStatus;
  /** `retrying`: the line to the Space dropped and is being taken up again; the turn goes on there meanwhile. */
  connection: "ok" | "retrying";
};

export type Decision = { decision: "allow" | "deny"; scope?: ApprovalScope; answers?: QuestionAnswers };

/** One conversation. Every method that asks the Space rejects with an `Error` whose message can be shown as it is. */
export interface CodeSession {
  view(): CodeView;
  /** Called after each change, at most once per tick; returns the unsubscribe. */
  subscribe(changed: () => void): () => void;
  /**
   * The person's message. Idle: a new turn (the first one makes the session). Running: added to the turn, or queued
   * when the runtime cannot take it now. Resolves once the Space has it, not when the turn ends.
   */
  send(message: string): Promise<void>;
  /** Answer the approval or question of a step (`ChatStep.id`, `approval:<request>`). */
  answer(stepId: string, answer: Decision): Promise<void>;
  /**
   * Stop the running turn, if there is one, and drop nothing that waits: what is `unread` and then what is `queued` is
   * handed back in the order it was written, so the screen can offer it again. With words unread it resolves when the turn
   * is over: only then is it known what the agent still read.
   */
  stop(): Promise<string[]>;
  /** Summarise the conversation so far to free its context (`/compact`); `keep`: what to hold on to. */
  compact(keep?: string): Promise<void>;
  models(): Promise<ModelOption[]>;
  /** Kept with the session where the Space keeps it, and sent with every turn. */
  set(change: { model?: string | null; permission?: Level; effort?: ChatEffort | null }): Promise<void>;
  /** Paths in the session's directory holding `query`, for `@`; empty where the machine does not serve it (a peer). */
  files(query: string): Promise<string[]>;
  /** Resolves when no turn runs and nothing is queued; the last turn. For `-p`. */
  settled(): Promise<CodeTurn | null>;
  /** Leave: the streams are let go, a running turn goes on in the Space. */
  close(): void;
}

/** A conversation to go on with, of any machine. */
export type Resumable = {
  /** The conversation list's id (`<machine>/<uuid>` for a peer's). */
  id: string;
  machine: string | null;
  session: number;
  sid: string | null;
  title: string;
  state: ConversationState;
  lastActiveAt: number;
};

export type OpenOptions = { model?: string; permission?: Level; effort?: ChatEffort };

/** What the command and the screen ask of the Space outside one conversation. */
export interface CodeSpace {
  /** Machines a conversation can work on besides this Space, by name. */
  machines(): Promise<{ name: string; online: boolean }[]>;
  /** The projects known on a machine, most recently used first. */
  projects(machine: string | null): Promise<{ id: number; name: string; path: string; missing: boolean }[]>;
  /** A new conversation in a directory; nothing is made on the Space before its first message, except the project. */
  start(at: { machine: string | null; path: string }, options?: OpenOptions): Promise<CodeSession>;
  /** Conversations to go on with, newest first; `path` keeps those of that directory. */
  resumable(filter?: { machine?: string | null; path?: string }): Promise<Resumable[]>;
  /** Go on with one: its history, and its running turn when there is one. */
  resume(which: Resumable, options?: OpenOptions): Promise<CodeSession>;
}
