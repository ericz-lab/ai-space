/**
 * The conversation list's wire shapes (docs/unified-shell.md#as-built-the-record-beside-the-stores), shared with the shell.
 * A conversation is one record over what holds it today: an agent's chat session, an Orders topic or
 * a Develop session. Its id never changes, also when the runtime renames its session.
 */

/** `idle`: read and at rest; `done`: ended and not read yet. */
export type ConversationState = "working" | "needs-you" | "failed" | "done" | "idle";
export type ConversationSource = "chat" | "topic" | "develop";

/** What a conversation waits for the person to say, for a list (docs/work.md): the first request in one line, its secrets hidden. */
export type ConversationAsk = {
  /** The first request, `<run>/<request>`: another one asks something else. */
  id: string;
  kind: "permission" | "question";
  text: string;
  /** The same in Chinese, for a question of ai-space's own. */
  zh?: string;
  /** How many requests wait. */
  count: number;
  /** ai-space itself asks, so nobody but the person can answer. */
  own?: true;
};
/** Where an agent's to-do list stands: the item worked on, and how many of them are done. */
export type ConversationPlan = { text: string; done: number; of: number };

export type ConversationView = {
  /** A UUID here; `<machine>/<uuid>` for a peer's. */
  id: string;
  /** The peer's name; null on this machine. */
  machine: string | null;
  /** `outside`: a Claude Code session ai-space did not start (work/outside.ts); in `ConversationList.outside` alone, and only work: it has no page and nothing can be changed. */
  source: ConversationSource | "outside";
  /** Who answers, `<app>/<agent>`, as its own machine names it. */
  agent: string;
  /** The runtime's session id; null before the runtime reported one. */
  sid: string | null;
  /** The topic's or Develop session's own number; null for a chat. */
  ref: number | null;
  /** A group of the Orders window: several members answer, so it has no `sid` and is written to there. */
  group?: true;
  /** The app it is about; null for the Space's own agents. */
  app: string | null;
  title: string;
  /** The title is the first message, cut: nobody gave it one. */
  derived?: true;
  state: ConversationState;
  /** The newest turn's run; followed while `working` or `needs-you`. */
  runId: string | null;
  unread: boolean;
  pinned: boolean;
  archived: boolean;
  /** The Develop project it works in. */
  project?: string;
  /** When it began to wait or to run, while it does. */
  since?: number;
  ask?: ConversationAsk;
  plan?: ConversationPlan;
  /** Its newest turn is one nobody talks with here: an app's, a script's, another Space's. */
  quiet?: true;
  /** Its newest turn was stopped by the person. */
  stopped?: true;
  /** Peer list only: somebody looks at it on its own machine. */
  open?: true;
  /** The app of this machine that started it (docs/talks.md), and the thing in it: the app's own name for it, and what it was called then. */
  from?: { app: string; ref: string; title: string };
  /** The conversation that started it (a child), on the same machine. */
  parentId: string | null;
  /** Only for grouping in the merged rail. A peer cannot set local delegation permissions. */
  railParentId?: string;
  /** Peer list only: opaque references to sessions delegated to another Space. */
  childKeys?: string[];
  createdAt: number;
  lastActiveAt: number;
};

/** A machine in the list; `online: false` keeps its rows as last heard at `heardAt`. */
export type ConversationMachine = { name: string; online: boolean; heardAt: number | null; error?: string };

/** `GET /api/conversations`: newest activity first; with `?archived=1` the archived ones too. */
export type ConversationList = { ok: true; conversations: ConversationView[]; machines: ConversationMachine[]; /** Work started outside ai-space, on every machine (docs/work.md#work-started-outside-ai-space). */ outside?: ConversationView[] };

/** `PATCH /api/conversations/:id` (a peer's id is one path segment, encoded). `read: true` marks it read. */
export type ConversationPatch = { title?: string; pinned?: boolean; archived?: boolean; read?: true };

/** A first message's own words, for a title: without the lines it quotes first ("> …"), unless it has no others. */
export const ownWords = (message: string): string => message.replace(/^(?:\s*>[^\n]*\n)+\s*(?=\S)/, "");
