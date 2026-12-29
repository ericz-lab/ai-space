import { splitChoices } from "../space/agents/choices.ts";

// Escape before emitting markup. User-supplied HTML and non-HTTP links stay inert.
const escape = (s: string) => s.replace(/[&<>"\x00]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "\x00": "" })[c]!);
export const BARE_URL = /https?:\/\/[^\s<>　-〿一-鿿＀-￯]+/g;
// Trailing punctuation, and `&gt;` `&lt;` `&quot;` whole when the text was escaped first (`<https://…>`).
export const trimUrl = (u: string) => u.replace(/(?:[),.;:!?'"*]|&(?:gt|lt|quot);)+$/, "");
/**
 * Where a picture the reply names by its path on the agent's machine is fetched from
 * (`/api/agents/:app/:agent/sessions/:sid/image?path=`), or null when it cannot be: the
 * renderer then leaves `![alt](/path.png)` as the text it is.
 */
export type LocalImage = (path: string) => string | null;
/** Whether a file a reply names can be opened here: its reference is then a button with `data-file` and `data-line`. */
export type OpensFile = (path: string) => boolean;
export type MdOptions = { localImage?: LocalImage; opensFile?: OpensFile };

/** A link's target that is a file on the agent's machine, `:12` or `#L12` its line; null for an address, an anchor or anything else. */
export function fileTarget(raw: string): { path: string; line?: number } | null {
  const [, path = "", colon, hash] = /^(.*?)(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)?$/.exec(raw) ?? [];
  if (!path || /^(?:[a-z][a-z\d+.-]*:|\/\/|[#?])/i.test(path) || !/[/.]/.test(path)) return null;
  const line = Number(colon ?? hash);
  return line ? { path, line } : { path };
}

/** The path a `file:` address names on the agent's machine; anything else as it is. */
export function filePath(raw: string): string {
  const path = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(raw)?.[1];
  if (path === undefined) return raw;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

const IMAGE_PATH = /^\/[^\0]*\.(?:png|jpe?g|gif|webp)$/i;
// `escape` turned `&` into `&amp;`: a path or URL inside the Markdown is read back before it is used.
const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** `drawn` holds the pictures the reply shows; without it, as in a table, a linked picture stays a link. */
function inline(source: string, opts: MdOptions = {}, drawn?: Set<string>): string {
  const slots: string[] = [];
  const stash = (html: string) => `\x00${slots.push(html) - 1}\x00`;
  const link = (url: string, label: string) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  /** A picture's address: an http(s) URL as written, a path on the agent's machine through `localImage`. */
  const imageSrc = (raw: string): string | null => {
    if (/^https?:\/\//i.test(raw)) return raw;
    const path = filePath(unescape(raw));
    const local = IMAGE_PATH.test(path) ? opts.localImage?.(path) : null;
    return local ? escape(local) : null;
  };
  const picture = (src: string, alt: string) => `<a class="md-img" href="${src}" target="_blank" rel="noopener noreferrer"><img src="${src}" alt="${alt}" loading="lazy"></a>`;
  // A slot may hold earlier ones: code in a link's label.
  const restore = (html: string): string => html.replace(/\x00(\d+)\x00/g, (_, index: string) => restore(slots[Number(index)] ?? ""));
  return restore(escape(source)
    .replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, _ticks, code: string) => stash(`<code>${code}</code>`))
    .replace(/\\([\\`*{}_\[\]()#+.!|>-])/g, (_, c: string) => stash(c))
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (whole, alt: string, raw: string) => {
      const src = imageSrc(raw);
      return src ? stash(picture(src, alt)) : whole;
    })
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, label: string, url: string) => stash(link(url, label)))
    // A file, by its name: the path is its title. In angle brackets the path may hold spaces.
    // A picture on the agent's machine is shown below its name: some agents only link what they drew.
    .replace(/(?<!!)\[([^\]]+)\]\((?:&lt;((?:(?!&gt;)[^)])+)&gt;|([^)\s]+))\)/g, (whole, label: string, spaced: string | undefined, bare: string | undefined) => {
      const raw = spaced ?? bare!;
      const named = filePath(unescape(raw));
      const src = named.startsWith("/") ? imageSrc(raw) : null;
      if (src) {
        const draw = drawn && !drawn.has(named);
        drawn?.add(named);
        return stash(draw ? `${link(src, label)}${picture(src, "")}` : link(src, label));
      }
      const file = fileTarget(named);
      if (!file) return whole;
      const path = escape(file.path);
      if (!opts.opensFile?.(file.path)) return stash(`<span class="md-file" title="${path}">${label}</span>`);
      return stash(`<button type="button" class="md-file" title="${path}" data-file="${path}"${file.line ? ` data-line="${file.line}"` : ""}>${label}</button>`);
    })
    .replace(BARE_URL, (url) => { const clean = trimUrl(url); return stash(link(clean, clean)) + url.slice(clean.length); })
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/(^|\s)_([^_]+)_(?=\s|[.,!?]|$)/g, "$1<em>$2</em>"));
}
function cells(line: string): string[] {
  const parts = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/);
  return parts.map((s) => s.trim());
}
const listItem = /^(\s*)([-+*]|\d+[.)])\s+(.*)$/;

/** Small streaming-friendly renderer, shared by final replies and individual work messages. */
export const mdHtml = (source: string, opts: MdOptions = {}): string => mdBlocks(source, opts).join("");

/** The same by its blocks, one element each (a list, a table, a paragraph): as a reply is written only the last of them change. */
export function mdBlocks(reply: string, opts: MdOptions = {}): string[] {
  // The answers a reply offers are the shell's buttons (space/agents/choices.ts), never words.
  const source = splitChoices(reply).text;
  const lines = source.split("\n");
  const drawn = new Set(Array.from(source.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g), (m) => filePath(m[1]!)));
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
    const line = lines[i]!;
    const t = line.trim();
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(t);
    if (fence) {
      closeLists();
      const code: string[] = [];
      const marker = fence[1]!;
      while (++i < lines.length) {
        if (new RegExp(`^${marker[0]}{${marker.length},}\\s*$`).test(lines[i]!.trim())) break;
        code.push(lines[i]!);
      }
      out += `<pre>${escape(code.join("\n"))}</pre>`;
      continue;
    }
    const separators = cells(lines[i + 1] ?? "");
    if (line.includes("|") && separators.length && separators.every((c) => /^:?-{3,}:?$/.test(c))) {
      closeLists();
      const headers = cells(line);
      if (headers.length === separators.length) {
        const cell = (value: string, index: number, tag: string) => {
          const sep = separators[index]!;
          const align = sep.startsWith(":") && sep.endsWith(":") ? "center" : sep.endsWith(":") ? "right" : "left";
          return `<${tag} style="text-align:${align}">${inline(value, opts)}</${tag}>`;
        };
        out += `<div class="tblwrap"><table><thead><tr>${headers.map((c, j) => cell(c, j, "th")).join("")}</tr></thead><tbody>`;
        i++;
        while (i + 1 < lines.length && lines[i + 1]!.includes("|") && lines[i + 1]!.trim()) {
          const row = cells(lines[++i]!);
          out += `<tr>${headers.map((_, j) => cell(row[j] ?? "", j, "td")).join("")}</tr>`;
        }
        out += "</tbody></table></div>";
        continue;
      }
    }
    if (!t) continue;
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { closeLists(); out += "<hr>"; continue; }
    const item = listItem.exec(line);
    if (item) {
      const indent = item[1]!.replace(/\t/g, "    ").length;
      const tag = /^\d/.test(item[2]!) ? "ol" : "ul";
      while (lists.length && lists.at(-1)!.indent > indent) closeList();
      if (lists.length && lists.at(-1)!.indent === indent && lists.at(-1)!.tag !== tag) closeList();
      if (lists.at(-1)?.indent === indent) out += "</li><li>";
      else {
        if (!lists.length) closeLists();
        out += `<${tag}${tag === "ol" ? ` start="${parseInt(item[2]!, 10)}"` : ""}><li>`;
        lists.push({ indent, tag });
      }
      out += inline(item[3]!, opts, drawn);
      continue;
    }
    closeLists();
    const heading = /^(#{1,6})\s+(.+)$/.exec(t);
    if (heading) out += `<h${heading[1]!.length}>${inline(heading[2]!, opts, drawn)}</h${heading[1]!.length}>`;
    else if (t.startsWith("> ")) out += `<blockquote>${inline(t.slice(2), opts, drawn)}</blockquote>`;
    else out += `<p>${inline(t, opts, drawn)}</p>`;
  }
  closeLists();
  return blocks;
}
