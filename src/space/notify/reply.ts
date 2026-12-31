import { type Decoder, array, decode, fail, fields, int, lenient, object, optional, string } from "../decode.ts";
import { SPACE_APP } from "../space-app.ts";
import { SESSION_ID_RE } from "../runtimes/transcripts.ts";
import { APPROVAL_DECISIONS, APPROVAL_SCOPES, type ApprovalDecision, type ApprovalScope, type QuestionAnswers } from "../runtimes/types.ts";

/**
 * A way back from the inbox (docs/notify.md#replying-from-the-inbox): what a notification may carry
 * besides its words, and what the inbox does with a person's answer.
 *
 * - A **reply target**: where a reply typed in the thread goes. `{ topic }` is an Orders topic (the
 *   reply becomes an order in it); `{ agent, session }` is a chat session of one of the sender's own
 *   agents (the reply becomes a message in it); `{ develop }` is a session of the Develop page (the
 *   reply is a message in it; ai-space's own notifications only). The target also tells the inbox where to look for an
 *   approval or a question the person can answer from the thread.
 * - **Actions**: up to three buttons the sender declares. An action with `reply` text sends that text
 *   to the target, as if typed; one without is published to the bus as `space/inbox.action` for the
 *   sender to handle.
 *
 * Both are optional and additive: a sender that sets neither gets the inbox as before, and a client
 * that does not know them ignores two more fields.
 */

export type ReplyTarget = { kind: "topic"; topic: number } | { kind: "session"; agent: string; session: string } | { kind: "develop"; session: number };
export type NotifyAction = { id: string; label: string; zh?: string; reply?: string };

export const MAX_ACTIONS = 3;
export const MAX_REPLY_TEXT = 4_000;
const ACTION_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const AGENT_ID = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i;

/** A question of an approval request the person can answer from the thread (the chat's `AgentQuestion`). */
export type PendingQuestion = { id: string; header: string; question: string; options: { label: string; description: string }[]; multiSelect: boolean };

/** An approval or a question a run of the target waits on now. */
export type PendingRequest = {
  /** The run that asks, on this Space. */
  run: string;
  /** The request's id in the run. */
  id: string;
  tool: string;
  title: string;
  /** The rest of what is asked: a file's text, an edit's lines, other parameters. */
  body?: string;
  detail: string;
  /** The same in Chinese, for a question of ai-space's own. */
  zh?: { title: string; detail?: string };
  questions?: PendingQuestion[];
  /** Who asks, when it is not the target's own agent (a delegate: "Engineer"). */
  who?: string;
  /** Shown here, answered at the computer that asks (docs/work.md#work-started-outside-ai-space). */
  atComputer?: true;
  /** How far an allow may reach besides once (`session`: "Allow for this session"), when the request offers it and the target takes it. */
  scopes?: ApprovalScope[];
};

/** What the thread shows of its target, read when the thread is opened. */
export type TargetView = {
  title: string;
  /** The target's state in its own words (`working`, `needs-you`, `done`, `failed`; a session's `running`, `idle`). */
  state?: string;
  /** Where the target opens in the panel. */
  url?: string;
  waiting: PendingRequest[];
};

/**
 * What a reply became: a line for the thread, how it went on (`order`: an order in the topic; `steer`:
 * added to the session's running turn; `turn`: a new turn of the session), and the order it made.
 */
export type ReplyOutcome = { text: string; how?: "order" | "steer" | "turn"; order?: number; url?: string };

/** The service a kind of target is handed to. Each method throws an `Error` whose message the thread shows. */
export type ReplyPort = {
  /** The target now, or undefined when it no longer exists. */
  view(target: ReplyTarget): Promise<TargetView | undefined>;
  reply(target: ReplyTarget, text: string): Promise<ReplyOutcome>;
  /** Answer a request of `view(target).waiting`; false when it no longer waits. `scope` only where `scoped`. */
  answer(target: ReplyTarget, run: string, request: string, decision: ApprovalDecision, answers?: QuestionAnswers, scope?: ApprovalScope): Promise<boolean>;
  /**
   * The port passes an approval's scope on (a chat session's, a Develop session's run).
   * Without it the thread offers Allow and Deny only, and a scope sent to it is refused.
   */
  scoped?: boolean;
};

export type ReplyPorts = Partial<Record<ReplyTarget["kind"], ReplyPort>>;

// ---------------------------------------------------------------- the request body

/**
 * The `reply` field of `POST /api/notify`: `{ topic: 12 }` or `{ agent: "<app>/<agent>", session }`.
 * An app may name only its own agents (`agent` starts with `<app>/`); ai-space's own sends any.
 */
export function parseReplyTarget(raw: unknown, app: string): ReplyTarget {
  const doc = fields(raw, "reply");
  const has = (k: string) => doc[k] !== undefined;
  if (has("topic") && (has("agent") || has("session"))) fail("reply", "names either a topic or an agent's session, not both");
  if (has("develop")) {
    if (has("topic") || has("agent") || has("session")) fail("reply", "names a Develop session alone");
    if (app !== SPACE_APP) fail("reply.develop", "is for ai-space's own notifications");
    const id = doc.develop;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) fail("reply.develop", "must be a Develop session id");
    return { kind: "develop", session: id };
  }
  if (has("topic")) {
    const topic = doc.topic;
    if (typeof topic !== "number" || !Number.isSafeInteger(topic) || topic < 1) fail("reply.topic", "must be a topic id");
    return { kind: "topic", topic };
  }
  const agent = typeof doc.agent === "string" ? doc.agent.trim() : "";
  if (!AGENT_ID.test(agent)) fail("reply.agent", 'must be "<app>/<agent>"');
  if (app !== SPACE_APP && agent.slice(0, agent.indexOf("/")) !== app) fail("reply.agent", `must be one of ${app}'s own agents`);
  const session = typeof doc.session === "string" ? doc.session.trim() : "";
  if (!SESSION_ID_RE.test(session)) fail("reply.session", "must be a session id");
  return { kind: "session", agent, session };
}

/** The `actions` field of `POST /api/notify`: at most three `{ id, label, zh?, reply? }`, ids unique. */
export function parseActions(raw: unknown, target: ReplyTarget | undefined): NotifyAction[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ACTIONS) fail("actions", `must be a list of 1 to ${MAX_ACTIONS} actions`);
  const out = raw.map((a, i): NotifyAction => {
    const path = `actions[${i}]`;
    const doc = fields(a, path);
    const id = typeof doc.id === "string" ? doc.id.trim() : "";
    if (!ACTION_ID.test(id)) fail(`${path}.id`, "must be lowercase letters, digits and dashes, at most 40");
    const label = short(doc.label, `${path}.label`);
    const action: NotifyAction = { id, label };
    if (doc.zh !== undefined) action.zh = short(doc.zh, `${path}.zh`);
    if (doc.reply !== undefined) {
      if (!target) fail(`${path}.reply`, "needs a reply target on the notification");
      const text = typeof doc.reply === "string" ? doc.reply.trim() : "";
      if (!text || text.length > MAX_REPLY_TEXT) fail(`${path}.reply`, `must be text of at most ${MAX_REPLY_TEXT} characters`);
      action.reply = text;
    }
    return action;
  });
  if (new Set(out.map((a) => a.id)).size !== out.length) fail("actions", "has duplicate ids");
  return out;
}

function short(raw: unknown, path: string): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s || s.length > 40) fail(path, "must be text of 1 to 40 characters");
  return s;
}

// ---------------------------------------------------------------- stored

const storedTarget: Decoder<ReplyTarget> = (raw, path) => {
  const doc = fields(raw, path);
  if (doc.kind === "topic") return { kind: "topic", topic: int(1)(doc.topic, `${path}.topic`) };
  if (doc.kind === "session") return { kind: "session", agent: string(doc.agent, `${path}.agent`), session: string(doc.session, `${path}.session`) };
  if (doc.kind === "develop") return { kind: "develop", session: int(1)(doc.session, `${path}.session`) };
  return fail(`${path}.kind`, "must be topic, session or develop");
};
const storedActions = array(object({ id: string, label: string, zh: optional(string), reply: optional(string) }));

/** A stored reply target; a row a later version wrote differently reads as none. */
export function readTarget(json: string | null | undefined): ReplyTarget | undefined {
  if (!json) return undefined;
  try {
    return decode(json, lenient(storedTarget), "notification reply");
  } catch {
    return undefined;
  }
}

export function readActions(json: string | null | undefined): NotifyAction[] | undefined {
  if (!json) return undefined;
  try {
    const list = decode(json, lenient(storedActions), "notification actions");
    return list?.length ? list : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- answers

/** `decision`, `answers` and `scope` of `POST /api/inbox/answer`, as the agents' approval route takes them. */
export function parseAnswer(body: Record<string, unknown>): { decision: ApprovalDecision; answers?: QuestionAnswers; scope?: ApprovalScope } {
  const decision = body.decision;
  if (!(APPROVAL_DECISIONS as readonly unknown[]).includes(decision)) fail("decision", `must be one of ${APPROVAL_DECISIONS.join(", ")}`);
  // "Allow for this session", with allow only, as the agents' approval route takes it.
  if (body.scope !== undefined && body.scope !== null) {
    if (decision !== "allow" || !(APPROVAL_SCOPES as readonly unknown[]).includes(body.scope)) fail("scope", `must be one of ${APPROVAL_SCOPES.join(", ")}, with allow`);
    return { decision: "allow", scope: body.scope as ApprovalScope };
  }
  if (body.answers === undefined || body.answers === null) return { decision: decision as ApprovalDecision };
  const doc = fields(body.answers, "answers");
  const entries = Object.entries(doc);
  if (entries.length > 8) fail("answers", "has more than 8 questions");
  const answers: QuestionAnswers = {};
  for (const [id, list] of entries) {
    if (id.length > 200 || !Array.isArray(list) || list.length > 12 || !list.every((a) => typeof a === "string" && a.length <= MAX_REPLY_TEXT)) fail(`answers.${id}`, "must be a list of answers");
    answers[id] = list as string[];
  }
  return { decision: decision as ApprovalDecision, answers };
}

/** A string field read leniently: anything else is empty. */
const text0: Decoder<string> = (r) => (typeof r === "string" ? r : "");

const requestLine = object({
  id: string,
  tool: text0,
  title: text0,
  body: text0,
  detail: text0,
  zh: optional(lenient(object({ title: string, detail: optional(string) }))),
  // The scopes the runtime's request offers; anything unknown dropped.
  scopes: optional(lenient(array(string))),
  questions: optional(
    lenient(
      array(
        object({
          id: string,
          header: text0,
          question: string,
          options: (r: unknown, p: string) => lenient(array(object({ label: string, description: text0 })))(r, p) ?? [],
          multiSelect: (r: unknown) => r === true,
        }),
      ),
    ),
  ),
});

/** An `approval_request` event line of a run as a request the thread can answer; undefined for a line that is not one. */
export function pendingOf(run: string, line: string, who?: string): PendingRequest | undefined {
  try {
    const r = decode(line, requestLine, "approval request");
    const scopes = (r.scopes ?? []).filter((x): x is ApprovalScope => (APPROVAL_SCOPES as readonly string[]).includes(x));
    return { run, id: r.id, tool: r.tool, title: r.title, ...(r.body ? { body: r.body } : {}), detail: r.detail, ...(r.zh ? { zh: { title: r.zh.title, ...(r.zh.detail ? { detail: r.zh.detail } : {}) } } : {}), ...(r.questions?.length ? { questions: r.questions } : {}), ...(who ? { who } : {}), ...(scopes.length && !r.questions?.length ? { scopes } : {}) };
  } catch {
    return undefined;
  }
}
