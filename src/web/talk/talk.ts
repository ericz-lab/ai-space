import { trustsParent } from "../../space/app-bar.ts";
import { type Decoder, lenient, object, oneOf, optional, string } from "../../space/decode.ts";
import { type TalkView, TALK_HELLO, composeTalk, openTalk, readTalk, saysAnswered, saysComposed, saysWelcome, showing } from "../../space/talks/types.ts";

/**
 * `window.spaceTalk` on an app's page (docs/talks.md#on-the-page), from `/_space/talk.js`: start a conversation about
 * something of the app's, show one, and say what is on screen, so that one the person begins knows it too. In Space's
 * shell a conversation opens beside the app, anywhere else in a tab.
 */

export type SpaceTalkApi = {
  start(input: { ref: string; title: string; text: string; project?: string; agent?: string }): Promise<TalkView>;
  open(id: string): void;
  /** What is on screen now (docs/panel.md#page-context); null: nothing in particular. The last call counts. */
  context(c: PageShows | null): void;
  /** A new conversation with the app's own agent, these words in its box, not sent. Absent where the app is another Space's. */
  compose?(input: { text?: string; selection?: string }): void;
  /** Calls back when an agent of this app has answered in the shell, so the page reads its data again. The answer stops it. */
  onAnswer(fn: () => void): () => void;
};
type Scalar = string | number | boolean | undefined;
/** `open: true` marks the item that is open. */
export type PageShows = { summary: string; items?: { kind: string; id: string | number; title: string; [field: string]: Scalar }[]; more?: number; view?: { name?: string; filter?: string | Record<string, Exclude<Scalar, undefined>>; count?: number } };

/** The panel's address, put in as the script is served (talks/page.ts); "" when this Space has none for a tab. */
const PANEL = "%SPACE_PANEL%";
/** The app this page is of; "" for one opened from another Space, whose agents are not here. */
const APP = "%SPACE_APP%";
/** The one panel an installed package's frame was made for; "" for a source app, which goes by the site. */
const EMBEDDER = "%SPACE_EMBEDDER%";
/** As much of a selection as goes into the box. */
const SELECTION = 2_000;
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

const tab = (fragment: string) => {
  if (PANEL) window.open(`${PANEL}/${fragment}`, "_blank", "noopener");
  else console.warn("[space] open this conversation in Space: its page has no address here");
};

const framed = window.parent !== window;
/** The shell's origin, once it said it is there and this page trusts it. */
let shell: string | null = null;
/** What the page shows, kept for a shell that has not answered yet. */
let shown: PageShows | null | undefined;

const context: SpaceTalkApi["context"] = (c) => {
  shown = c;
  if (shell) window.parent.postMessage(showing(c), shell);
};

/** Says `message` to the shell at `to`; `alone` where nothing around the page answers. */
const ask = (message: unknown, to: string | null, answers: (raw: unknown) => boolean, alone: () => void) => {
  if (!framed || !to) return alone();
  const heard = (e: MessageEvent) => {
    if (e.source === window.parent && answers(e.data)) done();
  };
  const timer = setTimeout(() => (done(), alone()), SHELL_MS);
  const done = () => {
    clearTimeout(timer);
    removeEventListener("message", heard);
  };
  addEventListener("message", heard);
  window.parent.postMessage(message, to);
};

// Only a conversation's id, which is nothing to a page that is not the shell.
const open: SpaceTalkApi["open"] = (id) => ask(openTalk(id), "*", (m) => readTalk(m, "opened") === id, () => tab(`#/talk/${encodeURIComponent(id)}`));

const quoted = (words: string) => words.trim().split("\n").map((line) => `> ${line}`).join("\n");
const compose: SpaceTalkApi["compose"] = ({ text = "", selection = "" }) => {
  const words = [...(selection.trim() ? [quoted(selection.trim().slice(0, SELECTION))] : []), text].join("\n\n");
  ask(composeTalk(words), shell, saysComposed, () => tab(`#${new URLSearchParams({ chat: APP, text: words })}`));
};

const onAnswer: SpaceTalkApi["onAnswer"] = (fn) => {
  const heard = (e: MessageEvent) => {
    if (framed && e.source === window.parent && saysAnswered(e.data)) fn();
  };
  addEventListener("message", heard);
  return () => removeEventListener("message", heard);
};

if (framed) {
  addEventListener("message", (e: MessageEvent) => {
    if (e.source !== window.parent || !saysWelcome(e.data) || !trustsParent(location.origin, e.origin, EMBEDDER || null)) return;
    shell = e.origin;
    if (shown !== undefined) context(shown);
  });
  window.parent.postMessage(TALK_HELLO, "*");
}

(window as Window & { spaceTalk?: SpaceTalkApi }).spaceTalk ??= { start, open, context, onAnswer, ...(APP ? { compose } : {}) };
