import type { Terminal } from "@xterm/xterm";

/**
 * How many cells a character takes in the web terminals. xterm's own table is Unicode 6's, where an emoji
 * takes one: a program that counts two (all of them do by now) then has the rest of its line, its borders
 * and its cursor one cell off. This follows the browser's Unicode for emoji, and counts what a reader
 * sees as one picture (a family, a flag, a skin tone, ⚠️ with its variation selector) as one of two
 * cells, as the agents' CLIs and the newer terminals do. xterm's addons for this either know no emoji
 * after 2019 and count a family as six, or need its next major version.
 */

/** East Asian Wide and Fullwidth, without the emoji. */
const WIDE = /[\u1100-\u115f\u2329\u232a\u2630-\u2637\u268a-\u268f\u2e80-\u303e\u3041-\u3247\u3250-\ua4c6\ua960-\ua97c\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6b\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18df2}\u{1aff0}-\u{1b2fb}\u{1d300}-\u{1d376}\u{1f200}-\u{1f265}\u{20000}-\u{3fffd}]/u;
/** What goes onto the character before it: marks, format characters, the later parts of a Hangul syllable. */
const MARK = /[\p{Mn}\p{Me}\p{Cf}\u1160-\u11ff\ud7b0-\ud7ff]/u;

type Width = 0 | 1 | 2;
/** What the next character has to know of the one before it. */
const PLAIN = 0;
/** It can be an emoji: a variation selector or a skin tone may follow. */
const EMOJI = 1;
/** An emoji that is joined to the next. */
const JOINED = 2;
/** The first half of a flag. */
const FLAG = 3;

const known = new Map<number, { width: Width; kind: number }>();
function look(cp: number): { width: Width; kind: number } {
  let it = known.get(cp);
  if (!it) {
    const ch = String.fromCodePoint(cp);
    const flag = /\p{Regional_Indicator}/u.test(ch);
    const width = cp < 0x20 || (cp >= 0x7f && cp < 0xa0) || MARK.test(ch) ? 0 : !flag && (/\p{Emoji_Presentation}/u.test(ch) || WIDE.test(ch)) ? 2 : 1;
    it = { width, kind: flag ? FLAG : /\p{Emoji}/u.test(ch) ? EMOJI : PLAIN };
    known.set(cp, it);
  }
  return it;
}

/** xterm's own packing of a character's properties (its UnicodeService): the kind, the width, whether it joins the one before. */
const pack = (kind: number, width: number, joins: boolean) => (kind << 3) | (width << 1) | (joins ? 1 : 0);

export const cellWidths = {
  version: "space",
  wcwidth: (cp: number): Width => look(cp).width,
  charProperties(cp: number, before: number): number {
    const { width, kind } = look(cp);
    const had = (before >> 1) & 3;
    const was = before >> 3;
    if (!had) return pack(kind, width, false);
    if (cp === 0xfe0f && was === EMOJI) return pack(EMOJI, 2, true);
    if (cp === 0x200d) return pack(was === EMOJI ? JOINED : was, had, true);
    if (width === 0) return pack(was, had, true);
    if (was === JOINED && kind === EMOJI) return pack(EMOJI, 2, true);
    if (was === EMOJI && cp >= 0x1f3fb && cp <= 0x1f3ff) return pack(EMOJI, 2, true);
    if (was === FLAG && kind === FLAG) return pack(PLAIN, 2, true);
    return pack(kind, width, false);
  },
};

/** Needs `allowProposedApi`, which xterm asks for before it takes widths from outside. */
export function takeCellWidths(term: Terminal): void {
  term.unicode.register(cellWidths);
  term.unicode.activeVersion = cellWidths.version;
}
