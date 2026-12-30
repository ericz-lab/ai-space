/**
 * Orders (docs/orders.md): a sentence the person says or types, sorted into a topic, handled by a
 * turn of the built-in Director (`space/director`) on that topic's session.
 */

/** A topic's state, computed from its runs and the Director's status line (docs/orders.md#state). */
export const TOPIC_STATES = ["working", "needs-you", "done", "failed"] as const;
export type TopicState = (typeof TOPIC_STATES)[number];

/**
 * How an order reached its topic: the model's decision, the fallback when the model gave none, the
 * person (a topic named, or a member chosen as the lead of a new one), a scheduled order's own topic,
 * an import of the old path (orders/import.ts), the issue watcher (orders/issues.ts), or a round its goal started (orders/goals.ts).
 */
export type RoutedBy = "model" | "fallback" | "person" | "schedule" | "import" | "issue" | "goal";

/** `fix`: a Fix this request from an app's page, handed to the Fix Engineer (docs/feedback.md#through-orders). */
export const ORDER_VIA = ["voice", "type", "screenshot", "share", "pick", "paste", "schedule", "fix", "inbox", "pr", "issue", "goal", "review", "race"] as const;
export type OrderVia = (typeof ORDER_VIA)[number];

/** A topic's mode for its next turns: `plan` sends the `plan` permission mode instead of the lead's (docs/orders.md#the-command-desk-as-built). */
export const TOPIC_MODES = ["plan"] as const;
export type TopicMode = (typeof TOPIC_MODES)[number];

export type Topic = {
  id: number;
  title: string;
  /** The lead's session for this topic; null until its first turn reported one. */
  sessionId: string | null;
  /** The newest run of the lead on this topic (started by the service or by the person in the chat). */
  runId: string | null;
  /**
   * The topic's lead: the agent whose conversation the topic is, `<app>/<agent>` of this Space, a team
   * member's; null for the Director (`space/director`). Only the Director's topics are sorting candidates.
   */
  agent: string | null;
  /**
   * The role of the member that leads it, since two members may use one agent; null for the Director, and
   * for a topic from before roles were kept (its lead is the first member with that agent).
   */
  leadRole: string | null;
  /** `plan`: the next turns run in plan mode; null: the lead's permission. */
  mode: TopicMode | null;
  /** The effort the next turns run with (one of `CHAT_EFFORTS`); null: the runtime's default. */
  effort: string | null;
  createdAt: number;
  lastActiveAt: number;
  state: TopicState;
  /** What the Director's last reply said last (status line taken out), for the list and the notification. */
  summary: string;
  archived: boolean;
  /**
   * The model the topic's next Director turn starts with, `runtime/tier` as the team route offers
   * it; null: the Director's setting (its team model when the conversation starts, else the
   * session's own). A topic with a session takes only its session's runtime (docs/orders.md#the-model-of-a-topic).
   */
  model: string | null;
  /** `group`: a chat of the person with several members (docs/orders.md#groups); `topic`: one lead's conversation. */
  kind: "topic" | "group";
  /** A group's lead, the role of one of its members; absent on a topic. */
  groupLead?: string;
  /** The topic this one was forked from (docs/sessions.md#forking-a-topic); null for one that was not. */
  forkedFrom: number | null;
  /** The session a forked topic's first turn copies; it has its own (`sessionId`) after that turn. */
  forkSession: string | null;
  /** The GitHub issue the topic was opened from (orders/issues.ts); null for any other topic. */
  issue: TopicIssue | null;
};

/** A topic's GitHub issue: its link, `owner/name` as GitHub spells it, and its number. */
export type TopicIssue = { url: string; repo: string; number: number };

export type Order = {
  id: number;
  /** The client's UUID: a retry with the same one answers the first order. */
  clientId: string;
  topicId: number | null;
  text: string;
  /**
   * What the lead's turn is given in place of `text`, when the order was made in process with more than the
   * person's words (a Fix this request: the app, the page's context, the rules); null: the words themselves.
   */
  brief: string | null;
  via: OrderVia | null;
  imagePath: string | null;
  imageMime: string | null;
  imageBytes: number | null;
  createdAt: number;
  /** The turn that took it: started with it, or added to while running. Null while it waits. */
  runId: string | null;
  /**
   * An order added to a running turn (`runId`): `sent` until the turn reports that the agent read it, `unread`
   * when the turn ended without that. Null for any other: waiting, or taken for good.
   */
  given: "sent" | "unread" | null;
  routedBy: RoutedBy | null;
  /** The model the person chose in New order; it becomes its topic's model when the order is sorted. */
  model: string | null;
  /** Given with `when: "queue"`: not steered into a running turn; it starts the next one (cleared when taken). */
  queued: boolean;
  /** The mode and effort the person chose with the order, for the topic it lands in (a key present: set; null: cleared). */
  topicSettings: { mode?: TopicMode | null; effort?: string | null; goal?: GoalInput } | null;
};

/** A topic's goal as the person gives it (docs/orders.md#goals): one sentence, when it counts as done, and the cap on rounds. */
export type GoalInput = { text: string; doneWhen: string; maxRounds: number };

export type OrdersSettings = {
  /** How many days back a topic is a candidate for a new order (`orders.topicDays`). */
  topicDays: number;
  /** Where a `needs-you` notification goes: a notify channel, `default`, or `off` (`orders.notify`). */
  notify: string;
};

export const DEFAULT_SETTINGS: OrdersSettings = { topicDays: 3, notify: "default" };
export const MIN_TOPIC_DAYS = 1;
export const MAX_TOPIC_DAYS = 30;

/** The model tag of the sorting call; the basic tier unless Settings → Models overrides it for `space`. */
export const ORDERS_TOPIC_TAG = "orders.topic";
/** The model tag of a scheduled order's proposal (the words read for their timing); the basic tier unless overridden. */
export const ORDERS_SCHEDULE_TAG = "orders.schedule";
/** The model tag of a topic's goal check (orders/goals.ts); the basic tier unless overridden. */
export const ORDERS_GOAL_TAG = "orders.goal";
/** ai-space's own model layers, as an app's manifest `model:` section would give them (docs/model.md#app-models). */
export const SPACE_MODEL_SPEC = { tags: { [ORDERS_TOPIC_TAG]: "basic", [ORDERS_SCHEDULE_TAG]: "basic", [ORDERS_GOAL_TAG]: "basic" } };

/** At most this many candidate topics go to the sorting call. */
export const MAX_CANDIDATES = 20;
/** The sorting call's prompt, about. */
export const MAX_SORT_PROMPT = 7_000;
/** The sorting call gives up after this long and the order opens a new topic. */
export const SORT_TIMEOUT_MS = 60_000;
/** The longest order text (as `/api/capture/text` takes). */
export const MAX_ORDER_TEXT = 20_000;
/** Time to answer the other requests of a topic or group one after another before the next one is announced. */
export const ANOTHER_WAITS_MS = 15_000;
/** A screenshot's bytes at most: the bus's call body cap. */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
/** What an event or a notification carries of a reply or an order, at most. */
export const MAX_SUMMARY = 600;
/** A topic's title, at most. */
export const MAX_TITLE = 80;

export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

/** The image type its bytes say, or undefined for anything else. */
export function sniffImage(bytes: Uint8Array): (typeof IMAGE_TYPES)[number] | undefined {
  const at = (i: number, ...b: number[]) => b.every((x, j) => bytes[i + j] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
  return undefined;
}

export const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

/** The label a client shows for an order ("Order #12"). */
export const orderLabel = (id: number) => `Order #${id}`;

/** Where an order opens in the panel (docs/panel.md#panel-links), relative to the Space that keeps it. */
export const orderUrl = (id: number) => `/#order=${id}`;

export class OrdersError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The runtime of a `runtime/tier` value: what the chat route compares with a session's runtime. */
export const runtimeOf = (model: string) => model.slice(0, Math.max(0, model.indexOf("/")));
