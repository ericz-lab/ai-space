/**
 * A web page as text a model reads: headings, lists, links, tables and code in Markdown's marks; no scripts, menus or
 * footers. Bun's `HTMLRewriter` reads the page as a stream of tags, not as a tree, so a tag that is never closed only
 * costs its own mark.
 */

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", bull: "•", middot: "·", copy: "©", reg: "®", trade: "™", times: "×", rarr: "→", larr: "←", uarr: "↑", darr: "↓", deg: "°", euro: "€", pound: "£", yen: "¥", cent: "¢", sect: "§", para: "¶", plusmn: "±", frac12: "½", ne: "≠", le: "≤", ge: "≥", infin: "∞", check: "✓", ensp: " ", emsp: " ", thinsp: " ", zwnj: "", zwj: "", shy: "", eacute: "é", egrave: "è", agrave: "à", ccedil: "ç", uuml: "ü", ouml: "ö", auml: "ä", szlig: "ß", ntilde: "ñ" };

export function decodeEntities(s: string): string {
  return s.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,30}));/g, (all, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name) return NAMED[name] ?? NAMED[name.toLowerCase()] ?? all;
    const code = dec ? Number(dec) : parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
  });
}

const DROPPED = "script, style, noscript, svg, template, iframe, object, select, nav, footer, dialog";
const BLOCKS = "p, div, section, article, main, header, aside, ul, ol, dl, dt, dd, table, blockquote, figure, figcaption, form, details, summary, address, fieldset";
/** The page's own part is taken alone when it has at least this much. */
const ENOUGH = 400;

export async function htmlToText(html: string, base: string): Promise<{ title: string; text: string }> {
  let title = "", inTitle = false, dropped = 0, pre = 0, main = 0;
  const all: string[] = [], own: string[] = [];
  const put = (s: string) => {
    if (dropped) return;
    all.push(s);
    if (main) own.push(s);
  };
  const lists: { ordered: boolean; n: number }[] = [];
  const address = (href: string | null) => {
    if (!href || /^(#|javascript:|data:|mailto:)/i.test(href)) return null;
    return URL.parse(decodeEntities(href), base)?.href ?? null;
  };
  const wrap = (selector: string, before: string, after: string) => ({
    selector,
    element(e: HTMLRewriterTypes.Element) {
      put(before);
      if (!e.selfClosing) e.onEndTag(() => put(after));
    },
  });
  const rewriter = new HTMLRewriter()
    .on("title", {
      element(e) {
        inTitle = !title;
        e.onEndTag(() => void (inTitle = false));
      },
    })
    .on(DROPPED, {
      element(e) {
        if (e.selfClosing) return;
        dropped++;
        e.onEndTag(() => void dropped--);
      },
    })
    .on("main, article, [role=main]", {
      element(e) {
        main++;
        e.onEndTag(() => void main--);
      },
    })
    .on("pre", {
      element(e) {
        put("\n\n```\n");
        pre++;
        e.onEndTag(() => {
          pre--;
          put("\n```\n\n");
        });
      },
    })
    .on("code", {
      element(e) {
        if (pre) return;
        put("`");
        e.onEndTag(() => put("`"));
      },
    })
    .on("ul, ol", {
      element(e) {
        lists.push({ ordered: e.tagName === "ol", n: 0 });
        e.onEndTag(() => void lists.pop());
      },
    })
    .on("li", {
      element() {
        const list = lists.at(-1);
        put(`\n${"  ".repeat(Math.max(0, lists.length - 1))}${list?.ordered ? `${++list.n}.` : "-"} `);
      },
    })
    .on("a[href]", {
      element(e) {
        const href = address(e.getAttribute("href"));
        if (!href) return;
        put("[");
        e.onEndTag(() => put(`](${href})`));
      },
    })
    .on("img[alt]", {
      element(e) {
        const alt = e.getAttribute("alt")?.trim();
        if (alt) put(`[picture: ${decodeEntities(alt)}]`);
      },
    })
    .on("br", { element: () => put("\n") })
    .on("hr", { element: () => put("\n\n---\n\n") })
    .on("tr", { element: () => put("\n") })
    .on("td, th", { element: () => put(" | ") });
  for (const { selector, element } of [...[1, 2, 3, 4, 5, 6].map((n) => wrap(`h${n}`, `\n\n${"#".repeat(n)} `, "\n\n")), wrap(BLOCKS, "\n\n", "\n\n")]) rewriter.on(selector, { element });
  rewriter.onDocument({
    text(t) {
      if (inTitle) title += t.text;
      else if (pre) put(t.text);
      else if (t.text) put(t.text.replace(/\s+/g, " "));
    },
  });
  await rewriter.transform(new Response(html)).text();
  const mine = own.join("");
  return { title: decodeEntities(title).replace(/\s+/g, " ").trim(), text: tidy(mine.trim().length >= ENOUGH ? mine : all.join("")) };
}

/** One empty line at most, no spaces at the ends of lines, no links without words; code stays as it is. */
function tidy(s: string): string {
  return decodeEntities(
    s
      .split("```")
      .map((part, i) => (i % 2 ? part : part.replace(/\[\s*\]\([^)]*\)/g, "").replace(/\[\s+/g, "[").replace(/\s+\]\(/g, "](").replace(/[ \t]+/g, " ").replace(/ *\n */g, (nl) => nl.replace(/^ +/, "").replace(/^\n +$/, "\n")).replace(/\n(?: ?\n)+/g, "\n\n").replace(/((?:^|\n) *(?:-|\d+\.)) *\n+/g, "$1 ")))
      .join("```"),
  )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
