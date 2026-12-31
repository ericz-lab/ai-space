/**
 * A small Markdown renderer for the answers, with no dependency: headings,
 * lists, tables, quotes, rules, fenced code, bold, italics, inline code,
 * images and links. Everything is escaped first, so an answer cannot inject
 * markup. Images may point to the app's own origin (`/…`) or https.
 */
export const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** Bold and italics over escaped text. */
const emphasis = (s: string): string =>
  s
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<i>$2</i>");

/**
 * Code, images and links are set aside as `\0n\0` slots once written (as in ../chat-markdown.ts), so
 * no later replacement scans what they hold: `**` in code, a `[…](…)` inside an alt, or a `*` or
 * backtick inside a URL, stays text.
 */
function inline(s: string): string {
  const slots: string[] = [];
  const stash = (html: string) => `\x00${slots.push(html) - 1}\x00`;
  /** Code as it was written, by its slot: what stood between backticks in an attribute is no code. */
  const codes = new Map<string, string>();
  const written = (attr: string) => attr.replace(/\x00\d+\x00/g, (slot) => codes.get(slot) ?? slot);
  const restore = (h: string): string => h.replace(/\x00(\d+)\x00/g, (_, i: string) => restore(slots[Number(i)] ?? ""));
  return restore(
    emphasis(
      esc(s)
        .replace(/\x00/g, "")
        .replace(/`([^`]+)`/g, (raw, code: string) => {
          const slot = stash(`<code>${code}</code>`);
          codes.set(slot, raw);
          return slot;
        })
        .replace(/!\[([^\]]*)\]\(((?:\/|https?:)(?:[^)\s"\x00]|\x00\d+\x00)+)\)/g, (whole, alt: string, at: string) => {
          const src = written(at);
          return src.includes("\x00") ? whole : stash(`<img src="${src}" alt="${written(alt)}" loading="lazy">`);
        })
        .replace(/\[([^\]]+)\]\((https?:(?:[^)\s"\x00]|\x00\d+\x00)+)\)/g, (whole, label: string, to: string) => {
          const href = written(to);
          return href.includes("\x00") ? whole : stash(`<a href="${href}" target="_blank" rel="noopener">${emphasis(label)}</a>`);
        }),
    ),
  );
}

function table(rows: string[][]): string {
  const [h, ...body] = rows;
  return `<div class="sc-tbl"><table><thead><tr>${(h ?? []).map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

export function renderMd(src: string): string {
  let out = "";
  let list: "ul" | "ol" | null = null;
  let tbl: string[][] | null = null;
  let fence: string[] | null = null;
  let para: string[] = [];
  const closePara = () => { if (para.length) { out += `<p>${para.map(inline).join("<br>")}</p>`; para = []; } };
  const closeList = () => { if (list) { out += `</${list}>`; list = null; } };
  const closeTable = () => { if (tbl) { out += table(tbl); tbl = null; } };
  const openList = (tag: "ul" | "ol", first = 1) => { if (list !== tag) { closeList(); out += first === 1 ? `<${tag}>` : `<${tag} start="${first}">`; list = tag; } };

  for (const line of String(src ?? "").split("\n")) {
    const t = line.trim();
    // A backtick after the opening ones on their line: code within the line, not a fence.
    if (fence === null ? /^`{3,}[^`]*$/.test(t) : t.startsWith("```")) {
      if (fence === null) { closePara(); closeList(); closeTable(); fence = []; }
      else { out += `<pre><code>${esc(fence.join("\n"))}</code></pre>`; fence = null; }
      continue;
    }
    if (fence !== null) { fence.push(line); continue; }
    if (t.startsWith("|") && t.endsWith("|") && t.length > 2) {
      closePara(); closeList();
      if (!tbl) tbl = [];
      if (!/^\|[\s:|-]+\|$/.test(t)) tbl.push(t.slice(1, -1).split("|").map((c) => inline(c.trim())));
      continue;
    }
    closeTable();
    if (!t) { closePara(); closeList(); continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { closePara(); closeList(); out += "<hr>"; continue; }
    const h = /^(#{1,6})\s+(.*)$/.exec(t);
    if (h) { closePara(); closeList(); const n = Math.min(4, h[1]!.length + 1); out += `<h${n}>${inline(h[2]!)}</h${n}>`; continue; }
    if (t.startsWith(">")) { closePara(); closeList(); out += `<blockquote>${inline(t.replace(/^>\s?/, ""))}</blockquote>`; continue; }
    if (/^[-*+] \[[ xX]\] /.test(t)) { closePara(); openList("ul"); out += `<li class="sc-task ${/\[[xX]\]/.test(t) ? "sc-done" : ""}">${inline(t.slice(6))}</li>`; continue; }
    if (/^[-*+] /.test(t)) { closePara(); openList("ul"); out += `<li>${inline(t.slice(2))}</li>`; continue; }
    if (/^\d+\. /.test(t)) { closePara(); openList("ol", parseInt(t, 10)); out += `<li>${inline(t.replace(/^\d+\. /, ""))}</li>`; continue; }
    if (/^!\[[^\]]*\]\([^)]+\)$/.test(t)) { closePara(); closeList(); out += `<figure>${inline(t)}</figure>`; continue; }
    closeList();
    para.push(t);
  }
  if (fence !== null) out += `<pre><code>${esc(fence.join("\n"))}</code></pre>`;
  closePara(); closeList(); closeTable();
  return out;
}
