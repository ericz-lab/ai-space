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

const start: SpaceTalkApi["start"] = async (input) => {
  const r = await fetch("/_space/talks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  const answer = (await r.json().catch(() => null)) as { ok?: boolean; talk?: TalkView; error?: string } | null;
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
