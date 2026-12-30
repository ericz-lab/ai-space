/**
 * Shortening text by whole characters. `slice` counts UTF-16 units, so a cut can fall inside an emoji and leave half
 * of one, which shows as a broken character. Pure: the panel uses it too.
 */

let characters: Intl.Segmenter | undefined;

/** Longer than any character people write: what follows the limit further on does not matter. */
const LOOK = 64;

/** The start of `s`, at most `max` UTF-16 units, ending between two characters as people see them (a family emoji, a flag, a letter and its accent are one). */
export function cutText(s: string, max: number): string {
  if (s.length <= max) return s;
  if (max <= 0) return "";
  characters ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const at = characters.segment(s.slice(0, max + LOOK)).containing(max)?.index ?? 0;
  if (at > 0) return s.slice(0, at);
  // One character longer than the limit: only a surrogate pair is kept whole.
  return s.slice(0, /[\uD800-\uDBFF]/.test(s[max - 1]!) ? max - 1 : max);
}

/** `s` in at most `max` UTF-16 units, with an ellipsis when something was left out. */
export const clip = (s: string, max: number): string => (s.length > max ? `${cutText(s, Math.max(0, max - 1))}…` : s);
