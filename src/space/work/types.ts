/** The wire shapes of the work on every machine (docs/work.md), shared with the page. Fields are only added; `WORK_VERSION` rises when one changes its meaning. */
import type { ConversationPlan } from "../conversations/types.ts";
import type { PendingRequest } from "../notify/reply.ts";

export const WORK_VERSION = 1;

export type WorkGroup = "waiting" | "running" | "done";

export type WorkTask = {
  /** The conversation's id, `<machine>/<uuid>` for another machine's. */
  id: string;
  group: WorkGroup;
  /** The peer's name; null on this machine. */
  machine: string | null;
  /** The word to show for its machine. */
  place: string;
  online: boolean;
  /** When its machine last answered; null: never. UTC, ISO. */
  heardAt: string | null;
  title: string;
  project: string | null;
  /** Who works, `<app>/<agent>`. */
  agent: string;
  /** When it began to wait, began to run, or ended. UTC, ISO. */
  since: string;
  ask?: { kind: "permission" | "question"; text: string; zh?: string; count: number };
  plan?: ConversationPlan;
  /** `done` only. */
  outcome?: "done" | "failed" | "stopped";
  unread: boolean;
  /** A Claude Code session started outside ai-space: it has no conversation here, and can be allowed or refused only. */
  outside?: true;
  /** Where a tap leads, on this Server. */
  url: string;
};

export type WorkMachine = { name: string | null; title: string; online: boolean; heardAt: string | null; error?: string };
export type WorkCounts = Record<WorkGroup, number>;
/** `GET /api/work?counts=1`: what a locked screen may show. */
export type WorkGlance = { ok: true; version: number; asOf: string; counts: WorkCounts };
/** `GET /api/work`. */
export type WorkList = WorkGlance & { machines: WorkMachine[] } & Record<WorkGroup, WorkTask[]>;

/** One request of `GET /api/work/:id`; `shown` stands for all that is asked, and goes back with the answer. */
export type AskedRequest = PendingRequest & { shown: string };
export type WorkDetail = { ok: true; task: WorkTask; requests: AskedRequest[] };

/** Why nothing was done, or that nobody knows (`unsure`). */
export type WorkRefusal = "none" | "changed" | "gone" | "offline" | "unsure" | "old";
/** `again`: the same answer had been given before. `said`: whether the words that go with a refusal reached the turn. */
export type WorkAnswered = { ok: true; again?: true; said?: boolean };
/** Whether conversations of other machines are told of here (`GET`, `PUT /api/work/notify`). */
export type WorkNotify = { ok: true; on: boolean };
