/**
 * The words of a recognizer as they are shown and written while a person speaks (docs/develop.md#spoken-corrections):
 * its segments put together, and hesitations left out. Shared by the panel's message boxes and the desktop client's
 * voice overlay. Both are of the whole text heard so far, each time anew, so a word revised later is read again.
 */
import { takesBack } from "./spoken-edits.ts";

/** A CJK character or its punctuation (Kana, Han and full-width forms). */
export const wide = (c: string | undefined): boolean => {
  if (!c) return false;
  const v = c.codePointAt(0)!;
  return (v >= 0x2e80 && v <= 0x9fff) || (v >= 0xf900 && v <= 0xfaff) || (v >= 0xff00 && v <= 0xffef);
};

/** Without the spaces between two such characters; one beside a Latin word or a digit stays. */
export function tidy(text: string): string {
  const chars = [...text];
  return chars.filter((c, i) => !(c === " " && i > 0 && i + 1 < chars.length && wide(chars[i - 1]) && wide(chars[i + 1]))).join("");
}

/** A recognizer ends a segment at any silence, and puts a full stop there. Up to this many characters that is a pause for thought, not a sentence. */
const PAUSED = 16;

/** The segments as one text: "明天九点。" "开个会。" is one sentence said slowly. */
export function joined(segments: string[]): string {
  let out = "";
  let since = 0;
  const all = segments.map((x) => x.trim()).filter(Boolean);
  for (const [i, s] of all.entries()) {
    if (out) {
      // "Delete the last sentence": the one said before it was a sentence by itself.
      const back = takesBack(s) > 0 || (!!all[i + 1] && takesBack(all[i + 1]!) === 0);
      if (!back && /[\p{sc=Han}]。$/u.test(out) && out.length - since <= PAUSED) out = `${out.slice(0, -1)}，`;
      out += " ";
    }
    out += s;
    // Where the sentence that goes on began: behind the last stop that stands.
    const stop = Math.max(...["。", "！", "？", "!", "?"].map((c) => out.slice(0, -1).lastIndexOf(c)));
    if (stop + 1 > since) since = stop + 1;
  }
  return tidy(out);
}

const STOPS = "，。,.;；、！!？?…";
/** Sounds that are never a word of the sentence, wherever they stand. */
const SOUND = "嗯+(?![了哼]|一声)|呃+(?!逆)|\\b(?:um+|uh+m*|erm+)\\b(?!-)";
/** And those that are words elsewhere (金额, 好啊): only alone between two stops. */
const ALONE = "额+|啊+|诶+|欸+";
const HESITATION = new RegExp(`([${STOPS}]?)(\\s*)((?:(?:${SOUND})[${STOPS}\\s]*)+)`, "giu");
const STANDING = new RegExp(`(^|[${STOPS}])(\\s*)((?:(?:${ALONE})(?=[${STOPS}]|$)[${STOPS}\\s]*)+)`, "giu");
/** 啊 that only leads to "no": 在二楼啊，不对. */
const LEADS = /啊+(?=[，,、]?\s*(?:不对|说错了|错了))/gu;
/** Words said while looking for the next one: alone before a comma, with more behind them. */
const SEARCHING = new RegExp(`(^|[${STOPS}])(\\s*)(?:那个|就是说?|怎么说呢?|那什么)[，,、…]+\\s*(?=[^${STOPS}\\s])`, "gu");
const THEN = new RegExp(`(^|[${STOPS}])(\\s*)然后呢[，,？?…]+\\s*(?=[^${STOPS}\\s])`, "gu");
/** Begun twice: "然后，然后", and at the start of a clause "我我". */
const TWICE = /(然后|因为|所以|但是|如果|就是|这个|那个)(?:[，,、]?\s*\1)+/gu;
const STUTTER = new RegExp(`(^|[${STOPS}])(\\s*)(我|你|他|她|它)\\3+`, "gu");

/** What stands in place of a hesitation between `lead`, the stop before it, and the stops said with it. */
function closed(lead: string, space: string, gone: string, at: number, all: string): string {
  if (at === 0 && !lead) return "";
  const end = gone.match(/[。！!？?]|\.(?=\s|$)/u)?.[0] ?? "";
  const rest = all.slice(at + lead.length + space.length + gone.length);
  // A sentence that ended with it still ends; a comma before nothing is none.
  const stop = /[。！!？?.]/u.test(lead) ? lead : end || (rest ? lead : "");
  return stop + (rest && !wide(rest[0]) && (space || /\s$/u.test(gone)) ? " " : "");
}

/**
 * A text as it was meant: without "um", 嗯 and 呃, words said while looking for the next one, and words begun twice.
 * One that is nothing else stays: 嗯 alone is an answer.
 */
export function unfilled(text: string): string {
  const drop = (all: string, re: RegExp) => all.replace(re, (_, lead: string, space: string, gone: string, at: number) => closed(lead, space, gone, at, all));
  let out = drop(drop(text, HESITATION), STANDING).replace(LEADS, "");
  out = out.replace(SEARCHING, (m, lead: string, space: string, at: number) =>
    // An answer, or things listed: 哪个？那个，左边的; 这个，那个，都要.
    /[？?]/u.test(lead) || /[这那]个$/u.test(out.slice(0, at)) ? m : lead + space,
  );
  out = out.replace(THEN, "$1$2然后").replace(TWICE, "$1").replace(STUTTER, "$1$2$3");
  if (!/[\p{L}\p{N}]/u.test(out)) return text;
  return /^\s*\p{Lu}/u.test(text) && !/^\s*\p{Lu}/u.test(out) ? out.replace(/^\s*\p{Ll}/u, (c) => c.toUpperCase()) : out;
}
