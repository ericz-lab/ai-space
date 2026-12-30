/**
 * The docs kind in the app's viewer: the reader (reader.ts) in the stage, its tabs as parts, and
 * comments on its blocks or on words in them as item anchors (anchors.ts). Everything about
 * comments goes through the Surface it returns.
 */
import { topRightInset } from "../../shared/insets.ts";
import type { DocView } from "../../../../space/pages/kinds/docs/format.ts";
import type { Chip, Rect } from "../../types.ts";
import type { Tracked, WebKind } from "../types.ts";
import { chipOf, findWords, locate, nthAt, type Found, type TabModel, wholeWords } from "./anchors.ts";
import { Reader } from "./reader.ts";
import { STRINGS } from "./strings.ts";

const ICON_DOC = '<path d="M7 3.5h7l4.5 4.5v12.5H7a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 7 3.5Z"/><path d="M13.5 3.5V8.5h5M9 12.5h6M9 16h6"/>';

/** A DOM range over words in an element, by where they stand in its text. */
function rangeOf(el: HTMLElement, quote: string, nth: number): Range | null {
  const nodes: Text[] = [];
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) nodes.push(n as Text);
  const text = nodes.map((n) => n.data).join("");
  const at = findWords(text, quote, nth);
  if (!at) return null;
  const point = (off: number, end: boolean): [Text, number] => {
    let k = 0;
    for (const n of nodes) {
      if (off < k + n.length || (end && off === k + n.length)) return [n, off - k];
      k += n.length;
    }
    const last = nodes[nodes.length - 1]!;
    return [last, last.length];
  };
  const r = document.createRange();
  r.setStart(...point(at[0], false));
  r.setEnd(...point(at[1], true));
  return r;
}

/** The text of an element before a point in it (to count repeated words). */
function textBefore(el: HTMLElement, node: Node, offset: number): string {
  const r = document.createRange();
  r.selectNodeContents(el);
  r.setEnd(node, offset);
  return r.toString();
}

export const docs: WebKind = {
  id: "docs",
  marker: "doc.json",
  tag: "docs.tag",
  icon: ICON_DOC,
  strings: STRINGS,
  mount(ctx) {
    const doc = ctx.data as DocView;
    const kept = (ctx.previous ?? {}) as { tab?: string; scroll?: Record<string, number> };
    let ready = false;
    let commenting = false;
    let tracked: Tracked[] = [];
    let hovered: HTMLElement | null = null;
    const reader: Reader = new Reader({
      host: ctx.host,
      doc,
      text: (k) => ctx.t(k),
      fileUrl: (p) => ctx.publicUrl(p),
      mdUrl: (id) => ctx.publicUrl(`_k/md/${id}`),
      linkUrl: (hash) => `${ctx.site.url}${hash}`,
      print: () => void window.open(`${ctx.publicUrl("")}?print=1`, "_blank", "noopener"),
      ...(kept.tab ? { tab: kept.tab } : {}),
      ...(kept.scroll ? { scroll: kept.scroll } : {}),
      onView: () => {
        if (!ready) return;
        paint();
        ctx.events.changed();
      },
    });
    const model: TabModel[] = reader.tabs.map((t) => ({ id: t.id, title: t.title, file: t.file, blocks: t.blocks }));
    const found = new WeakMap<Chip, Found | null>();
    const find = (a: Chip): Found | null => {
      if (!found.has(a)) found.set(a, locate(model, a));
      return found.get(a)!;
    };
    const blockAt = (target: EventTarget | null): HTMLElement | null => {
      const e = (target as Element | null)?.closest?.("[data-b]") as HTMLElement | null;
      return e && reader.paper.contains(e) ? e : null;
    };
    const tabOf = (e: HTMLElement) => model.find((t) => t.id === (e.closest(".dc-tab") as HTMLElement | null)?.dataset.tab);

    /** The element and range an anchor is at in the shown tab; null: not on this version; undefined: on another tab. */
    const where = (a: Chip): { el: HTMLElement; range: Range | null } | null | undefined => {
      const f = find(a);
      if (!f) return null;
      if (f.tab !== reader.tab) return undefined;
      const el = reader.blockEl(f.tab, f.addr);
      if (!el) return null;
      const d = (a.data ?? {}) as { nth?: number };
      return { el, range: f.quote && a.quote ? rangeOf(el, wholeWords(a.quote), d.nth ?? 0) : null };
    };

    /** Quoted words of the shown anchors, highlighted (where the browser can). */
    const paint = () => {
      const hl = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
      const H = (globalThis as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
      if (!hl || !H) return;
      const ranges: Range[] = [];
      for (const { anchor } of tracked) {
        const w = anchor.kind === "item" && anchor.quote ? where(anchor) : null;
        if (w?.range) ranges.push(w.range);
      }
      if (ranges.length) hl.set("dc-quote", new H(...ranges));
      else hl.delete("dc-quote");
    };

    const pickBlock = (el: HTMLElement, x: number, y: number) => {
      const tab = tabOf(el);
      const b = tab?.blocks.find((x) => x.addr === el.dataset.b);
      if (!tab || !b) return;
      const r = el.getBoundingClientRect();
      ctx.events.pick(chipOf(tab, b, { x: r.width ? (x - r.left) / r.width : 0.5, y: r.height ? (y - r.top) / r.height : 0.5 }));
    };

    /** A selection inside one block becomes a comment on those words. */
    const pickSelection = (): boolean => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
      const range = sel.getRangeAt(0);
      const el = blockAt(range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement);
      if (!el) return false;
      const within = range.cloneRange();
      if (!el.contains(range.endContainer)) within.setEnd(el, el.childNodes.length);
      const quote = within.toString().replace(/\s+/g, " ").trim();
      if (!quote) return false;
      const tab = tabOf(el);
      const b = tab?.blocks.find((x) => x.addr === el.dataset.b);
      if (!tab || !b) return false;
      const before = textBefore(el, within.startContainer, within.startOffset).replace(/\s+/g, " ");
      const all = (el.textContent ?? "").replace(/\s+/g, " ");
      const nth = nthAt(all, quote, before.length);
      ctx.events.pick(chipOf(tab, b, { quote, nth, x: 1, y: 0 }));
      sel.removeAllRanges();
      return true;
    };

    let picked = false;
    const onPointerUp = () => {
      if (!commenting) return;
      // After the browser settles the selection.
      setTimeout(() => {
        if (pickSelection()) picked = true;
      }, 0);
    };
    const onClick = (e: MouseEvent) => {
      if (!commenting || !reader.paper.contains(e.target as Node)) return;
      e.preventDefault();
      e.stopPropagation();
      if (picked) {
        picked = false;
        return;
      }
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && pickSelection()) return;
      const el = blockAt(e.target);
      if (el) pickBlock(el, e.clientX, e.clientY);
    };
    const onMove = (e: PointerEvent) => {
      // Touch has no hover: only a mouse or pen outlines the block under it.
      const el = commenting && e.pointerType !== "touch" && e.type !== "pointerleave" ? blockAt(e.target) : null;
      if (el === hovered) return;
      hovered?.classList.remove("dc-hover");
      hovered = el;
      el?.classList.add("dc-hover");
    };
    const onDown = (e: PointerEvent) => {
      picked = false;
      if (commenting) return;
      if ((e.target as Element).closest?.("a,button,input,.dc-side,.dc-bar")) return;
      ctx.events.press();
    };
    // Touch: a selection made with the handles is picked once it rests.
    let selTimer = 0;
    const onSelection = () => {
      if (!commenting || !matchMedia("(pointer: coarse)").matches) return;
      clearTimeout(selTimer);
      selTimer = window.setTimeout(() => void pickSelection(), 700);
    };
    const root = reader.root;
    root.addEventListener("click", onClick, true);
    root.addEventListener("pointerup", onPointerUp);
    root.addEventListener("pointermove", onMove);
    root.addEventListener("pointerleave", onMove);
    root.addEventListener("pointerdown", onDown);
    document.addEventListener("selectionchange", onSelection);

    const part = (id: string) => {
      const t = reader.tabs.find((x) => x.id === id);
      return t ? { id: t.id, title: t.title, file: t.file, w: reader.paper.clientWidth, h: reader.paper.scrollHeight } : undefined;
    };

    ready = true;
    return {
      tipKey: "docs.tip",
      // On a narrow stage the tab bar runs along the top: docked pins start under it.
      insets: () => ({ top: topRightInset(ctx.host, ctx.host.querySelector(".dc-bar")) }),
      part,
      track: (list) => {
        tracked = list;
        paint();
      },
      rect: (a): Rect | null | undefined => {
        if (a.kind !== "item") return null;
        const w = where(a);
        if (!w) return w;
        const r = (w.range ?? w.el).getBoundingClientRect();
        if (!r.width && !r.height) return undefined;
        const host = ctx.host.getBoundingClientRect();
        return { x: r.left - host.left, y: r.top - host.top, w: r.width, h: r.height };
      },
      reveal: (a) => {
        const f = a.kind === "item" ? find(a) : null;
        if (!f) return;
        if (f.tab !== reader.tab) reader.show(f.tab);
        const el = reader.blockEl(f.tab, f.addr);
        if (el) reader.scrollTo(el, "smooth");
      },
      setCommenting: (on, accent) => {
        commenting = on;
        root.classList.toggle("dc-commenting", on);
        root.style.setProperty("--dc-accent", accent);
        if (!on) {
          hovered?.classList.remove("dc-hover");
          hovered = null;
        }
      },
      save: () => ({ tab: reader.tab, scroll: reader.scrollState() }),
      destroy: () => {
        document.removeEventListener("selectionchange", onSelection);
        clearTimeout(selTimer);
        (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.delete("dc-quote");
        reader.destroy();
      },
    };
  },
};
