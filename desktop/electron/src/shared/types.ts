/**
 * What the client knows of a Space's Orders (docs/orders.md), as the HTTP API answers it, plus
 * the client's own shapes that cross the preload bridge. The client never imports server code:
 * these mirror `topicView` / `orderView` / `DelegationView` of the Space, only the fields used.
 */

import type { StepLine, ThreadItem } from "./thread.ts";

export const TOPIC_STATES = ["working", "needs-you", "done", "failed"] as const;
export type TopicState = (typeof TOPIC_STATES)[number];

/** A delegation of a topic (the Space's `DelegationView`): who got it, its state, its brief and result. */
export type Delegation = {
  id: number;
  state: string;
  to: { agent: string; role: string; title: string; machine: string; runId: string | null };
  asking?: string[];
  createdAt?: string;
  endedAt?: string | null;
  /** The brief, the added messages, the stop and the result, in order. */
  notes?: { kind: string; text: string; at?: string }[];
};

/** `GET /api/orders` → `topics[]`. Instants are UTC ISO strings. */
export type Topic = {
  id: number;
  title: string;
  sessionId: string | null;
  runId: string | null;
  state: TopicState;
  summary: string;
  createdAt: string;
  lastActiveAt: string;
  archived: boolean;
  orders?: number;
  asking?: string[];
  delegations?: Delegation[];
  full?: boolean;
};

/** `GET /api/orders/topics/:id` → `orders[]`. */
export type Order = {
  id: number;
  label: string;
  text: string;
  via: string | null;
  createdAt: string;
  image?: { mime: string; bytes: number; url: string };
  /** The Director's run that took it; null while it waits. */
  runId?: string | null;
  waiting: boolean;
};

export type Question = { id: string; header: string; question: string; options: { label: string; description: string }[]; multiSelect: boolean };

/**
 * An approval or question a run waits on, as the run's event stream announced it
 * (`approval_request`). `key` is the main process's handle for it: the renderer answers by key and
 * never builds a route.
 */
export type Approval = {
  key: string;
  topicId: number;
  requestId: string;
  tool: string;
  title: string;
  detail: string;
  questions?: Question[];
  /** True for a delegate's approval (answered on the delegate's run), false for the Director's. */
  delegate: boolean;
};

/** A topic as the bridge hands it to the renderer: the topic and what it waits on now. */
export type TopicItem = {
  topic: Topic;
  approvals: Approval[];
  /** The first thing the person said in it. */
  said?: string;
  /** What a working thing's running turn does now, when its event stream says it in plain words. */
  step?: StepLine;
};

/** One message of the Director's session transcript (`GET /api/agents/space/director/sessions/:sid`). */
export type TranscriptMessage = { role: "user" | "ai"; text: string; steps?: ({ kind: string; text?: string } & Record<string, unknown>)[] };

export type TopicDetail = {
  topic: Topic;
  orders: Order[];
  /** The Director's last reply without its status line, Markdown; null when there is none yet. */
  result: string | null;
  approvals: Approval[];
};

/** A thing's detail as the thread page draws it (shared/thread.ts). */
export type ThreadView = {
  topic: Topic;
  items: ThreadItem[];
  /** The order 再做一次 sends again; null when there is none. */
  resend: number | null;
};

/**
 * Why a call to the Space did not answer as hoped, in the words the screens use:
 * - `not-found`: no Space answers at the address (on this machine: not installed or not running)
 * - `not-a-space`: something answers there, but it is not ai-space
 * - `signin`: the Space wants a credential this client does not have (or it was refused)
 * - `unsupported`: the Space is older and has no Orders (`/api/orders` is 404)
 * - `gone`: the thing asked for does not exist (any other 404)
 * - `offline`: the network failed or timed out talking to a remote Space
 * - `error`: anything else, with the Space's own message
 */
export type ProblemKind = "not-found" | "not-a-space" | "signin" | "unsupported" | "gone" | "offline" | "error";
export type Problem = { kind: ProblemKind; message?: string; status?: number };

export type Result<T> = { ok: true; data: T } | { ok: false; problem: Problem };

/** Facts about this client the renderer needs once at start. */
export type ClientInfo = {
  platform: "darwin" | "win32" | "linux";
  /** The OS's preferred languages, most preferred first. */
  languages: string[];
  brand: string;
  version: string;
  /** Where the client talks to, for the error screens ("http://127.0.0.1:8700"); never a credential. */
  baseUrl: string;
  /** True when that is this machine's own Space. */
  local: boolean;
  /** Developer flags: a forced theme for screenshots. */
  theme?: "light" | "dark";
  /** The capsule key as the hints spell it ("⌥ Space"), and how it is pressed now. */
  hotkey: string;
  /** "hold": 按住; "toggle": 按一下 (also when hold is not available on this machine). */
  pressMode: "hold" | "toggle";
};
