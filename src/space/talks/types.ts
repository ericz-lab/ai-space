import type { ConversationState } from "../conversations/types.ts";
import type { SwitchValue } from "../permissions/types.ts";

/** The wire shapes of the conversations apps start (docs/talks.md), shared with the shell and the page script. Pure. */

/** What an app reads of a conversation it started. Instants are UTC ISO strings. */
export type TalkView = {
  id: string;
  /** The app's own name for the thing it is about. */
  ref: string;
  title: string;
  /** The conversation's own; `needs-you` also while the person has not said yet whether it may start. */
  state: ConversationState;
  /** The last words of the newest answer; "" before the first. */
  summary: string;
  /** Opens it in the shell. */
  url: string;
  createdAt: string;
  updatedAt: string;
  /** Why it is `failed`, when ai-space knows: the person said no, or the turn could not start. */
  error?: string;
};

/** What the person lets an app do. `project` null: start conversations; else: work in that Develop project's folder. */
export type TalkGrant = { project: { id: number; name: string } | null; value: SwitchValue };
/** `GET /api/permissions/talks`: every app of this Space that ever asked. */
export type TalkGrantsView = { ok: true; apps: { app: string; grants: TalkGrant[] }[] };

export const TALK_SCRIPT = "/_space/talk.js";

// ------------------------------------------------------------------ the page and the shell around it

const TAG = "space-talk" as const;
/** An app's page asks the shell to show a conversation beside it; the shell says it will. */
export const openTalk = (id: string) => ({ tag: TAG, type: "open" as const, id });
export const talkOpened = (id: string) => ({ tag: TAG, type: "opened" as const, id });
/** The conversation a message of `type` names; null for any other message. */
export function readTalk(raw: unknown, type: "open" | "opened"): string | null {
  if (!raw || typeof raw !== "object" || !("tag" in raw && "type" in raw && "id" in raw)) return null;
  return raw.tag === TAG && raw.type === type && typeof raw.id === "string" && raw.id.length <= 100 ? raw.id : null;
}

/** As much as a message box takes from an app's page or a link. */
export const MAX_WORDS = 20_000;
/**
 * The page asks who is around it, with nothing else, and says more only to an origin it may trust (app-bar.ts
 * `trustsParent`), as with the system bar: what it shows is the person's.
 */
export const TALK_HELLO = { tag: TAG, type: "hello" as const };
export const TALK_WELCOME = { tag: TAG, type: "welcome" as const };
/** What the page shows, for the conversation beside it; the shell cleans it (agents/anchor.ts). Null: nothing in particular. */
export const showing = (context: unknown) => ({ tag: TAG, type: "context" as const, context });
/** The page asks for a new conversation beside it with these words in the box. */
export const composeTalk = (text: string) => ({ tag: TAG, type: "compose" as const, text: text.slice(0, MAX_WORDS) });
/** The shell's answer to `composeTalk`. */
export const TALK_COMPOSED = { tag: TAG, type: "composed" as const };
/** The shell to the page: an agent of its app has answered. It says nothing about the answer. */
export const TALK_ANSWERED = { tag: TAG, type: "answered" as const };

const said = (raw: unknown, type: string): raw is Record<string, unknown> => !!raw && typeof raw === "object" && "tag" in raw && "type" in raw && raw.tag === TAG && raw.type === type;
export const saysHello = (raw: unknown): boolean => said(raw, "hello");
export const saysWelcome = (raw: unknown): boolean => said(raw, "welcome");
export const saysComposed = (raw: unknown): boolean => said(raw, "composed");
export const saysAnswered = (raw: unknown): boolean => said(raw, "answered");
/** What the page says it shows, as it came; undefined for any other message. */
export const readShowing = (raw: unknown): { context: unknown } | undefined => (said(raw, "context") ? { context: raw.context } : undefined);
/** The words of a page's `composeTalk`; null for any other message. */
export const readCompose = (raw: unknown): string | null => (said(raw, "compose") && typeof raw.text === "string" ? raw.text.slice(0, MAX_WORDS) : null);
