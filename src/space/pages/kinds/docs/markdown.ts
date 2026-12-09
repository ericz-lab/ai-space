/**
 * The docs kind's Markdown: GitHub-flavoured enough for documents an agent writes (headings, lists,
 * task lists, tables, fenced code, quotes and `> [!NOTE]` callouts, links, images, footnotes,
 * rules), rendered to HTML that is safe by construction: every bit of the source's text is escaped,
 * raw HTML shows as text, and only http(s), mailto, tel and relative links are kept.
 *
 * Every block a person can comment on carries `data-b`, its address in the tab: a heading is its
 * slug, other blocks are `<section slug>/<type><n>` (the n-th of that type under that heading;
 * `top/` before the first heading), a table cell `<section>/t<n>.r<r>c<c>`, a footnote `fn/<id>`.
 * `blocks` lists them with their plain text and heading path, for comments and re-finding them.
 * Pure: shared by the server's tests, the public page and the app's viewer.
 */
import { slugify } from "./format.ts";

export type BlockType = "heading" | "paragraph" | "item" | "cell" | "code" | "footnote";
export type MdBlock = {
  addr: string;
  type: BlockType;
  /** The block's text as read (inline marks dropped; a list item without its sub-list). */
  text: string;
  /** The headings it sits under, outermost first (a heading includes itself). */
  path: string[];
  level?: number;
  lang?: string;
  /** A table cell: its row (0 is the header) and column, the column's header and the row's first cell. */
  cell?: { row: number; col: number; header: string; rowLabel: string };
};
export type MdHeading = { level: number; text: string; slug: string };
export type Rendered = { html: string; blocks: MdBlock[]; headings: MdHeading[] };
/** Where a relative link or image goes (the caller resolves it against the page); null drops it. */
export type LinkFn = (href: string, image: boolean) => { href: string; external?: boolean } | null;
export type MdOptions = { tab?: string; link?: LinkFn };

// ---------------------------------------------------------------- text helpers

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]!);
const UNESC: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
/** The text of rendered inline HTML. */
export const plain = (html: string) => html.replace(/<br>/g, "\n").replace(/<[^>]*>/g, "").replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => UNESC[e]!);
const blank = (l: string) => /^[ \t]*$/.test(l);
const indent = (l: string) => /^ */.exec(l)![0].length;
const PUNCT = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/;

/** Whether a link target may be kept: a relative path, an anchor, or http(s), mailto and tel. */
export function safeUrl(href: string): boolean {
  const s = href.trim().replace(/[\u0000-\u001f\u007f\s]/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  return !scheme || ["http", "https", "mailto", "tel"].includes(scheme[1]!.toLowerCase());
}

// ---------------------------------------------------------------- blocks

type Item = { task: boolean | null; children: Node[] };
type Node =
  | { t: "heading"; level: number; text: string }
  | { t: "para"; text: string }
  | { t: "code"; lang: string; text: string }
  | { t: "quote"; children: Node[]; alert?: string; alertTitle?: string }
  | { t: "list"; ordered: boolean; start: number; loose: boolean; items: Item[] }
  | { t: "table"; align: string[]; head: string[]; rows: string[][] }
  | { t: "hr" };

const RE = {
  fence: /^( {0,3})(`{3,}|~{3,})(.*)$/,
  atx: /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/,
  hr: /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/,
  quote: /^ {0,3}>/,
  marker: /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+|$)(.*)$/,
  comment: /^ {0,3}<!--/,
  fnDef: /^ {0,3}\[\^([^\]\s]+)\]:[ \t]?(.*)$/,
  refDef: /^ {0,3}\[([^\]^][^\]]*)\]:[ \t]*<?([^\s>]+)>?(?:[ \t]+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?[ \t]*$/,
  setext: /^ {0,3}(=+|-+)[ \t]*$/,
  delim: /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/,
  alert: /^\[!(note|tip|important|warning|caution)\][ \t]*(.*)$/i,
};

type Marker = { indent: number; kind: string; start: number; width: number; rest: string };
function marker(l: string): Marker | null {
  const m = RE.marker.exec(l);
  if (!m) return null;
  if (RE.hr.test(l)) return null;
  const sym = m[2]!;
  const ordered = /\d/.test(sym);
  const sp = m[3]!.length;
  const pad = m[4] === "" ? 1 : sp >= 1 && sp <= 4 ? sp : 1;
  return { indent: m[1]!.length, kind: ordered ? `o${sym.slice(-1)}` : `b${sym}`, start: ordered ? Number(sym.slice(0, -1)) : 1, width: m[1]!.length + sym.length + pad, rest: m[4]! };
}

function fenceOpen(l: string) {
  const m = RE.fence.exec(l);
  if (!m) return null;
  if (m[2]![0] === "`" && m[3]!.includes("`")) return null;
  return { indent: m[1]!.length, fence: m[2]!, info: m[3]!.trim() };
}

/** A line that ends a paragraph by starting another block. */
function interrupts(l: string): boolean {
  if (fenceOpen(l) || RE.atx.test(l) || RE.hr.test(l) || RE.quote.test(l) || RE.comment.test(l)) return true;
  const m = marker(l);
  return !!m && m.rest.trim() !== "" && (m.kind[0] === "b" || m.start === 1);
}

/** A table row's cells: split on pipes outside code spans and escapes. */
function cells(l: string): string[] {
  let s = l.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const out: string[] = [];
  let cur = "";
  let tick = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\" && s[i + 1] === "|") {
      cur += "\\|";
      i++;
    } else if (c === "`") {
      let n = 0;
      while (s[i + n] === "`") n++;
      tick = tick === n ? 0 : tick || n;
      cur += "`".repeat(n);
      i += n - 1;
    } else if (c === "|" && !tick) {
      out.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

type Ctx = { refs: Map<string, { href: string; title?: string }>; notes: Map<string, string> };
const refKey = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

function parseBlocks(lines: string[], ctx: Ctx): Node[] {
  const out: Node[] = [];
  const n = lines.length;
  let i = 0;
  while (i < n) {
    const line = lines[i]!;
    if (blank(line)) {
      i++;
      continue;
    }
    const f = fenceOpen(line);
    if (f) {
      const body: string[] = [];
      let j = i + 1;
      const close = new RegExp(`^ {0,3}${f.fence[0] === "`" ? "`" : "~"}{${f.fence.length},}[ \\t]*$`);
      while (j < n && !close.test(lines[j]!)) {
        const l = lines[j]!;
        body.push(l.slice(Math.min(f.indent, indent(l))));
        j++;
      }
      out.push({ t: "code", lang: f.info.split(/\s+/)[0]!.slice(0, 30), text: body.join("\n") });
      i = j + 1;
      continue;
    }
    if (RE.comment.test(line)) {
      let j = i;
      while (j < n && !lines[j]!.includes("-->")) j++;
      i = j + 1;
      continue;
    }
    const h = RE.atx.exec(line);
    if (h) {
      out.push({ t: "heading", level: h[1]!.length, text: (h[2] ?? "").replace(/(?:^|[ \t]+)#+$/, "").trim() });
      i++;
      continue;
    }
    if (RE.hr.test(line)) {
      out.push({ t: "hr" });
      i++;
      continue;
    }
    if (RE.quote.test(line)) {
      const body: string[] = [];
      while (i < n) {
        const l = lines[i]!;
        if (RE.quote.test(l)) body.push(l.replace(/^ {0,3}> ?/, ""));
        else if (!blank(l) && body.length && !blank(body[body.length - 1]!) && !interrupts(l)) body.push(l);
        else break;
        i++;
      }
      const a = RE.alert.exec(body[0]?.trim() ?? "");
      if (a) body.shift();
      out.push({ t: "quote", children: parseBlocks(body, ctx), ...(a ? { alert: a[1]!.toLowerCase(), alertTitle: a[2]!.trim() } : {}) });
      continue;
    }
    const fn = RE.fnDef.exec(line);
    if (fn) {
      const body = [fn[2]!];
      let j = i + 1;
      while (j < n) {
        const l = lines[j]!;
        if (blank(l) && j + 1 < n && indent(lines[j + 1]!) >= 4) body.push("");
        else if (!blank(l) && indent(l) >= 4) body.push(l.slice(4));
        else if (!blank(l) && !blank(lines[j - 1]!) && !interrupts(l) && !RE.fnDef.test(l) && !RE.refDef.test(l)) body.push(l);
        else break;
        j++;
      }
      if (!ctx.notes.has(fn[1]!)) ctx.notes.set(fn[1]!, body.join("\n").trim());
      i = j;
      continue;
    }
    const ref = RE.refDef.exec(line);
    if (ref) {
      const key = refKey(ref[1]!);
      const title = ref[3] ?? ref[4] ?? ref[5];
      if (!ctx.refs.has(key)) ctx.refs.set(key, { href: ref[2]!, ...(title !== undefined ? { title } : {}) });
      i++;
      continue;
    }
    const m = marker(line);
    if (m) {
      i = parseList(lines, i, m, ctx, out);
      continue;
    }
    if (line.includes("|") && i + 1 < n && RE.delim.test(lines[i + 1]!) && lines[i + 1]!.includes("-")) {
      const head = cells(line);
      const delims = cells(lines[i + 1]!);
      if (head.length === delims.length) {
        const align = delims.map((d) => (d.startsWith(":") && d.endsWith(":") ? "c" : d.endsWith(":") ? "r" : d.startsWith(":") ? "l" : ""));
        const rows: string[][] = [];
        let j = i + 2;
        while (j < n && !blank(lines[j]!) && lines[j]!.includes("|") && !interrupts(lines[j]!)) {
          const r = cells(lines[j]!);
          rows.push(head.map((_, k) => r[k] ?? ""));
          j++;
        }
        out.push({ t: "table", align, head, rows });
        i = j;
        continue;
      }
    }
    // A paragraph, or a setext heading.
    const buf = [line.trim()];
    let j = i + 1;
    let heading = 0;
    while (j < n) {
      const l = lines[j]!;
      if (blank(l)) break;
      const s = RE.setext.exec(l);
      if (s) {
        heading = s[1]![0] === "=" ? 1 : 2;
        j++;
        break;
      }
      if (interrupts(l)) break;
      buf.push(l.replace(/^[ \t]+/, ""));
      j++;
    }
    out.push(heading ? { t: "heading", level: heading, text: buf.join(" ") } : { t: "para", text: buf.join("\n").replace(/[ \t]+$/, "") });
    i = j;
  }
  return out;
}

function parseList(lines: string[], i: number, first: Marker, ctx: Ctx, out: Node[]): number {
  const n = lines.length;
  const items: Item[] = [];
  let loose = false;
  let m: Marker | null = first;
  while (i < n && m && m.kind === first.kind && m.indent <= first.indent + 3) {
    const w = m.width;
    const body = [m.rest];
    let j = i + 1;
    while (j < n) {
      const l = lines[j]!;
      if (blank(l)) {
        body.push("");
        j++;
        continue;
      }
      const ind = indent(l);
      if (ind >= w) body.push(l.slice(w));
      else if (marker(l) && ind > m.indent) body.push(l.slice(ind));
      else if (!blank(body[body.length - 1]!) && !interrupts(l) && !marker(l)) body.push(l.trimStart());
      else break;
      j++;
    }
    let trailing = 0;
    while (body.length > 1 && blank(body[body.length - 1]!)) {
      body.pop();
      trailing++;
    }
    if (body.some((l, k) => k > 0 && blank(l) && !blank(body[k - 1]!))) loose = true;
    const next = j < n ? marker(lines[j]!) : null;
    if (trailing && next && next.kind === first.kind) loose = true;
    let task: boolean | null = null;
    const t = /^\[([ xX])\](?:[ \t]+|$)/.exec(body[0]!);
    if (t) {
      task = t[1] !== " ";
      body[0] = body[0]!.slice(t[0].length);
    }
    items.push({ task, children: parseBlocks(body, ctx) });
    i = j;
    m = next;
  }
  out.push({ t: "list", ordered: first.kind[0] === "o", start: first.start, loose, items });
  return i;
}

// ---------------------------------------------------------------- inline

class Inline {
  constructor(private ctx: Ctx, private opts: MdOptions, private notes: (id: string) => number | null) {}

  /** A link target as the page should have it; null when it is not allowed. */
  private target(raw: string, image: boolean): { href: string; external: boolean } | null {
    const href = raw.trim();
    if (!href || !safeUrl(href)) return null;
    if (href.startsWith("#")) {
      if (image) return null;
      const frag = href.slice(1);
      return { href: frag.includes("/") ? href : `#${this.opts.tab ?? ""}/${slugOfFragment(frag)}`, external: false };
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//")) return { href, external: !/^(mailto|tel):/i.test(href) };
    if (this.opts.link) {
      const r = this.opts.link(href, image);
      return r ? { href: r.href, external: !!r.external } : null;
    }
    return { href, external: false };
  }

  render(s: string): string {
    let out = "";
    let i = 0;
    const n = s.length;
    while (i < n) {
      const c = s[i]!;
      if (c === "\\") {
        const d = s[i + 1];
        if (d === "\n") {
          out += "<br>";
          i += 2;
          continue;
        }
        if (d && PUNCT.test(d)) {
          out += esc(d);
          i += 2;
          continue;
        }
      }
      if (c === "\n") {
        // A soft break between two Chinese or Japanese characters is no space at all.
        const cjk = CJK.test(s[i - 1] ?? "") && CJK.test(s[i + 1] ?? "");
        out = / {2,}$/.test(out) ? `${out.replace(/ +$/, "")}<br>` : `${out.replace(/ +$/, "")}${cjk ? "" : "\n"}`;
        i++;
        continue;
      }
      if (c === "`") {
        let k = 0;
        while (s[i + k] === "`") k++;
        const close = findTicks(s, i + k, k);
        if (close >= 0) {
          let code = s.slice(i + k, close).replace(/\n/g, " ");
          if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
          out += `<code>${esc(code)}</code>`;
          i = close + k;
        } else {
          out += "`".repeat(k);
          i += k;
        }
        continue;
      }
      if (c === "<") {
        const auto = /^<((?:https?|mailto):[^\s<>]+)>/i.exec(s.slice(i));
        if (auto) {
          const t = this.target(auto[1]!, false);
          out += t ? this.a(t, esc(auto[1]!), "") : esc(auto[0]);
          i += auto[0].length;
          continue;
        }
        const comment = /^<!--[\s\S]*?-->/.exec(s.slice(i));
        if (comment) {
          i += comment[0].length;
          continue;
        }
      }
      if (c === "h" && (i === 0 || !/[\p{L}\p{N}/]/u.test(s[i - 1]!))) {
        const url = /^https?:\/\/[^\s<>　-〿㐀-鿿＀-￯]+/.exec(s.slice(i));
        if (url) {
          const u = url[0].replace(/[.,:;!?*_~'")\]}]+$/, "");
          const t = this.target(u, false);
          if (t && u.length > 8) {
            out += this.a(t, esc(u), "");
            i += u.length;
            continue;
          }
        }
      }
      if (c === "[" || (c === "!" && s[i + 1] === "[")) {
        const image = c === "!";
        const r = this.link(s, image ? i + 1 : i, image);
        if (r) {
          out += r.html;
          i = r.end;
          continue;
        }
      }
      if (c === "*" || c === "_" || c === "~") {
        const r = this.emph(s, i);
        out += r.html;
        i = r.end;
        continue;
      }
      out += esc(c);
      i++;
    }
    return out;
  }

  private a(t: { href: string; external: boolean }, inner: string, title: string): string {
    return `<a href="${esc(t.href)}"${title ? ` title="${esc(title)}"` : ""}${t.external ? ' target="_blank" rel="noopener noreferrer"' : ""}>${inner}</a>`;
  }

  /** `[text](url "title")`, `[text][ref]`, `[ref]`, `![alt](src)`, `[^note]` from the `[` at `at`. */
  private link(s: string, at: number, image: boolean): { html: string; end: number } | null {
    const close = matchBracket(s, at);
    if (close < 0) return null;
    const label = s.slice(at + 1, close);
    if (!image && label.startsWith("^")) {
      const id = label.slice(1);
      const num = this.ctx.notes.has(id) ? this.notes(id) : null;
      if (num === null) return null;
      const tab = this.opts.tab ?? "";
      return { html: `<sup class="dc-fnref" data-slug="fnref-${esc(id)}"><a href="#${esc(tab)}/fn-${esc(id)}">${num}</a></sup>`, end: close + 1 };
    }
    let href: string | undefined;
    let title = "";
    let end = close + 1;
    if (s[close + 1] === "(") {
      const d = destination(s, close + 2);
      if (d) {
        href = d.href;
        title = d.title;
        end = d.end;
      }
    }
    if (href === undefined) {
      let key = label;
      const full = /^\[([^\]]*)\]/.exec(s.slice(close + 1));
      if (full) {
        if (full[1]!.trim()) key = full[1]!;
        end = close + 1 + full[0].length;
      }
      const ref = this.ctx.refs.get(refKey(key));
      if (!ref) return null;
      href = ref.href;
      title = ref.title ?? "";
    }
    const inner = this.render(label);
    const t = this.target(href, image);
    if (image) {
      const alt = plain(inner);
      if (!t) return { html: esc(alt), end };
      return { html: `<img src="${esc(t.href)}" alt="${esc(alt)}"${title ? ` title="${esc(title)}"` : ""} loading="lazy">`, end };
    }
    if (!t) return { html: inner, end };
    return { html: this.a(t, inner, title), end };
  }

  /** Emphasis from a run of `*`, `_` or `~` at `i`: strong, em, both, or strike; the run as text when it does not close. */
  private emph(s: string, i: number): { html: string; end: number } {
    const d = s[i]!;
    let k = 0;
    while (s[i + k] === d) k++;
    const lit = { html: esc(d.repeat(k)), end: i + k };
    const next = s[i + k];
    if (!next || /\s/.test(next)) return lit;
    if (d === "_" && i > 0 && WORD.test(s[i - 1]!)) return lit;
    if (d === "~") {
      if (k !== 2) return lit;
      const c = findCloser(s, i + k, d, 2);
      if (!c) return lit;
      return { html: `<del>${this.render(s.slice(i + 2, c.at))}</del>`, end: c.at + 2 };
    }
    const c = findCloser(s, i + k, d, 1);
    if (!c) return lit;
    const use = k >= 2 && c.len >= 2 ? 2 : 1;
    const start = i + use;
    const stop = c.at + c.len - use;
    if (stop <= start) return lit;
    // Delimiters left over on either side stay inside (`***a***` is strong around em).
    const inner = this.render(s.slice(start, stop));
    return { html: use === 2 ? `<strong>${inner}</strong>` : `<em>${inner}</em>`, end: c.at + c.len };
  }
}

/** A fragment as a slug: `#Data model` and `#data-model` both reach the heading "Data model". */
function slugOfFragment(frag: string): string {
  let f = frag;
  try {
    f = decodeURIComponent(frag);
  } catch {}
  return /^fn(ref)?-/.test(f) ? f : slugify(f);
}

function findTicks(s: string, from: number, k: number): number {
  for (let j = from; j < s.length; j++) {
    if (s[j] !== "`") continue;
    let m = 0;
    while (s[j + m] === "`") m++;
    if (m === k) return j;
    j += m - 1;
  }
  return -1;
}

/** The next run of `d` that can close emphasis (not after a space; for `_` not before a letter). */
function findCloser(s: string, from: number, d: string, min: number): { at: number; len: number } | null {
  for (let j = from; j < s.length; j++) {
    const c = s[j]!;
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "`") {
      let k = 0;
      while (s[j + k] === "`") k++;
      const e = findTicks(s, j + k, k);
      if (e >= 0) j = e + k - 1;
      else j += k - 1;
      continue;
    }
    if (c !== d) continue;
    let k = 0;
    while (s[j + k] === d) k++;
    const before = s[j - 1]!;
    const after = s[j + k];
    if (k >= min && j > from && !/\s/.test(before) && !(d === "_" && after && WORD.test(after))) return { at: j, len: k };
    j += k - 1;
  }
  return null;
}

/** The `]` matching the `[` at `at` (nesting, escapes and code spans respected), or -1. */
function matchBracket(s: string, at: number): number {
  let depth = 0;
  for (let j = at; j < s.length; j++) {
    const c = s[j]!;
    if (c === "\\") j++;
    else if (c === "`") {
      let k = 0;
      while (s[j + k] === "`") k++;
      const e = findTicks(s, j + k, k);
      j = e >= 0 ? e + k - 1 : j + k - 1;
    } else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return j;
  }
  return -1;
}

/** A link's `(destination "title")` from just inside the `(`. */
function destination(s: string, at: number): { href: string; title: string; end: number } | null {
  let j = at;
  while (s[j] === " " || s[j] === "\n") j++;
  let href = "";
  if (s[j] === "<") {
    const e = s.indexOf(">", j);
    if (e < 0) return null;
    href = s.slice(j + 1, e);
    j = e + 1;
  } else {
    let depth = 0;
    const start = j;
    while (j < s.length && !/\s/.test(s[j]!)) {
      if (s[j] === "\\") j++;
      else if (s[j] === "(") depth++;
      else if (s[j] === ")") {
        if (depth === 0) break;
        depth--;
      }
      j++;
    }
    href = s.slice(start, j).replace(/\\([!-/:-@[-`{-~])/g, "$1");
  }
  while (s[j] === " " || s[j] === "\n") j++;
  let title = "";
  const q = s[j];
  if (q === '"' || q === "'" || q === "(") {
    const end = s.indexOf(q === "(" ? ")" : q, j + 1);
    if (end < 0) return null;
    title = s.slice(j + 1, end);
    j = end + 1;
    while (s[j] === " " || s[j] === "\n") j++;
  }
  if (s[j] !== ")") return null;
  return { href, title, end: j + 1 };
}

// ---------------------------------------------------------------- rendering, with block addresses

const ALIGN: Record<string, string> = { l: ' class="al-l"', c: ' class="al-c"', r: ' class="al-r"' };

class Renderer {
  section = "top";
  counts = new Map<string, number>();
  slugs = new Map<string, number>();
  stack: { level: number; text: string }[] = [];
  blocks: MdBlock[] = [];
  headings: MdHeading[] = [];
  noteOrder: string[] = [];
  inline: Inline;

  constructor(private ctx: Ctx, private opts: MdOptions) {
    this.inline = new Inline(ctx, opts, (id) => {
      let k = this.noteOrder.indexOf(id);
      if (k < 0) k = this.noteOrder.push(id) - 1;
      return k + 1;
    });
  }

  private addr(type: string): string {
    const key = `${this.section}/${type}`;
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return `${key}${n}`;
  }

  private path(): string[] {
    return this.stack.map((h) => h.text);
  }

  private block(b: Omit<MdBlock, "path">): string {
    this.blocks.push({ ...b, path: this.path() });
    return ` data-b="${esc(b.addr)}"`;
  }

  nodes(list: Node[], tight = false): string {
    return list.map((n) => this.node(n, tight)).join("");
  }

  node(n: Node, tight = false): string {
    switch (n.t) {
      case "heading": {
        const html = this.inline.render(n.text);
        const text = plain(html).trim();
        const base = slugify(text);
        const seen = this.slugs.get(base) ?? 0;
        this.slugs.set(base, seen + 1);
        const slug = seen ? `${base}-${seen}` : base;
        while (this.stack.length && this.stack[this.stack.length - 1]!.level >= n.level) this.stack.pop();
        this.stack.push({ level: n.level, text });
        this.section = slug;
        this.headings.push({ level: n.level, text, slug });
        return `<h${n.level} data-slug="${esc(slug)}"${this.block({ addr: slug, type: "heading", text, level: n.level })}>${html}</h${n.level}>`;
      }
      case "para": {
        const html = this.inline.render(n.text);
        const text = plain(html).trim();
        if (!text && !html.includes("<img")) return "";
        const fig = /^<img [^>]*>$/.test(html.trim());
        const cap = fig ? /alt="([^"]*)"/.exec(html)?.[1] ?? "" : "";
        const attrs = this.block({ addr: this.addr("p"), type: "paragraph", text: text || plain(cap) });
        if (fig) return `<p class="dc-fig"${attrs}>${html}${cap ? `<span class="dc-cap">${cap}</span>` : ""}</p>`;
        return tight ? `<div class="dc-lt"${attrs}>${html}</div>` : `<p${attrs}>${html}</p>`;
      }
      case "code": {
        const lang = n.lang;
        const attrs = this.block({ addr: this.addr("code"), type: "code", text: n.text, ...(lang ? { lang } : {}) });
        return `<div class="dc-code"><div class="dc-code-bar"><span class="dc-lang">${esc(lang)}</span></div><pre${attrs}><code${lang ? ` class="language-${esc(lang)}"` : ""}>${esc(n.text)}</code></pre></div>`;
      }
      case "quote": {
        const body = this.nodes(n.children);
        if (n.alert) {
          return `<div class="dc-alert dc-alert-${n.alert}"><p class="dc-alert-t" data-alert="${n.alert}">${this.inline.render(n.alertTitle ?? "")}</p>${body}</div>`;
        }
        return `<blockquote>${body}</blockquote>`;
      }
      case "list": {
        const tag = n.ordered ? "ol" : "ul";
        const tasks = n.items.some((it) => it.task !== null);
        const items = n.items.map((it) => {
          const [head, ...rest] = it.children;
          let html = "";
          if (head?.t === "para") {
            const inner = this.inline.render(head.text);
            const attrs = this.block({ addr: this.addr("li"), type: "item", text: plain(inner).trim() });
            html = `<div class="dc-lt"${attrs}>${inner}</div>${this.nodes(rest, !n.loose)}`;
          } else html = this.nodes(it.children, !n.loose);
          const box = it.task === null ? "" : `<input type="checkbox" disabled${it.task ? " checked" : ""} aria-hidden="true">`;
          return `<li${it.task !== null ? ` class="dc-task${it.task ? " done" : ""}"` : ""}>${box}${html}</li>`;
        });
        return `<${tag}${n.ordered && n.start !== 1 ? ` start="${n.start}"` : ""}${n.loose ? ' class="loose"' : ""}${tasks ? ' data-tasks=""' : ""}>${items.join("")}</${tag}>`;
      }
      case "table": {
        const t = this.addr("t");
        const headText = n.head.map((h) => plain(this.inline.render(h)).trim());
        const cell = (src: string, r: number, c: number, row: string[]) => {
          const inner = this.inline.render(src);
          const attrs = this.block({
            addr: `${t}.r${r}c${c + 1}`, type: "cell", text: plain(inner).trim(),
            cell: { row: r, col: c + 1, header: headText[c] ?? "", rowLabel: r === 0 ? "" : plain(this.inline.render(row[0] ?? "")).trim() },
          });
          const tag = r === 0 ? "th" : "td";
          return `<${tag}${ALIGN[n.align[c] ?? ""] ?? ""}${attrs}>${inner}</${tag}>`;
        };
        const head = `<thead><tr>${n.head.map((h, c) => cell(h, 0, c, n.head)).join("")}</tr></thead>`;
        const body = n.rows.length ? `<tbody>${n.rows.map((row, r) => `<tr>${row.map((x, c) => cell(x, r + 1, c, row)).join("")}</tr>`).join("")}</tbody>` : "";
        return `<div class="dc-table"><table>${head}${body}</table></div>`;
      }
      case "hr":
        return "<hr>";
    }
  }

  footnotes(): string {
    if (!this.noteOrder.length) return "";
    const tab = this.opts.tab ?? "";
    this.section = "fn";
    const saved = this.stack;
    this.stack = [];
    const items: string[] = [];
    // A note may cite another note: the list grows while it is drawn.
    for (let k = 0; k < this.noteOrder.length; k++) {
      const id = this.noteOrder[k]!;
      const inner = this.inline.render(this.ctx.notes.get(id) ?? "");
      const attrs = this.block({ addr: `fn/${id}`, type: "footnote", text: plain(inner).trim() });
      items.push(`<li data-slug="fn-${esc(id)}"><div class="dc-lt"${attrs}>${inner} <a class="dc-fnback" href="#${esc(tab)}/fnref-${esc(id)}" aria-label="↩">↩</a></div></li>`);
    }
    this.stack = saved;
    return `<section class="dc-fns"><hr><ol>${items.join("")}</ol></section>`;
  }
}

/** Renders one tab's Markdown: its HTML, its commentable blocks and its headings. */
export function renderMarkdown(src: string, opts: MdOptions = {}): Rendered {
  const lines = src
    .replace(/^﻿/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/^\t+/, (t) => "    ".repeat(t.length)));
  const ctx: Ctx = { refs: new Map(), notes: new Map() };
  const nodes = parseBlocks(lines, ctx);
  const r = new Renderer(ctx, opts);
  const html = r.nodes(nodes) + r.footnotes();
  return { html, blocks: r.blocks, headings: r.headings };
}
