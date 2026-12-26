import { type Decoder, lenient, object, oneOf, optional, string } from "../../space/decode.ts";
import { type TalkView, openTalk, readTalk } from "../../space/talks/types.ts";

/**
 * `window.spaceTalk` on an app's page (docs/talks.md#on-the-page), from `/_space/talk.js`: start a conversation about
 * something of the app's, and show one. In Space's shell it opens beside the app, anywhere else in a tab.
 */

export type SpaceTalkApi = {
  start(input: { ref: string; title: string; text: string; project?: string; agent?: string }): Promise<TalkView>;
  open(id: string): void;
};

/** The panel's address, put in as the script is served (talks/page.ts); "" when this Space has none for a tab. */
const PANEL = "%SPACE_PANEL%";
/** How long a frame's parent has to say that it is the shell. A click still lets a page open a tab after it. */
const SHELL_MS = 500;

const view: Decoder<TalkView> = object({ id: string, ref: string, title: string, state: oneOf(["working", "needs-you", "failed", "done", "idle"]), summary: string, url: string, createdAt: string, updatedAt: string, error: optional(string) });
const started = object({ talk: optional(view), error: optional(string) });

const start: SpaceTalkApi["start"] = async (input) => {
  const r = await fetch("/_space/talks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  const answer = lenient(started)(await r.json().catch(() => null), "answer");
  if (!r.ok || !answer?.talk) throw new Error(answer?.error ?? `the conversation did not start (HTTP ${r.status})`);
  return answer.talk;
};

const tab = (id: string) => {
  if (PANEL) window.open(`${PANEL}/#/talk/${encodeURIComponent(id)}`, "_blank", "noopener");
  else console.warn("[space] open this conversation in Space: its page has no address here");
};

const open: SpaceTalkApi["open"] = (id) => {
  if (window.parent === window) return tab(id);
  const heard = (e: MessageEvent) => {
    if (e.source === window.parent && readTalk(e.data, "opened") === id) done();
  };
  const timer = setTimeout(() => (done(), tab(id)), SHELL_MS);
  const done = () => {
    clearTimeout(timer);
    removeEventListener("message", heard);
  };
  addEventListener("message", heard);
  // Only a conversation's id, which is nothing to a page that is not the shell.
  window.parent.postMessage(openTalk(id), "*");
};

(window as Window & { spaceTalk?: SpaceTalkApi }).spaceTalk ??= { start, open };
