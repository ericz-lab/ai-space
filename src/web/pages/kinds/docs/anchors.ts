/**
 * What a comment on a document is on, and finding it again in another version. A comment is an
 * item anchor: `key` is `<tab>:<block address>` (markdown.ts), `data` keeps the block's text, its
 * heading path and the quoted words, so a block that moved (or whose heading was renamed) is found
 * by its text, and a quote by its words. Pure: no DOM.
 */
import type { MdBlock } from "../../../../space/pages/kinds/docs/markdown.ts";
import type { Chip } from "../../types.ts";

export type TabModel = { id: string; title: string; file: string; blocks: MdBlock[] };
/** Where an anchor is in a version: the tab and block; `quote` false when only its block was found. */
export type Found = { tab: string; addr: string; quote: boolean };

export const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const TEXT = 400;
const QUOTE = 300;
/** A quote as it stands in the text: one that `chipOf` cut ends with an ellipsis of its own. */
export const wholeWords = (quote: string) => (quote.length === QUOTE && quote.endsWith("…") ? quote.slice(0, -1) : quote);

const NOUN: Record<MdBlock["type"], string> = { heading: "heading", paragraph: "paragraph", item: "list item", cell: "table cell", code: "code block", footnote: "footnote" };

/** Which occurrence of `q` in `text` starts at `at` or is the last before it (0 for the first; to tell repeated words apart). */
export function nthAt(text: string, q: string, at: number): number {
  let n = 0;
  for (let k = text.indexOf(q); k >= 0 && k <= at; k = text.indexOf(q, k + 1)) n++;
  return Math.max(0, n - 1);
}

/** The anchor of a block of a tab, or of words in it (`quote`, its `nth` occurrence), at x/y (fractions of its box). */
export function chipOf(tab: TabModel, b: MdBlock, opts: { quote?: string; nth?: number; x?: number; y?: number } = {}): Chip {
  const text = norm(b.text);
  const quote = opts.quote ? cut(norm(opts.quote), QUOTE) : undefined;
  const where = b.path.length ? `, under "${b.path.map((p) => cut(p, 80)).join(" › ")}"` : "";
  const head = `Tab "${tab.title}" (file ${tab.file})${where}.`;
  let what: string;
  if (b.type === "heading") what = `The heading (level ${b.level ?? 1}) "${cut(text, 200)}".`;
  else if (b.type === "cell" && b.cell) {
    const col = b.cell.header ? `column "${cut(b.cell.header, 60)}"` : `column ${b.cell.col}`;
    const row = b.cell.row === 0 ? "the header row" : `row ${b.cell.row}${b.cell.rowLabel ? ` ("${cut(b.cell.rowLabel, 60)}")` : ""}`;
    what = `The table cell in ${row}, ${col}: "${cut(text, 300)}"`;
  } else if (b.type === "code") what = `The code block${b.lang ? ` (${b.lang})` : ""}:\n${cut(b.text, 600)}`;
  else if (b.type === "footnote") what = `The footnote ${b.addr.replace(/^fn\//, "[^")}]: "${cut(text, 600)}"`;
  else what = `The ${NOUN[b.type]}: "${cut(text, 600)}"`;
  const detail = quote ? `${head}\nThe words "${quote}" in it. ${what}` : `${head}\n${what}`;

  let label: string;
  if (quote) label = `“${cut(quote, 40)}”`;
  else if (b.type === "heading") label = `# ${cut(text, 40)}`;
  else if (b.type === "code") label = `${b.lang || "code"}: ${cut(norm(b.text.split("\n").find((l) => l.trim()) ?? ""), 32)}`;
  else if (b.type === "cell") label = `${b.cell?.header ? `${cut(b.cell.header, 16)} · ` : ""}“${cut(text, 28)}”`;
  else label = `“${cut(text, 40)}”`;

  const data: Record<string, unknown> = { tab: tab.id, addr: b.addr, type: b.type, text: text.slice(0, TEXT), path: b.path.slice(-4).map((p) => cut(p, 80)) };
  if (quote) {
    data.quote = quote;
    if (opts.nth) data.nth = opts.nth;
  }
  // Item data is capped at 2000 characters: shorten the text until it fits.
  while (JSON.stringify(data).length > 1900 && (data.text as string).length > 40) data.text = (data.text as string).slice(0, Math.floor((data.text as string).length * 0.7));
  const chip: Chip = { kind: "item", path: `/${tab.file}`, selector: "", part: tab.id, partTitle: tab.title, key: `${tab.id}:${b.addr}`, label, detail, data };
  if (quote) chip.quote = quote;
  if (opts.x !== undefined) chip.x = round(opts.x);
  if (opts.y !== undefined) chip.y = round(opts.y);
  return chip;
}

const round = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000;

/** Bigram similarity of two texts, 0 to 1 (works for Chinese as well as English). */
export function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const grams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) ?? 0) + 1);
    return m;
  };
  const x = grams(a.toLowerCase());
  const y = grams(b.toLowerCase());
  let both = 0;
  for (const [g, n] of x) both += Math.min(n, y.get(g) ?? 0);
  const total = Math.max(1, a.length - 1 + b.length - 1);
  return (2 * both) / total;
}

/**
 * Where an anchor made on some version is in this one: its key's block when that still says the
 * same; else a block with the same text (or holding the quoted words), nearest to where it was,
 * in its tab first; else its block or a close one when the text was only edited. Null: gone.
 */
export function locate(tabs: TabModel[], a: Chip): Found | null {
  if (a.kind !== "item") return null;
  const d = (a.data ?? {}) as Record<string, unknown>;
  const key = a.key ?? "";
  const tabId = typeof d.tab === "string" ? d.tab : (a.part ?? key.split(":")[0] ?? "");
  const addr = typeof d.addr === "string" ? d.addr : key.slice(key.indexOf(":") + 1);
  const type = typeof d.type === "string" ? d.type : "";
  const text = norm(typeof d.text === "string" ? d.text : "");
  const quote = wholeWords(norm(a.quote ?? (typeof d.quote === "string" ? d.quote : "")));
  const sig = (b: MdBlock) => norm(b.text).slice(0, TEXT);
  const fits = (b: MdBlock) => (quote ? norm(b.text).includes(quote) : b.type === type && sig(b) === text);

  const home = tabs.find((t) => t.id === tabId);
  const order = home ? [home, ...tabs.filter((t) => t !== home)] : tabs;
  const at = home ? home.blocks.findIndex((b) => b.addr === addr) : -1;
  const keyBlock = at >= 0 ? home!.blocks[at]! : undefined;
  if (keyBlock && fits(keyBlock)) return { tab: home!.id, addr, quote: !!quote };

  // The same words elsewhere: in its tab the one nearest to where the key was (or to its section).
  const section = addr.includes("/") ? addr.slice(0, addr.lastIndexOf("/")) : addr;
  for (const t of order) {
    const hits = t.blocks.map((b, i) => ({ b, i })).filter(({ b }) => fits(b));
    if (!hits.length) continue;
    if (t === home) {
      const ref = at >= 0 ? at : Math.max(0, t.blocks.findIndex((b) => b.addr.startsWith(`${section}/`) || b.addr === section));
      hits.sort((p, q) => Math.abs(p.i - ref) - Math.abs(q.i - ref));
    }
    return { tab: t.id, addr: hits[0]!.b.addr, quote: !!quote };
  }

  // Edited text: its own block when still close, else the closest block of its kind in its tab.
  if (!home || !text) return null;
  if (keyBlock && keyBlock.type === type && similarity(sig(keyBlock), text) >= 0.5) return { tab: home.id, addr, quote: false };
  let best: { addr: string; s: number } | null = null;
  for (const b of home.blocks) {
    if (b.type !== type) continue;
    const s = similarity(sig(b), text);
    if (s >= 0.7 && (!best || s > best.s)) best = { addr: b.addr, s };
  }
  return best ? { tab: home.id, addr: best.addr, quote: false } : null;
}

/**
 * Where words stand in a text that may space them differently (a selection's newlines, a
 * paragraph's line breaks): [start, end) in `text`, the `nth` occurrence when there are several.
 */
export function findWords(text: string, quote: string, nth = 0): [number, number] | null {
  const q = norm(quote);
  if (!q) return null;
  // The text with runs of white space as one space, and where each of its characters came from.
  let flat = "";
  const from: number[] = [];
  let space = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      if (!space && flat) {
        flat += " ";
        from.push(i);
      }
      space = true;
      continue;
    }
    space = false;
    flat += c;
    from.push(i);
  }
  const hits: number[] = [];
  for (let k = flat.indexOf(q); k >= 0; k = flat.indexOf(q, k + 1)) hits.push(k);
  if (!hits.length) return null;
  const k = hits[Math.min(nth, hits.length - 1)]!;
  return [from[k]!, from[k + q.length - 1]! + 1];
}
