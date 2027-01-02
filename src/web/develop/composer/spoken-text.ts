/**
 * What a box shows while something is being said into it (docs/develop.md#voice). A recognizer sends everything
 * it has heard each time, and revises its earlier words; the person writes in between. So the text has two parts:
 *
 * - `own`: up to the last place the person changed. It stands as they left it, whatever the recognizer thinks of later.
 * - the rest: still the recognizer's, revised with every result.
 *
 * A new result is lined up word by word with the one the person wrote into, to find where the rest begins in it.
 * Where that is not clear, words are shown twice rather than left out.
 */

type Word = { word: string; start: number; end: number };
/** A word, or one character where a script writes no spaces. Punctuation is none: recognizers change it the most. */
const WORD = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]|(?:(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])[\p{L}\p{M}\p{N}])+(?:['’.](?:(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])[\p{L}\p{M}\p{N}])+)*/gu;
const wordsOf = (text: string): Word[] => [...text.matchAll(WORD)].map((m) => ({ word: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length }));

/** The edits from all of `a` to each beginning of `b`; `free`: `b` may begin anywhere. */
function distances(a: string[], b: string[], free = false): number[] {
  let row = Array.from({ length: b.length + 1 }, (_, j) => (free ? 0 : j));
  a.forEach((x, i) => {
    const next = [i + 1];
    b.forEach((y, j) => next.push(Math.min(row[j + 1]! + 1, next[j]! + 1, row[j]! + (x === y ? 0 : 1))));
    row = next;
  });
  return row;
}
/** How many words of `now` stand for the first `taken` of `heard`, of which `now` is a longer or a revised version. */
function lineUp(heard: string[], taken: number, now: string[]): number {
  if (heard.slice(0, taken).every((w, i) => w === now[i])) return taken;
  const before = distances(heard.slice(0, taken), now);
  const after = distances(heard.slice(taken).reverse(), [...now].reverse(), true).reverse();
  const costs = before.map((c, j) => c + after[j]!);
  // The first of equals: a word that may be new is added.
  return costs.indexOf(Math.min(...costs));
}

export class SpokenText {
  private rest = "";
  /** The recognizer's part of `rest`, without what joins it to `own`. */
  private live = 0;
  /** The last result, the one the person last wrote into, and how many of its words `own` stands for. */
  private now = "";
  private heard: string[] = [];
  private taken = 0;

  constructor(private own: string) {}

  get text() {
    return this.own + this.rest;
  }

  /** How much of the text is the person's, and not the recognizer's to revise. */
  get settled() {
    return this.own.length;
  }
  /** All of it as it stands is the person's from now on. */
  keep() {
    this.heard = wordsOf(this.now).map((w) => w.word);
    this.taken = this.heard.length;
    this.own = this.text;
    this.rest = "";
    this.live = 0;
  }

  /** Everything heard so far, as the recognizer has it now. */
  hear(now: string) {
    this.now = now;
    const words = wordsOf(now);
    const at = lineUp(this.heard, this.taken, words.map((w) => w.word));
    const first = words[at];
    this.live = first ? now.length - first.start : 0;
    this.rest = first ? this.join(now.slice(at ? words[at - 1]!.end : 0, first.start), now[first.start]!) + now.slice(first.start) : "";
  }
  /** What goes between `own` and the next word heard, which has `gap` before it. */
  private join(gap: string, next: string): string {
    // Written before a word still being heard: what is between them is written too.
    if (this.taken < this.heard.length) return "";
    if (!this.own || /\s$/.test(this.own)) return gap.replace(/^[\s,.;:!?、，。；：！？…]+/, "");
    if (!this.taken) return ` ${gap.trimStart()}`;
    const kept = /\p{P}$/u.test(this.own) ? gap.replace(/^[,.;:!?、，。；：！？…]+/, "") : gap;
    return kept || (/[!-~]$/.test(this.own) && /[!-~]/.test(next) ? " " : "");
  }

  /** The person made it `next`, the caret behind what they changed. */
  edit(next: string, caret: number) {
    const was = this.text;
    if (next === was) return;
    // What is unchanged behind the caret is still the recognizer's, from the next whole word on.
    const most = Math.min(this.live, next.length - caret, next.length);
    let same = 0;
    while (same < most && next[next.length - 1 - same] === was[was.length - 1 - same]) same++;
    const words = wordsOf(this.now);
    const at = words.findIndex((w) => w.start >= this.now.length - same);
    this.heard = words.map((w) => w.word);
    this.taken = at < 0 ? words.length : at;
    this.live = at < 0 ? 0 : this.now.length - words[at]!.start;
    this.own = next.slice(0, next.length - this.live);
    this.rest = next.slice(this.own.length);
  }
}
