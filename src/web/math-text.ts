/**
 * Formulas in a reply (docs/panel.md#formulas): `$…$` and `\(…\)` in a line, `$$…$$` and `\[…\]` on their
 * own. Pure: it finds them and keeps them as they were written, in an element that math.ts draws. A price, a
 * shell variable and an escaped bracket are none, so what is found has to look like one.
 */

/** No formula in a line is longer; it keeps a line of open brackets from being read over and over. */
const REST = "{1,2000}";
const CLOSED = {
  "$": new RegExp(String.raw`(?:\\[^\x00\n]|[^$\\\x00\n])${REST}\$`, "y"),
  "$$": new RegExp(String.raw`(?:\\[^\x00\n]|[^$\\\x00\n]|\$(?!\$))${REST}\$\$`, "y"),
  "\\(": new RegExp(String.raw`(?:\\[^)\x00\n]|[^\\\x00\n])${REST}\\\)`, "y"),
  "\\[": new RegExp(String.raw`(?:\\[^\]\x00\n]|[^\\\x00\n])${REST}\\\]`, "y"),
};
type Opening = keyof typeof CLOSED;

/** A command, a power, an index or an equation: no plain words have these. */
const SIGN = /\\[A-Za-z]|[\^_=]/;
const CJK = /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/;
const words = (tex: string, letters: number) => !SIGN.test(tex) && (CJK.test(tex) || new RegExp(`[A-Za-z]{${letters},}`).test(tex));

function isMath(open: Opening, inside: string, after: string): boolean {
  const tex = inside.trim();
  if (!tex) return false;
  // An escaped bracket: `\[1\]`, `\[label\](address)`.
  if (open === "\\[") return SIGN.test(tex) && after !== "(";
  if (open === "\\(") return !words(tex, 4);
  // The shell's own number: `kill $$ and echo $$`.
  if (open === "$$") return !words(tex, 2);
  // `$5 and $10`, `$HOME and $PATH`, `${A}_${B}`, `$(a)$(b)`.
  if (tex !== inside || /[\w{]/.test(after) || (after === "(" && tex[0] === "(") || /^\{[^{}]*\}$/.test(tex)) return false;
  if (/(?:^|\s)[A-Za-z]{3,}\s+[A-Za-z]{3,}/.test(tex) && !tex.includes("\\")) return false;
  return /^[A-Za-z]{1,3}$/.test(tex) || !words(tex, 2);
}

const element = (escaped: string, display: boolean) => `<md-math dir="ltr"${display ? " display" : ""}>${escaped}</md-math>`;
const plain = (escaped: string) => escaped.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** A line with each formula in it as `by` makes it; its code is out of the way, its HTML may be escaped. */
function eachMath(line: string, by: (source: string, display: boolean) => string): string {
  if (!/[$\\]/.test(line)) return line;
  // An escaped character is stepped over, so `\$` opens nothing.
  const opening = /\\[\s\S]|\$\$?/g;
  let out = "";
  let from = 0;
  for (let m = opening.exec(line); m; m = opening.exec(line)) {
    const open = m[0] as Opening;
    const closed = CLOSED[open];
    if (!closed || (open[0] === "$" && /[\w/$]/.test(line[m.index - 1] ?? ""))) continue;
    closed.lastIndex = m.index + open.length;
    const rest = closed.exec(line)?.[0];
    if (!rest || !isMath(open, plain(rest.slice(0, -open.length)), line[closed.lastIndex] ?? "")) continue;
    const end = m.index + open.length + rest.length;
    out += line.slice(from, m.index) + by(line.slice(m.index, end), open === "$$" || open === "\\[");
    from = opening.lastIndex = end;
  }
  return out + line.slice(from);
}

/** The formulas of a line whose HTML is escaped, each element handed to `stash`. */
export const stashMath = (escaped: string, stash: (html: string) => string): string => eachMath(escaped, (source, display) => stash(element(source, display)));

/** Stands for a formula's `|` while a table's line is cut into its cells. */
const PIPE = "\x02";
/** A table's line whose cells end at none of a formula's lines (`$|x|$`, or `\|` as a table asks for them). */
export const hidePipes = (line: string): string =>
  line.split(/(`+[^`]*`+)/).map((part, i) => (i % 2 ? part : eachMath(part, (source) => source.replace(/\\?\|/g, PIPE)))).join("");
export const showPipes = (cell: string): string => cell.replaceAll(PIPE, "|");

/** A formula on lines of its own that begins at `lines[at]`: its last line and its element; null when none does, or its end is still to come. */
export function mathBlockAt(lines: string[], at: number, escape: (s: string) => string): { html: string; end: number } | null {
  const open = /^\s*(\$\$|\\\[)/.exec(lines[at]!)?.[1];
  if (!open) return null;
  const close = open === "$$" ? "$$" : "\\]";
  for (let end = at; end < lines.length && end < at + 200; end++) {
    const line = end === at ? lines[at]!.trim().slice(open.length) : lines[end]!.trim();
    // TeX has no empty line in a formula either.
    if (!line && end > at) return null;
    const closes = line.indexOf(close);
    if (closes < 0) {
      if (/^(?:`{3}|~{3})/.test(line)) return null;
      continue;
    }
    const source = lines.slice(at, end + 1).join("\n").trim();
    const found = whole(source);
    // Words after it: a formula in a line, or none.
    if (!found || closes + close.length < line.length - found.point.length || !found.tex.trim() || words(found.tex, 4)) return null;
    return { html: element(escape(source), true), end };
  }
  return null;
}

function whole(source: string): { tex: string; display: boolean; point: string } | null {
  const m = /^(?:\$\$([\s\S]*)\$\$|\\\[([\s\S]*)\\\]|\\\(([\s\S]*)\\\)|\$([\s\S]*)\$)([.,;。，；]?)$/.exec(source);
  if (!m) return null;
  return { tex: m[1] ?? m[2] ?? m[3] ?? m[4] ?? "", display: m[1] !== undefined || m[2] !== undefined, point: m[5]! };
}

/** What an element's words say to draw, the full stop after a formula of its own line in it; null for words that are no formula. */
export function mathOf(source: string): { tex: string; display: boolean } | null {
  const found = whole(source);
  return found && { tex: found.tex + found.point, display: found.display };
}
