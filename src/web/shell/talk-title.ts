import type { ConversationView } from "../../space/conversations/types.ts";

/**
 * A conversation's title as the shell shows it. One the person or a model gave stands as it is; one
 * taken from the first message is that message's first clause, since a whole message reads as no
 * title. The full words are the tooltip's (`title`).
 */

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/;
/** Columns a text takes: a Chinese character counts two. */
const width = (s: string): number => [...s].reduce((n, c) => n + (WIDE.test(c) ? 2 : 1), 0);
/** 24 Chinese characters, or twice as many letters. */
const MAX = 48;
/** A clause shorter than this is a greeting ("你好，") or says only the kind of thing ("做一个应用，"), not what it is about. */
const MIN = 14;
/** Where a clause ends; a Latin mark only before a space, for "3.5", "a.ts" and addresses hold them too. */
const ENDS = /[，。；：！？]|[,.;:!?](?=\s)/g;

export function shortTitle(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  const end = [...line.matchAll(ENDS)].find((m) => width(line.slice(0, m.index)) >= MIN);
  // A question keeps its mark.
  const head = end ? line.slice(0, end.index + (/[?？]/.test(end[0]) ? 1 : 0)) : line;
  if (width(head) <= MAX) return head;
  let cut = "";
  for (const c of head) {
    if (width(cut + c) > MAX - 1) break;
    cut += c;
  }
  const space = cut.lastIndexOf(" ");
  return `${(space > cut.length / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export const talkTitle = (c: Pick<ConversationView, "title" | "derived">): string => (c.derived ? shortTitle(c.title) : c.title);
