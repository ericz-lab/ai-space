/**
 * Corrections a person speaks while dictating (docs/develop.md#spoken-corrections): "at 3, no, at 4" changes the 3.
 * Shared by the panel's message boxes and the desktop client's voice overlay; it has no DOM.
 *
 * A text is kept as it reads with the corrections made (`Doc.text`), which is what is sent. Each correction stays as a
 * `Mark`: the words it took out and the words that asked for it, so that a page can show them struck through, and the
 * person can have their own words back where they were.
 *
 * What is plain is found here (`correct`). What only might be a correction (`unsure`) a model is asked about; it names
 * the words it means and never writes the text, and words that are not in the text are not taken (`find`).
 */

/** `fix`: said again. `replace`: asked for by name. `delete`: taken back. `spell`: spelled out. `char`: which character it is. */
export const KINDS = ["fix", "replace", "delete", "spell", "char"] as const;
export type Kind = (typeof KINDS)[number];
/** A correction as words of the text: `said` asked for `old` to become `now`. */
export type Said = { kind: Kind; old: string; now: string; said: string };
/** `at`: where `now` stands in the text, or `old` while it is off. `asks`: the words that asked for it, and where they belong. */
export type Mark = { kind: Kind; on: boolean; at: number; old: string; now: string; asks: { at: number; said: string }[] };
export type Doc = { text: string; marks: Mark[] };

/** Where a correction is in a text: `old` at `at`, the words that asked for it from `from` to `to`. */
type Found = { kind: Kind; at: number; old: string; now: string; from: number; to: number };

/* ---------------------------------------------------------------- the marks */

const word = (m: Mark) => (m.on ? m.now : m.old);

/** `gone` characters at `at` become `put`, in the text and under every mark but `but`. Of two things at the same place the later mark's is behind. */
function splice(doc: Doc, at: number, gone: number, put: string, but = -1): Doc {
  const by = put.length - gone;
  const moved = (p: number, i: number) => (p > at || (p === at && i > but) ? Math.max(at, p + by) : p);
  return {
    text: doc.text.slice(0, at) + put + doc.text.slice(at + gone),
    marks: doc.marks.map((m, i) => (i === but ? m : { ...m, at: moved(m.at, i), asks: m.asks.map((a) => ({ ...a, at: moved(a.at, i) })) })),
  };
}

function apply(doc: Doc, f: Found): Doc {
  const said = doc.text.slice(f.from, f.to);
  const end = f.at + f.old.length;
  const last = doc.marks.length;
  // Corrected once more: the same mark, which still has the first words.
  const again = doc.marks.findIndex((m) => m.on && m.now !== "" && f.at >= m.at && end <= m.at + m.now.length);
  let next = splice(doc, f.from, said.length, "", last);
  next = splice(next, f.at, f.old.length, f.now, last);
  const ask = { at: f.from + f.now.length - f.old.length, said };
  if (again >= 0) {
    const was = doc.marks[again]!;
    const now = was.now.slice(0, f.at - was.at) + f.now + was.now.slice(end - was.at);
    const before = next.marks[again]!.asks.at(-1);
    const asks = before && before.at === ask.at ? [...next.marks[again]!.asks.slice(0, -1), { at: ask.at, said: before.said + said }] : [...next.marks[again]!.asks, ask];
    return { ...next, marks: next.marks.map((m, i) => (i === again ? { ...m, at: was.at, now, asks } : m)) };
  }
  // A mark inside words that are gone goes with them.
  const kept = next.marks.filter((_, i) => !(doc.marks[i]!.at >= f.at && doc.marks[i]!.at + word(doc.marks[i]!).length <= end && f.old !== ""));
  return { ...next, marks: [...kept, { kind: f.kind, on: true, at: f.at, old: f.old, now: f.now, asks: [ask] }] };
}

/** A correction the other way: the person's own words are back where they were, or the correction is made after all. */
export function toggle(doc: Doc, i: number): Doc {
  const m = doc.marks[i];
  if (!m) return doc;
  let next = doc;
  let at = m.at;
  const asks = m.asks.map((a) => ({ ...a }));
  /** A change of this mark's own, which its other places follow. */
  const change = (p: number, gone: number, put: string, own: number) => {
    next = splice(next, p, gone, put, i);
    const by = put.length - gone;
    if (own !== -1 && at > p) at += by;
    asks.forEach((a, k) => {
      if (k !== own && (a.at > p || (a.at === p && k > own))) a.at += by;
    });
  };
  for (const [k, a] of asks.entries()) change(a.at, m.on ? 0 : a.said.length, m.on ? a.said : "", k);
  change(at, word(m).length, m.on ? m.old : m.now, -1);
  return { ...next, marks: next.marks.map((x, k) => (k === i ? { ...m, on: !m.on, at, asks } : x)) };
}

/** All of them off: every word as it was said. */
export const asSaid = (doc: Doc): Doc => doc.marks.reduce((d, m, i) => (m.on ? toggle(d, i) : d), doc);

/** A text as a page draws it: what stands, and before a corrected word the one it took the place of. */
export type Piece = { text: string; mark?: number; struck?: boolean };
export function pieces(doc: Doc): Piece[] {
  const on = doc.marks.map((m, i) => ({ m, i })).filter(({ m }) => m.on).sort((a, b) => a.m.at - b.m.at || a.i - b.i);
  const out: Piece[] = [];
  let at = 0;
  for (const { m, i } of on) {
    if (m.at < at) continue;
    if (m.at > at) out.push({ text: doc.text.slice(at, m.at) });
    out.push({ text: m.old, mark: i, struck: true });
    if (m.now) out.push({ text: m.now, mark: i });
    at = m.at + m.now.length;
  }
  if (at < doc.text.length) out.push({ text: doc.text.slice(at) });
  return out;
}
export const shown = (doc: Doc) => pieces(doc).map((p) => p.text).join("");

/** A place in the text, in the text as it is shown; behind the struck words that stand there. */
export function toShown(doc: Doc, at: number): number {
  let left = at;
  let sum = 0;
  let struck = 0;
  for (const p of pieces(doc)) {
    if (p.struck) struck += p.text.length;
    else {
      if (left < p.text.length) return sum + struck + left;
      left -= p.text.length;
      sum += p.text.length;
      if (left === 0 && at === doc.text.length && sum === doc.text.length) return sum + struck;
    }
  }
  return sum + struck;
}
/** And back; any place among struck words is the one behind them. */
export function toText(doc: Doc, at: number): number {
  let sum = 0;
  let left = at;
  for (const p of pieces(doc)) {
    const n = Math.min(left, p.text.length);
    if (!p.struck) sum += n;
    left -= n;
    if (left <= 0) break;
  }
  return sum;
}

/** The person wrote: the text is `next`, the caret behind the change. Marks move with their words; one that is written into is settled. */
export function typed(doc: Doc, next: string, caret: number): Doc {
  const { a, b, put } = changeOf(doc.text, next, caret);
  const clear = (from: number, to: number) => (from === to ? !(a < from && b > from) : b <= from || a >= to);
  const marks = doc.marks
    .filter((m) => clear(m.at, m.at + word(m).length) && (m.on || m.asks.every((x) => clear(x.at, x.at + x.said.length))))
    .map((m) => {
      const moved = (p: number) => (p >= b && !(p === b && a === b) ? p + put.length - (b - a) : p === b && a === b ? p + put.length : Math.min(p, a));
      return { ...m, at: moved(m.at), asks: m.asks.map((x) => ({ ...x, at: m.on && x.at === a && a === b && a === doc.text.length ? x.at : moved(x.at) })) };
    });
  return { text: next, marks };
}

/** The person wrote in the text as it is shown. Struck words that are written into go: that correction stands. */
export function typedShown(doc: Doc, next: string, caret: number): { doc: Doc; caret: number } {
  const was = shown(doc);
  const { a, b, put } = changeOf(was, next, caret);
  let at = 0;
  const gone = new Set<number>();
  for (const p of pieces(doc)) {
    if (p.struck && a < at + p.text.length && b > at) gone.add(p.mark!);
    at += p.text.length;
  }
  const from = toText(doc, a);
  const to = toText(doc, b);
  const text = doc.text.slice(0, from) + put + doc.text.slice(to);
  const left = { ...doc, marks: doc.marks.filter((_, i) => !gone.has(i)) };
  return { doc: text === doc.text ? left : typed(left, text, from + put.length), caret: from + put.length };
}

function changeOf(was: string, next: string, caret: number): { a: number; b: number; put: string } {
  const most = Math.min(next.length - caret, was.length);
  let same = 0;
  while (same < most && next[next.length - 1 - same] === was[was.length - 1 - same]) same++;
  let a = 0;
  while (a < Math.min(next.length, was.length) - same && next[a] === was[a]) a++;
  return { a, b: was.length - same, put: next.slice(a, next.length - same) };
}

/* ---------------------------------------------------------------- what is plain */

const STOP = "，。,;；、！!？?…\\n";
const END = new RegExp(`[${STOP}]|\\.(?=\\s|$)|$`, "g");
/** Where the clause that `at` is in ends. */
function clauseEnd(text: string, at: number): number {
  END.lastIndex = at;
  return END.exec(text)?.index ?? text.length;
}
/** What may follow a correction without being part of it. */
const FILLER = /(?:才对|吧|啊|呀|哈|哦|呢|please)$/iu;
const bare = (s: string) => s.replace(FILLER, "").trimEnd();

/** "no" as a clause of its own: what follows is said instead of something before it. */
const AGAIN = new RegExp(
  `(?:^|[${STOP}]|\\.(?=\\s))[${STOP}.\\s]*(?:啊|哦|噢|呃|额|嗯|诶|欸|oh|uh|um)?[${STOP}\\s]*` +
    "(?:(?:不对不对|不对|我?说错了|错了|口误|更正一下|更正|纠正一下|不是不是|不是)(?=[，,、。.！!\\s]|是|应该|改|\\d|[一二三四五六七八九十两])|(?:no no|no|wait|sorry|correction|actually|i mean|make that|or rather)(?=[\\s,.]))" +
    `[${STOP}.\\s]*(?:(?:no|sorry|wait|actually|i mean|make that)[\\s,]+)?(?:应该是|应该|我是说|是|改成|改为|换成|it's |it is |make it )?\\s*`,
  "giu",
);

/** A number, in digits or in characters; the day of "周三" is none. */
const N = "(?:\\d+|[零〇一二两三四五六七八九十百千万]+)";
const PART = "(?:凌晨|早上|上午|中午|下午|傍晚|晚上)";
const DAY = `(?:大后天|后天|明天|今天|昨天|前天|(?:下下|下|上|这|本)?个?(?:周|星期|礼拜)[一二三四五六日天]|(?:${N}月)?${N}[号日])`;
const HOUR = `(?:${N}(?:点(?:钟|半|整|[一二三]刻|${N}分?)?|[:：]\\d\\d))`;
/** A day, a part of it and an hour, as many of them as are said: one of the three stands for its own kind. */
const WHEN = new RegExp(`(?<day>${DAY})?\\s*(?<part>${PART})?\\s*(?<hour>${HOUR})?`, "gu");
const WHEN_PARTS = ["day", "part", "hour"] as const;
/** Words of a kind: one said after "no" stands for the last of its kind before. */
const KNOWN: RegExp[] = [
  /\d{1,2}(?:[:.]\d\d)?\s*(?:a\.?m\.?|p\.?m\.?|o'clock)/giu,
  /\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/giu,
  /\b(?:today|tomorrow|yesterday)\b/giu,
];
const COUNT = new RegExp(`(${N}(?:\\.\\d+)?)\\s*(%|[\\p{sc=Han}]|[a-z]+)?`, "giu");
/** How far back the words that are corrected may be. */
const BACK = 80;

const matches = (re: RegExp, text: string) => [...text.matchAll(re)].map((m) => ({ at: m.index, text: m[0], groups: m }));
const startsWith = (re: RegExp, text: string) => matches(re, text).find((m) => m.at === 0);

type When = { at: number; text: string; parts: Partial<Record<(typeof WHEN_PARTS)[number], { at: number; text: string }>> };
/** The times in a text, each with its parts where they stand. */
function times(text: string): When[] {
  return matches(WHEN, text).filter((m) => m.text.trim()).map((m) => {
    const parts: When["parts"] = {};
    let at = m.at;
    for (const k of WHEN_PARTS) {
      const said = m.groups.groups?.[k];
      if (!said) continue;
      at = text.indexOf(said, at);
      parts[k] = { at, text: said };
      at += said.length;
    }
    return { at: m.at, text: m.text.trimEnd(), parts };
  });
}
/** A time said at the start of `clause`, for the last one before that has the same parts: only the parts that differ. `all`: the whole of it. */
function time(past: string, clause: string): { at: number; old: string; now: string; all: string } | null {
  const now = times(clause).find((w) => w.at === 0);
  if (!now) return null;
  const said = WHEN_PARTS.filter((k) => now.parts[k]);
  const old = times(past).findLast((w) => said.some((k) => w.parts[k]));
  if (!old) return null;
  let keys = WHEN_PARTS.slice(WHEN_PARTS.indexOf(said[0]!), WHEN_PARTS.indexOf(said.at(-1)!) + 1);
  // "Friday at 4" says nothing of the afternoon that was said before.
  if (keys.some((k) => old.parts[k] && !now.parts[k])) return null;
  const same = (k: (typeof WHEN_PARTS)[number]) => old.parts[k]?.text === now.parts[k]?.text;
  while (keys.length && same(keys[0]!)) keys = keys.slice(1);
  while (keys.length && same(keys.at(-1)!)) keys = keys.slice(0, -1);
  const span = (w: When, text: string) => {
    const has = keys.flatMap((k) => w.parts[k] ?? []);
    return has.length ? { at: has[0]!.at, text: text.slice(has[0]!.at, has.at(-1)!.at + has.at(-1)!.text.length) } : null;
  };
  const a = span(old, past);
  const b = span(now, clause);
  return a && b ? { at: a.at, old: a.text, now: b.text, all: now.text } : null;
}

type Token = { text: string; at: number; to: number };
const TOKEN = /[\p{sc=Han}]|(?:(?!\p{sc=Han})[\p{L}\p{M}\p{N}])+(?:['’.-](?:(?!\p{sc=Han})[\p{L}\p{M}\p{N}])+)*/gu;
const tokens = (text: string): Token[] => matches(TOKEN, text).map((m) => ({ text: m.text.toLowerCase(), at: m.at, to: m.at + m.text.length }));

/** The words said after a "no", against those before it. Null when it is not plain which of them they stand for. */
function instead(text: string, before: number, start: number): { at: number; old: string; now: string; to: number } | null {
  const stop = clauseEnd(text, start);
  const clause = bare(text.slice(start, stop));
  if (!clause) return null;
  const from = Math.max(0, before - BACK);
  const past = text.slice(from, before);
  const to = start + clause.length;
  const rest = (old: { at: number; text: string }, now: string) => {
    const more = clause.slice(now.length).trim();
    const behind = past.slice(old.at + old.text.length).trimStart();
    return !more || behind.startsWith(more);
  };
  for (const re of KNOWN) {
    const now = startsWith(re, clause);
    const old = now && matches(re, past).at(-1);
    if (old && old.text !== now.text && rest(old, now.text)) return { at: from + old.at, old: old.text, now: now.text, to };
  }
  const when = time(past, clause);
  if (when && rest({ at: when.at, text: when.old }, when.all)) return { at: from + when.at, old: when.old, now: when.now, to };
  const count = startsWith(COUNT, clause);
  if (count) {
    const [, number, unit] = count.groups;
    const all = matches(COUNT, past).filter((m) => !/(?:周|星期|礼拜)$/u.test(past.slice(0, m.at))); // the five of "week five", Friday, counts nothing
    const same = unit ? all.filter((m) => m.groups[2]?.toLowerCase() === unit.toLowerCase()) : all.length === 1 ? all : [];
    const old = same.at(-1);
    if (old && old.groups[1] !== number) {
      const was = unit ? old.text : old.groups[1]!;
      if (rest({ at: old.at, text: was }, count.text.trim())) return { at: from + old.at, old: was, now: count.text.trim(), to };
    }
  }
  return align(text, from, before, start, clause);
}

const NUMBER = /^(?:\d+|[零〇一二两三四五六七八九十百])$/u;

/** The clause begins with words that were said before: what follows them there is what it changes ("to Rome, no, to Milan"). */
function align(text: string, from: number, before: number, start: number, clause: string): { at: number; old: string; now: string; to: number } | null {
  const now = tokens(clause);
  const past = tokens(text.slice(from, before));
  if (now.length < 2) return null;
  let best = { at: -1, n: 0 };
  for (let i = past.length - 1; i >= 0; i--) {
    let n = 0;
    while (n < now.length && past[i + n]?.text === now[n]!.text) n++;
    if (n > best.n) best = { at: i, n };
  }
  if (!best.n || best.n === now.length) return null;
  const mine = now.slice(best.n);
  const clauseTo = clauseEnd(text, from + past[best.at]!.at) - from;
  const old = past.slice(best.at + best.n).filter((t) => t.to <= clauseTo);
  let tail = 0;
  while (tail < Math.min(mine.length, old.length) - 1 && mine[mine.length - 1 - tail]!.text === old[old.length - 1 - tail]!.text) tail++;
  const a = old.slice(0, old.length - tail);
  const b = mine.slice(0, mine.length - tail);
  if (!a.length || !b.length || a.length > 8 || (a.length !== b.length && !(best.n > 1 && tail > 0))) return null;
  // One character says little: the word it is in, as far as both have it.
  const one = a.length === 1 && b.length === 1;
  const numbers = one && NUMBER.test(a[0]!.text) && NUMBER.test(b[0]!.text);
  const wide = one && !numbers && /\p{sc=Han}/u.test(a[0]!.text + b[0]!.text);
  const first = wide ? past[best.at + best.n - 1]! : a[0]!;
  const begin = wide ? now[best.n - 1]! : b[0]!;
  // A number with what it counts.
  const unit = numbers && tail > 0 && /\p{sc=Han}/u.test(mine[b.length]!.text) ? 1 : 0;
  return { at: from + first.at, old: text.slice(from + first.at, from + a.at(-1)!.to + unit), now: clause.slice(begin.at, b.at(-1)!.to + unit), to: start + clause.length };
}

const LINES = {
  /** The last part of the sentence, up to the comma before it. */
  part: new RegExp(`(?:^|[${STOP}])\\s*(?:算了[，,、\\s]*)?(?:(?:后|最后|刚才那?|刚刚那?|上|前|这)半?(?:一)?半句话?)(?:都)?(?:不要了?|删掉|删了|去掉|不算)了?(?=[${STOP}.]|$)`, "giu"),
  /** The whole sentence before. */
  sentence: new RegExp(`(?:^|[${STOP}]|\\.(?=\\s))\\s*(?:(?:算了[，,、\\s]*)?(?:最后|刚才|刚刚|上|前|前面|这|那)+(?:说的)?(?:那|这)?(?:一)?句话?(?:都)?(?:不要了?|删掉|删了|去掉|不算)了?|(?:scratch|strike|delete) that)(?=[${STOP}.]|$)`, "giu"),
};
const SENTENCE = /[。！!？?\n]|\.(?=\s)/gu;

/** "Not that": the words before it are taken back. */
function takenBack(text: string, from: number): Found | null {
  const found = (["part", "sentence"] as const).flatMap((what) => matches(LINES[what], text).map((m) => ({ ...m, what }))).filter((m) => m.at + 1 >= from && m.at > 0).sort((a, b) => a.at - b.at)[0];
  if (!found) return null;
  const before = text.slice(0, found.at);
  const ends = found.what === "part" ? matches(new RegExp(`[${STOP}]`, "gu"), before) : matches(SENTENCE, before);
  const last = ends.at(-1);
  // A comma goes with the part behind it; a full stop stays with its sentence.
  const at = !last ? 0 : found.what === "part" && !/[。！!？?\n]/u.test(last.text) ? last.at : last.at + last.text.length;
  const old = before.slice(at);
  const lead = old.length - old.trimStart().length;
  if (!old.trim()) return null;
  return { kind: "delete", at: at + lead, old: old.slice(lead), now: "", from: found.at, to: found.at + found.text.length };
}

const LETTER = "[A-Za-z](?![A-Za-z])";
const ASKS = "(?:(?:是|就是|应该是|拼写是|拼作|拼成|拼出来是|写作|spelled|spelled as|that's)\\s*)";
const JOIN = "\\s*(?:空格|横杠|减号|连字符)\\s*";
const SPELLED = [
  new RegExp(`(?:^|[${STOP}\\s])[${STOP}\\s]*${ASKS}?[，,：:\\s]*(${LETTER}(?:(?:[\\s,，、.·-]*|${JOIN})${LETTER}){2,})(?:\\s*(?:这样拼|这么拼))?`, "giu"),
  // Recognizers run letters together: "AI 空格 SPACE". Only where a word says that they are letters.
  new RegExp(`(?:^|[${STOP}\\s])[${STOP}\\s]*${ASKS}?[，,：:\\s]*([A-Za-z]+(?:[\\s,，、.·-]+[A-Za-z]+)*${JOIN}[A-Za-z]+(?:(?:[\\s,，、.·-]+|${JOIN})[A-Za-z]+)*)`, "giu"),
  new RegExp(`(?:^|[${STOP}\\s])[${STOP}\\s]*(?:拼写是|拼作|拼成|拼出来是|spelled|spelled as)\\s*[，,：:\\s]*([A-Za-z]+(?:[\\s-]+[A-Za-z]+)*)(?=[${STOP}.\\s]|$)`, "giu"),
];

/** How many letters differ. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++) next.push(Math.min(row[j + 1]! + 1, next[j]! + 1, row[j]! + (a[i] === b[j] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}
const letters = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Letters one by one after a word that sounds like them. */
function spelled(text: string, from: number): Found | null {
  const all = SPELLED.flatMap((re) => matches(re, text)).sort((a, b) => a.at - b.at || b.text.length - a.text.length);
  for (const m of all) {
    if (m.at + 1 < from) continue;
    let now = m.groups[1]!.trim().split(/(\s*(?:空格|横杠|减号|连字符)\s*)/u).map((x, i) => (i % 2 ? (x.includes("空格") ? " " : "-") : x.replace(/[\s,，、.·-]+/gu, ""))).join("");
    const before = text.slice(0, m.at);
    const words = matches(/[A-Za-z][A-Za-z0-9]*/g, before.slice(-BACK)).slice(-4);
    const base = Math.max(0, before.length - BACK);
    let best: { at: number; old: string; d: number } | null = null;
    for (let i = 0; i < words.length; i++) {
      for (let j = i; j < words.length; j++) {
        const at = base + words[i]!.at;
        const old = text.slice(at, base + words[j]!.at + words[j]!.text.length);
        if (/[^A-Za-z0-9 -]/.test(old)) break;
        const d = distance(letters(old), letters(now));
        if (!best || d <= best.d) best = { at, old, d };
      }
    }
    if (!best || best.d > Math.max(1, Math.floor(letters(now).length * 0.45))) continue;
    let to = m.at + m.text.length;
    // Often the word is said once more behind its letters.
    const more = text.slice(to).match(/^[\s,，]*([A-Za-z][A-Za-z0-9]*(?: [A-Za-z][A-Za-z0-9]*)?)(?=[^A-Za-z0-9]|$)/)?.[0];
    if (more && [letters(best.old), letters(now)].includes(letters(more))) to += more.length;
    // It was written right already: the letters are only said, not meant to be read.
    if (best.d === 0) return { kind: "delete", at: m.at, old: text.slice(m.at, to), now: "", from: to, to };
    // Letters are often written as capitals; the word they spell is none for that.
    if (now.length > 4 && now === now.toUpperCase() && best.old !== best.old.toUpperCase()) now = now.toLowerCase();
    return { kind: "spell", at: best.at, old: best.old, now, from: m.at, to };
  }
  return null;
}

/** "Change the 3 o'clock I said to 4": only what points back at the words, since "change X to Y" is also what people ask an agent to do. */
const NAMED = new RegExp(`(?:^|[${STOP}])[${STOP}\\s]*把(?:前面|刚才|刚刚|上面|之前)(?:我?说的|写的|那个|的)*([^${STOP}]{1,24}?)(?:改成|改为|换成|替换成)([^${STOP}]{1,24})`, "gu");
const NOT_BUT = new RegExp(`(?:^|[${STOP}])[${STOP}\\s]*不是([^${STOP}]{1,16})[，,、\\s]*(?:而是|是|应该是)([^${STOP}]{1,16})`, "gu");
function named(text: string, from: number): Found | null {
  const all = [...matches(NAMED, text).map((m) => ({ ...m, sure: true })), ...matches(NOT_BUT, text).map((m) => ({ ...m, sure: false }))].filter((m) => m.at + 1 >= from).sort((a, b) => a.at - b.at);
  for (const m of all) {
    const old = m.groups[1]!.trim();
    const now = bare(m.groups[2]!);
    const at = text.lastIndexOf(old, m.at - old.length);
    if (!old || !now || old === now || at < 0 || at + old.length > m.at) continue;
    // The very word said before, and one about as long for it.
    const alike = old.length > 1 && now.length <= old.length + 2;
    if (m.sure || alike) return { kind: "replace", at, old, now, from: m.at, to: m.at + m.text.length - (m.groups[2]!.length - now.length) };
  }
  return null;
}

function again(text: string, from: number): Found | null {
  for (const m of matches(AGAIN, text)) {
    const at = m.at;
    if (at + 1 < from || at === 0) continue;
    const r = instead(text, at, at + m.text.length);
    if (r) return { kind: "fix", at: r.at, old: r.old, now: r.now, from: at, to: r.to };
  }
  return null;
}

/* ---------------------------------------------------------------- finding them */

/** A correction that was named by its words, from `from` on. Null unless each of them is in the text, and what it puts there was said. */
export function find(text: string, s: Said, from = 0): Found | null {
  const start = text.indexOf(s.said, from);
  if (start < 0 || !s.said.trim() || !s.old.trim() || s.old === s.now || s.now.length > 80) return null;
  const at = text.lastIndexOf(s.old, start - s.old.length);
  if (at < 0 || at + s.old.length > start) return null;
  const flat = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const said = flat(s.said);
  const grounded = s.kind === "delete" ? s.now === "" : s.kind === "char" ? [...flat(s.now)].every((c) => said.includes(c) || s.old.includes(c)) : said.includes(flat(s.now));
  if (!grounded || (s.kind !== "delete" && !flat(s.now))) return null;
  return { kind: s.kind, at, old: s.old, now: s.now, from: start, to: start + s.said.length };
}

/** The marks around the words that asked go with them, so that what is left reads on. */
function tidy(text: string, f: Found): Found {
  const lead = new RegExp(`[${STOP}.\\s]*$`, "u").exec(text.slice(f.at + f.old.length, f.from))?.[0].length ?? 0;
  let from = f.from - lead;
  const open = new RegExp(`^[${STOP}.\\s]*`, "u").exec(text.slice(from, f.to))![0];
  // Nothing behind it: the sentence before keeps the stop it had.
  const stop = open.match(/^\s*[。！!？?.]/u)?.[0];
  if (f.to >= text.length && stop && f.kind !== "delete") from += stop.length;
  // A whole sentence that is gone leaves no stop of its own.
  const whole = f.kind === "delete" && new RegExp("(?:^|[。！!？?\\n.])\\s*$", "u").test(text.slice(0, f.at));
  const close = whole ? new RegExp(`^[${STOP}.]?\\s*`, "u").exec(text.slice(f.to))![0].length : 0;
  return { ...f, from, to: f.to + close };
}

/** The words that ask for it, or that only go, are some the person has back. */
const isOwn = (doc: Doc, f: Found) =>
  doc.marks.some((m) => !m.on && (m.asks.some((a) => f.from < a.at + a.said.length && f.to > a.at) || (f.from === f.to && f.at < m.at + m.old.length && f.at + f.old.length > m.at)));

/**
 * A text with the corrections said in it made. `from`: only what is asked for from here on, which is the part that was
 * spoken. `named`: those a model found. `live`: more is being said, so the last words may still change: one thing said
 * instead of another is made at once and grows with them; to take words back, or spell one, they must be over.
 */
export function correct(doc: Doc, from = 0, named_: Said[] = [], live = false): Doc {
  let now = doc;
  let at = from;
  for (let n = 0; n < 40; n++) {
    const text = now.text;
    const inOwn = (f: Found) => isOwn(now, f);
    const all = [named(text, at), takenBack(text, at), again(text, at), spelled(text, at), ...named_.map((s) => find(text, s, at))].filter((f): f is Found => !!f);
    const open = all.map((f) => tidy(text, f)).filter((f) => !live || f.kind === "fix" || /[\p{L}\p{N}]/u.test(text.slice(f.to))).sort((a, b) => a.from - b.from || b.to - a.to);
    const next = open.find((f) => !inOwn(f));
    if (!next) {
      // What the person took their words back from stays theirs: on behind it.
      const own = open[0];
      if (!own) return now;
      at = own.to;
      continue;
    }
    now = apply(now, next);
    at = next.from + next.now.length - next.old.length;
  }
  return now;
}

/** One correction that was named later, when the person may have written since. */
export const correctNamed = (doc: Doc, said: Said[]): Doc =>
  said.reduce((d, s) => {
    const f = find(d.text, s);
    return f && !isOwn(d, f) ? apply(d, tidy(d.text, f)) : d;
  }, doc);

const HINTS = [
  /不对|说错|错了|口误|更正|纠正|应该是|我是说/u,
  /不是[^，。,.]{1,16}[，,]?\s*(?:而是|是)/u,
  /(?:改成|改为|换成|替换成)/u,
  /(?:算了|不要了?|删掉|删了|去掉|不算)(?=[，。,.！!\s]|$)/u,
  /拼写|拼作|拼成|字母/u,
  new RegExp(`(?:^|[^A-Za-z])${LETTER}(?:[\\s,，、.·-]+${LETTER}){2,}`, "u"),
  // "the Wei of Weida": which character it is.
  /([\p{sc=Han}])[\p{sc=Han}]?的\1|[\p{sc=Han}]([\p{sc=Han}])的\2/u,
  /弓长张|立早章|木子李|双木林|口天吴|耳东陈|草头黄|三横王|言午许|人可何|古月胡/u,
  /(?:^|[\s,.])(?:no|sorry|actually|i mean|scratch that|strike that|never ?mind|correction|make that|spelled|instead)(?=[\s,.]|$)/iu,
];
/** Whether the spoken part may still hold a correction that is not made: worth a question to a model. */
export function unsure(doc: Doc, from = 0): boolean {
  let text = doc.text;
  // What the person has back as they said it is no question.
  for (const m of doc.marks) if (!m.on) for (const a of [...m.asks, ...(m.asks.some((x) => x.said) ? [] : [{ at: m.at, said: m.old }])]) text = text.slice(0, a.at) + " ".repeat(a.said.length) + text.slice(a.at + a.said.length);
  const spoken = text.slice(from);
  return spoken.trim().length > 3 && HINTS.some((h) => h.test(spoken));
}
