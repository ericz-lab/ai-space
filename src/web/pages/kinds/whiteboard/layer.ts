/**
 * A board being edited, drawn item by item: each item its own `<g>`, drawn again only when the item
 * is a new object, so a drag over a board of thousands redraws the few that move. It shows what
 * `renderSvg` shows (src/space/pages/kinds/whiteboard/svg.ts), from the same drawing of each item.
 */
import type { PItem } from "../../../../space/pages/kinds/whiteboard/layout.ts";
import { renderItems } from "../../../../space/pages/kinds/whiteboard/svg.ts";
import { placeChildren } from "../../place.ts";

const svg = <K extends keyof SVGElementTagNameMap>(tag: K) => document.createElementNS("http://www.w3.org/2000/svg", tag);
/** `it`: what is shown; `drawn`: what the SVG was made from, `it` before it was only moved. `hold`: a frame that cuts what it holds is followed by an SVG of its own with those items. */
type Drawn = { it: PItem; drawn: PItem; g: SVGGElement; hold?: SVGSVGElement };

/** The same item in another place: its SVG can be moved as it is. */
function onlyMoved(a: PItem, b: PItem): boolean {
  if (a.type !== b.type || a.type === "connector" || a.type === "stroke") return false;
  const keys = Object.keys(b);
  return keys.length === Object.keys(a).length && keys.every((k) => k === "x" || k === "y" || Object.is(a[k as keyof PItem], b[k as keyof PItem]));
}

export class Layer {
  readonly el = svg("svg");
  private drawn = new Map<string, Drawn>();
  private last: readonly PItem[] = [];

  constructor(host: HTMLElement, private src: (file: string) => string) {
    this.el.setAttribute("class", "wb-svg");
    this.el.setAttribute("width", "1");
    this.el.setAttribute("height", "1");
    host.append(this.el);
  }

  draw(items: readonly PItem[]) {
    const changed = items.filter((p) => this.drawn.get(p.id)?.it !== p);
    const same = items.length === this.last.length && items.every((p, i) => {
      const q = this.last[i]!;
      return p === q || (p.id === q.id && p.frame === q.frame && p.type === q.type && (p.type !== "frame" || q.type !== "frame" || p.clip === q.clip));
    });
    this.last = items;
    const drawing = renderItems(changed.filter((p) => {
      const d = this.drawn.get(p.id);
      return !d || !onlyMoved(d.drawn, p);
    }), { paint: "vars", hit: true, src: this.src });
    for (const it of changed) {
      const d = this.drawn.get(it.id) ?? { it, drawn: it, g: svg("g") };
      d.it = it;
      const made = drawing.get(it.id);
      if (made !== undefined) {
        d.drawn = it;
        d.g.innerHTML = made;
        d.g.removeAttribute("transform");
      } else d.g.setAttribute("transform", `translate(${it.x - d.drawn.x} ${it.y - d.drawn.y})`);
      if (it.type === "frame" && it.clip) {
        const h = (d.hold ??= svg("svg"));
        for (const [k, v] of [["x", it.x], ["y", it.y], ["width", it.w], ["height", it.h], ["viewBox", `${it.x} ${it.y} ${it.w} ${it.h}`]] as const) h.setAttribute(k, String(v));
      } else delete d.hold;
      this.drawn.set(it.id, d);
    }
    if (same) return;
    const top: Element[] = [];
    const held = new Map<Element, Element[]>();
    const here = new Set<string>();
    for (const it of items) {
      here.add(it.id);
      const d = this.drawn.get(it.id)!;
      const home = it.frame ? this.drawn.get(it.frame)?.hold : undefined;
      const list = home ? (held.get(home) ?? []) : top;
      list.push(d.g);
      if (d.hold) list.push(d.hold);
      if (home) held.set(home, list);
    }
    for (const [id, d] of this.drawn) {
      if (here.has(id)) {
        if (d.hold) placeChildren<Element>(d.hold, held.get(d.hold) ?? []);
      } else this.drawn.delete(id);
    }
    placeChildren<Element>(this.el, top);
  }
}
