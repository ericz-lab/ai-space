import { splitChoices } from "../space/agents/choices.ts";
import { hidePipes, mathBlockAt, showPipes, stashMath } from "./math-text.ts";

// Escape before emitting markup. User-supplied HTML and non-HTTP links stay inert.
const escape = (s: string) => s.replace(/[&<>"\x00\x01]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? "");
// It ends where bold or struck text around it does (`**https://…**, next`).
// Nor does it hold a dash or a quote of running text (`“https://…”`, `https://…——`).
const URL_CHAR = String.raw`(?!\*\*|~~)[^\s<>\u2013-\u2027«»\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]`;
// Chinese, Japanese or Korean is a part of it where one begins below the first (`/wiki/数学`), not after a letter (`…/a查看`) or the host.
const URL_WORD = String.raw`[\u3005\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]`;
export const BARE_URL = new RegExp(String.raw`https?:\/\/(?:(?!\/)${URL_CHAR})+\/(?:${URL_CHAR})*[/=#_-]${URL_WORD}(?:${URL_CHAR}|${URL_WORD})*|https?:\/\/(?:${URL_CHAR})+`, "g");
// Trailing punctuation, and `&gt;` `&lt;` `&quot;` whole when the text was escaped first (`<https://…>`).
// A closing parenthesis or bracket is trailing only when the address did not open it (`…/wiki/A_(b)`).
export function trimUrl(u: string): string {
  const extra = { ")": 0, "]": 0 };
  for (const c of u) {
    if (c === ")" || c === "]") extra[c]++;
    else if (c === "(") extra[")"]--;
    else if (c === "[") extra["]"]--;
  }
  for (;;) {
    const last = u.at(-1);
    const end = /(?:[,.;:!?'"*]|&(?:gt|lt|quot);)$/.exec(u.slice(-6))?.[0].length ?? ((last === ")" || last === "]") && extra[last]-- > 0 ? 1 : 0);
    if (!end) return u;
    u = u.slice(0, -end);
  }
}
/**
 * Where a picture the reply names by its path on the agent's machine is fetched from
 * (`/api/agents/:app/:agent/sessions/:sid/image?path=`), or null when it cannot be: the
 * renderer then leaves `![alt](/path.png)` as the text it is.
 */
export type LocalImage = (path: string) => string | null;
/** Whether a file a reply names can be opened here: its reference is then a button with `data-file` and `data-line`. */
export type OpensFile = (path: string) => boolean;
/** Where a file a reply links to on the agent's machine is saved from (`…/sessions/:sid/file?path=`), when it cannot be opened here. */
export type LocalFile = (path: string) => string | null;
export type MdOptions = { localImage?: LocalImage; opensFile?: OpensFile; localFile?: LocalFile };

/** A link's target that is a file on the agent's machine, `:12`, `:12-20` or `#L12` its line, a heading left out (`a.md#setup`); null for an address, an anchor or anything else. */
export function fileTarget(raw: string): { path: string; line?: number } | null {
  const [, named = "", colon, hash] = /^(.*?)(?::(\d+)(?::\d+)?(?:-\d+(?::\d+)?)?|#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)?$/.exec(raw) ?? [];
  // A heading comes after a file's ending; a name may hold the sign too (`C#.md`).
  const path = named.replace(/(\.[a-z\d]+)#[^/#]+$/i, "$1");
  // `C:\` and `C:/` begin a path on Windows, any other word and colon an address.
  if (!path || /^(?:(?![a-z]:[\\/])[a-z][a-z\d+.-]*:|\/\/|[#?])/i.test(path) || !/[\\/.]/.test(path)) return null;
  const line = Number(colon ?? hash);
  return line ? { path, line } : { path };
}

/** The path a link names on the agent's machine: a `file:` address or the path itself, its `%20` read as a space. */
export function filePath(raw: string): string {
  const path = raw.replace(/^file:\/\/(?:(?:localhost)?\/(?=[a-z]:[\\/])|(?=[a-z]:[\\/])|(?:localhost)?(?=\/))/i, "");
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** The pictures the page draws. The Server finds a relative path from the conversation's directory, and `~/` from the home. */
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp)$/i;
/** A path that ends in a folder's slash or dots. */
const FOLDER = /(?:^|[\\/])\.{0,2}$/;
// `escape` turned `&` into `&amp;`: a path or URL inside the Markdown is read back before it is used.
const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Code between backticks, and a character kept from being markup. */
const CODE = /(`+)([\s\S]*?[^`])\1(?!`)/g;
const ESCAPED = /\\([\\`*{}_\[\]()#+.!|>~$-])/g;
/**
 * A path on Windows up to its last backslash, `C:\Users\me\` or `\\server\share\`, a folder's name of a few words too. Its
 * backslashes are no escapes (`\.codex`), save two for one, as a careful agent writes them.
 */
const WINDOWS_PATH = /(^|[^A-Za-z0-9\\])((?:[A-Za-z]:|\\\\(?:\\\\)?[A-Za-z0-9][\w.$-]*)\\(?:(?:\*{1,2}|[^\\\s:*?|\x00]*(?: [^\\\s:*?|[\]\x00]+){0,3})\\)*)/g;
/** The backslashes of such a path as `mark`, out of the way of `ESCAPED`. */
const keepPaths = (s: string, mark: string) => s.replace(WINDOWS_PATH, (_, before: string, path: string) => before + path.replace(/^\\{2,4}/, mark + mark).replace(/\\{1,2}/g, mark));
/** Stands for such a backslash until the text is drawn; `escape` takes it out of what a reply says. */
const BACKSLASH = "\x01";
const backslashes = (s: string) => s.replaceAll(BACKSLASH, "\\");
// Where a link or a picture leads: in angle brackets anything, spaces too; else up to the parenthesis that closes it, holding pairs of them (`app/(auth)/page.tsx`).
const BARE_TARGET = String.raw`(?:[^()\s]|\((?:[^()\s]|\([^()\s]*\))*\))+`;
// Then a title, `"…"` or `'…'`, which is not shown.
const title = (quoted: string) => String.raw`(?:[ \t]+(?:${quoted}|'[^'\n]*'))?[ \t]*`;
// A path with spaces, as many agents write one: only what `loosePath` takes for a file.
const LOOSE_TARGET = String.raw`${BARE_TARGET}(?:[ \t]+${BARE_TARGET})+?`;
const TARGET = String.raw`\((?:&lt;((?:(?!&[lg]t;).)+)&gt;|(${BARE_TARGET})|(${LOOSE_TARGET}))${title("&quot;(?:(?!&quot;).)*&quot;")}\)`;
const PICTURE = new RegExp(String.raw`!\[([^\]]*)\]${TARGET}`, "g");
/** Also what follows the `!` of a picture that could not be drawn, for its reader to leave: a lookbehind would keep iOS before 16.4 from running the script. */
const LINK = new RegExp(String.raw`\[([^\]]+)\]${TARGET}`, "g");
/** The same of the source as written, before it is escaped. */
const PICTURE_SOURCE = new RegExp(String.raw`!\[[^\]]*\]\((?:<([^<>\n]+)>|(${BARE_TARGET}|${LOOSE_TARGET}))${title('"[^"\\n]*"')}\)`, "g");

/** `__bold__`, not a name that holds or touches the marks: `mcp__github__search`, `src/__tests__/a.ts`, `__init__.py`. */
const UNDERSCORED = /(^|[^A-Za-z0-9/\x01])__(?=\S)([^_]*[^_\s])__(?![A-Za-z0-9/\x01]|\.[A-Za-z0-9])/g;
/** `*italic*`, not the stars of `src/*.ts, test/*.ts`. */
const STARRED = /(^|[^*/\x01])\*(?!\.[A-Za-z])(?=\S)([^*]*[^*\s/\x01])\*(?!\*)/g;

/** Whether a `**` or `~~` between two pieces of text may open and close: not between two slashes, nor where a path's stars begin or end it (`**` + `/*.ts`, `src/**`). */
function flanks(before: string, after: string): { opens: boolean; closes: boolean } {
  const slash = /[/\x01]/.test(before.at(-1) ?? "");
  if (slash && /^[/\x01]/.test(after)) return { opens: false, closes: false };
  return { opens: /^\S/.test(after) && !/^[/\x01]\*/.test(after) && !(slash && /^[.,;:)\]|，。、；：）]/.test(after)), closes: /\S/.test(before.at(-1) ?? "") };
}

/** Text between two `mark`s in `tag`: one opens before a character and closes after one, so `2 ** 3 ** 4` stays as written. */
function between(text: string, mark: string, tag: string): string {
  const parts = text.split(mark);
  let out = parts[0]!;
  let open: number | null = null;
  for (let i = 1; i < parts.length; i++) {
    const { opens, closes } = flanks(parts[i - 1]!, parts[i]!);
    if (open !== null && closes) {
      out = `${out.slice(0, open)}<${tag}>${out.slice(open + mark.length)}</${tag}>`;
      open = null;
    } else {
      if (open === null && opens) open = out.length;
      out += mark;
    }
    out += parts[i]!;
  }
  return out;
}

/** `drawn` holds the pictures the reply shows; without it the words are a table's cell: a linked picture stays a link, and `<br>` breaks the line. */
function inline(source: string, opts: MdOptions = {}, drawn?: Set<string>): string {
  const slots: string[] = [];
  const stash = (html: string) => `\x00${slots.push(html) - 1}\x00`;
  /** A target as written, its escaped characters read; null when it holds markup already made, which has no place in an attribute. */
  const target = (raw: string): string | null => {
    const said = backslashes(raw.replace(/\x00(\d+)\x00/g, (_, index: string) => slots[Number(index)] ?? ""));
    return said.includes("<") ? null : said;
  };
  /** Where markup already made begins in an address, which ends there; its length without any. */
  const markupAt = (url: string) => [...url.matchAll(/\x00(\d+)\x00/g)].find((m) => slots[Number(m[1])]?.includes("<"))?.index ?? url.length;
  const link = (url: string, label: string) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  /** A picture's address: an http(s) URL as written, a path on the agent's machine through `localImage`. */
  const imageSrc = (raw: string): string | null => {
    if (/^https?:\/\//i.test(raw)) return raw;
    const path = filePath(unescape(raw));
    const local = IMAGE_PATH.test(path) && fileTarget(path) ? opts.localImage?.(path) : null;
    return local ? escape(local) : null;
  };
  const picture = (src: string, alt: string) => `<a class="md-img" href="${src}" target="_blank" rel="noopener noreferrer"><img src="${src}" alt="${alt}" loading="lazy"></a>`;
  /** A file by its name: a button where it opens, else a link that saves it; `html` null when it does neither here. */
  const file = (named: string, label: string): { html: string | null; path: string } | null => {
    const found = fileTarget(named);
    if (!found) return null;
    const path = escape(found.path);
    if (opts.opensFile?.(found.path)) return { path, html: `<button type="button" class="md-file" title="${path}" data-file="${path}"${found.line ? ` data-line="${found.line}"` : ""}>${label}</button>` };
    const saved = FOLDER.test(found.path) ? null : opts.localFile?.(found.path);
    return { path, html: saved ? `<a class="md-file" href="${escape(saved)}" title="${path}" download>${label}</a>` : null };
  };
  /** Whether words with spaces where a target stands are a path: `my files/a b.pdf`, not `rows[i](a, b.count)`. */
  const loosePath = (raw: string) => {
    const path = fileTarget(filePath(unescape(raw)))?.path;
    return !!path && /\.[a-z\d]{1,8}$/i.test(path) && (/[\\/]/.test(path) || IMAGE_PATH.test(path));
  };
  // A slot may hold earlier ones: code in a link's label.
  const restore = (html: string): string => html.replace(/\x00(\d+)\x00/g, (_, index: string) => restore(slots[Number(index)] ?? ""));
  const coded = escape(source).replace(CODE, (_, _ticks, code: string) => stash(`<code dir="ltr">${code}</code>`));
  const lined = drawn ? coded : coded.replace(/&lt;br\s*\/?&gt;/gi, () => stash("<br>"));
  const text = keepPaths(stashMath(lined, stash), BACKSLASH)
    .replace(ESCAPED, (_, c: string) => stash(c))
    .replace(PICTURE, (whole, alt: string, spaced: string | undefined, bare: string | undefined, loose: string | undefined) => {
      const raw = target(spaced ?? bare ?? loose!);
      if (!raw || (loose && !loosePath(raw))) return whole;
      const src = imageSrc(raw);
      if (src) return stash(picture(src, alt));
      // One the page does not draw, an SVG (it may hold scripts), is saved as a file.
      const named = filePath(unescape(raw));
      const saved = IMAGE_PATH.test(named) ? null : file(named, alt || escape(named.split(/[\\/]/).at(-1)!));
      return saved?.html ? stash(saved.html) : whole;
    })
    // An address, or a file by its name: the path is its title.
    // A picture on the agent's machine is shown below its name: some agents only link what they drew.
    .replace(LINK, (whole, label: string, spaced: string | undefined, bare: string | undefined, loose: string | undefined, at: number, all: string) => {
      const raw = target(spaced ?? bare ?? loose!);
      if (!raw || all[at - 1] === "!" || (loose && !loosePath(raw))) return whole;
      if (/^https?:/.test(raw)) return stash(link(raw, label));
      const named = filePath(unescape(raw));
      const src = IMAGE_PATH.test(named) ? imageSrc(raw) : null;
      if (src) {
        const draw = drawn && !drawn.has(named);
        drawn?.add(named);
        return stash(draw ? `${link(src, label)}${picture(src, "")}` : link(src, label));
      }
      const found = file(named, label);
      return found ? stash(found.html ?? `<span class="md-file" title="${found.path}">${label}</span>`) : whole;
    })
    .replace(BARE_URL, (url) => { const clean = trimUrl(url.slice(0, markupAt(url))); return stash(link(clean, clean)) + url.slice(clean.length); })
;
  return backslashes(restore(between(between(text, "**", "strong"), "~~", "del")
    .replace(UNDERSCORED, "$1<strong>$2</strong>")
    .replace(STARRED, "$1<em>$2</em>")
    .replace(/(^|\s)_([^_]+)_(?=\s|[.,!?]|$)/g, "$1<em>$2</em>")));
}
function cells(line: string): string[] {
  const row: string[] = [];
  let escaped = false;
  for (const part of hidePipes(line.trim().replace(/^\|/, "")).split("|")) {
    if (escaped) row[row.length - 1] += `|${part}`;
    else row.push(part);
    escaped = part.endsWith("\\");
  }
  if (row.length > 1 && !row.at(-1)) row.pop();
  return row.map((s) => showPipes(s).trim());
}
const listItem = /^(\s*)([-+*]|\d+[.)])\s+(.*)$/;
/** What opens a code block; with a backtick after them, three are inline code (```` ```npm install``` ````). */
const FENCE = /^(`{3,}(?=[^`]*$)|~{3,})(.*)$/;
const columns = (space: string) => space.replace(/\t/g, "    ").length;

/**
 * The code block that begins at `lines[at]`, or null: its code without the indent of its fence (a list's), and its last line (`end`).
 * One that opens on a list item's own line (`1. ```sh`) is moved to the next, so the item is read first and the block after it.
 */
export function fencedAt(lines: string[], at: number): { info: string; code: string; end: number; closed: boolean } | null {
  const line = lines[at]!;
  const indent = columns(/^\s*/.exec(line)![0]);
  const fence = FENCE.exec(line.trim());
  if (!fence) {
    const item = listItem.exec(line);
    if (item && FENCE.test(item[3]!.trim())) {
      const before = line.slice(0, line.length - item[3]!.length);
      lines.splice(at, 1, before, `${" ".repeat(columns(before))}${item[3]!}`);
    }
    return null;
  }
  const marker = fence[1]!;
  const close = new RegExp(`^(\\s*)${marker[0]}{${marker.length},}\\s*$`);
  const code: string[] = [];
  let end = at + 1;
  for (; end < lines.length; end++) {
    const closing = close.exec(lines[end]!);
    // One further in belongs to the code: a list with a block of its own, shown as Markdown.
    if (closing && columns(closing[1]!) <= indent + 3) break;
    let cut = 0;
    for (let width = 0; width < indent && /[ \t]/.test(lines[end]![cut] ?? ""); cut++) width += lines[end]![cut] === "\t" ? 4 : 1;
    code.push(lines[end]!.slice(cut));
  }
  return { info: fence[2]!.trim(), code: code.join("\n"), end, closed: end < lines.length };
}
const RULE = /^(-{3,}|\*{3,}|_{3,})$/;
const HEADING = /^(#{1,6})\s+(.+)$/;
/** What begins a quote, its space left out too; `>90%` and `>= 3` are words. */
const QUOTE = /^>(?![=\d])/;
/** Quotes in quotes go no deeper. */
const MAX_QUOTES = 8;
/** The cells of the line under a table's header, as many as it has; null when the two begin no table. One dash is enough, but alone it is a list's (`- `). */
function separatorsOf(header: string, line = ""): string[] | null {
  if (!header.includes("|") || !(line.includes("|") || line.includes("---")) || listItem.test(line)) return null;
  const row = cells(line);
  return row.every((c) => /^:?-+:?$/.test(c)) && row.length === cells(header).length ? row : null;
}

/** What a line does with bold text: whether some is open at its end, and whether it closes what a line before it opened (`within`). */
function boldOf(line: string, within: boolean): { open: boolean; closes: boolean } {
  const parts = keepPaths(line.trim().replace(CODE, "x"), BACKSLASH).replace(ESCAPED, "x").replace(BARE_URL, "x").split("**");
  let open = within;
  let closes = false;
  for (let i = 1; i < parts.length; i++) {
    const mark = flanks(parts[i - 1]!, parts[i]!);
    if (open && mark.closes) {
      open = false;
      closes = true;
    } else if (!open && mark.opens) open = true;
  }
  return { open, closes: closes && within };
}

/** Bold text that goes on over the lines of a paragraph, each a paragraph here: every line of it gets marks of its own. */
function boldByLine(lines: string[], from: number): void {
  if (!lines[from]!.includes("**") || !boldOf(lines[from]!, false).open) return;
  for (let k = from + 1; k < lines.length; k++) {
    const t = lines[k]!.trim();
    if (!t || FENCE.test(t) || RULE.test(t) || HEADING.test(t) || QUOTE.test(t) || listItem.test(lines[k]!) || separatorsOf(t, lines[k + 1])) return;
    if (!t.includes("**")) continue;
    if (!boldOf(t, true).closes) return;
    lines[from] = `${lines[from]!.trimEnd()}**`;
    for (let j = from + 1; j < k; j++) lines[j] = `**${lines[j]!.trim()}**`;
    lines[k] = `**${t}`;
    return;
  }
}

/**
 * Small streaming-friendly renderer, shared by final replies and individual work messages. Each block takes its
 * direction from its first words (`dir="auto"`); code reads from the left and has no say in it.
 */
export const mdHtml = (reply: string, opts: MdOptions = {}): string =>
  // The answers a reply offers are the shell's buttons (space/agents/choices.ts), never words.
  mdBlocks(splitChoices(reply).text, opts).join("");

/** The same by its blocks, one element each (a list, a table, a paragraph): as a reply is written only the last of them change. */
export function mdBlocks(source: string, opts: MdOptions = {}): string[] {
  const drawn = new Set(Array.from(source.matchAll(PICTURE_SOURCE), (m) => filePath((m[1] ?? m[2])!)));
  return blocksOf(source.split("\n"), opts, drawn, 0);
}

/** `quotes`: how many these lines stand in. */
function blocksOf(lines: string[], opts: MdOptions, drawn: Set<string>, quotes: number): string[] {
  const blocks: string[] = [];
  let out = "";
  const lists: { indent: number; tag: "ol" | "ul" }[] = [];
  const closeList = () => { const list = lists.pop()!; out += `</li></${list.tag}>`; };
  /** Ends the block before the next one begins. */
  const closeLists = () => {
    while (lists.length) closeList();
    if (out) blocks.push(out);
    out = "";
  };
  for (let i = 0; i < lines.length; i++) {
    const fence = fencedAt(lines, i);
    if (fence) {
      closeLists();
      out += `<pre>${escape(fence.code)}</pre>`;
      i = fence.end;
      continue;
    }
    const math = mathBlockAt(lines, i, escape);
    if (math) {
      closeLists();
      out += math.html;
      i = math.end;
      continue;
    }
    let line = lines[i]!;
    let t = line.trim();
    const separators = separatorsOf(line, lines[i + 1]);
    if (separators) {
      closeLists();
      const headers = cells(line);
      const cell = (value: string, index: number, tag: string) => {
        const sep = separators[index]!;
        const align = sep.startsWith(":") && sep.endsWith(":") ? "center" : sep.endsWith(":") ? "right" : sep.startsWith(":") ? "left" : "";
        return `<${tag}${align && ` style="text-align:${align}"`}>${inline(value, opts)}</${tag}>`;
      };
      out += `<div class="tblwrap" dir="auto"><table><thead><tr>${headers.map((c, j) => cell(c, j, "th")).join("")}</tr></thead><tbody>`;
      i++;
      while (i + 1 < lines.length && lines[i + 1]!.includes("|") && lines[i + 1]!.trim()) {
        const row = cells(lines[++i]!);
        out += `<tr>${headers.map((_, j) => cell(row[j] ?? "", j, "td")).join("")}</tr>`;
      }
      out += "</tbody></table></div>";
      continue;
    }
    if (!t) continue;
    if (RULE.test(t)) { closeLists(); out += "<hr>"; continue; }
    if (QUOTE.test(t) && quotes < MAX_QUOTES) {
      closeLists();
      const said: string[] = [];
      for (; i < lines.length && lines[i]!.trim().startsWith(">"); i++) said.push(lines[i]!.trim().replace(/^> ?/, ""));
      i--;
      const inner = blocksOf(said, opts, drawn, quotes + 1);
      const only = inner.length === 1 ? /^<p dir="auto">([\s\S]*)<\/p>$/.exec(inner[0]!)?.[1] : undefined;
      if (inner.length) out += `<blockquote dir="auto">${only ?? inner.join("")}</blockquote>`;
      continue;
    }
    if (!HEADING.test(t)) {
      boldByLine(lines, i);
      line = lines[i]!;
      t = line.trim();
    }
    const item = listItem.exec(line);
    if (item) {
      const indent = columns(item[1]!);
      const tag = /^\d/.test(item[2]!) ? "ol" : "ul";
      while (lists.length && lists.at(-1)!.indent > indent) closeList();
      if (lists.length && lists.at(-1)!.indent === indent && lists.at(-1)!.tag !== tag) closeList();
      if (lists.at(-1)?.indent === indent) out += "</li><li>";
      else {
        if (!lists.length) closeLists();
        out += `<${tag} dir="auto"${tag === "ol" ? ` start="${parseInt(item[2]!, 10)}"` : ""}><li>`;
        lists.push({ indent, tag });
      }
      out += inline(item[3]!, opts, drawn);
      continue;
    }
    closeLists();
    const heading = HEADING.exec(t);
    if (heading) out += `<h${heading[1]!.length} dir="auto">${inline(heading[2]!, opts, drawn)}</h${heading[1]!.length}>`;
    else out += `<p dir="auto">${inline(t, opts, drawn)}</p>`;
  }
  closeLists();
  return blocks;
}
