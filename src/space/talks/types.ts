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
