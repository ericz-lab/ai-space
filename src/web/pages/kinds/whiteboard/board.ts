/**
 * A whiteboard on the pan and zoom plane: the board drawn once as SVG (src/kinds/whiteboard/svg.ts,
 * colours from CSS variables so it follows the theme), highlights for hover and selection, and a
 * bar at the bottom left with the frames outline (jump to a region, copy its link) and export
 * (SVG, PNG). Used by the pages port's whiteboard page (public.ts) and the app's viewer (index.ts).
 */
import { boundsOf, type Box, type PItem, type Placed } from "../../../../space/pages/kinds/whiteboard/layout.ts";
import { paletteCss, renderSvg } from "../../../../space/pages/kinds/whiteboard/svg.ts";
import { type Grab, node, PanZoom, svgIcon, type PanZoomText, type View } from "../../shared/panzoom.ts";
import { Layer } from "./layer.ts";
import "./whiteboard.css";

export type BoardText = PanZoomText & {
  frames: string; whole: string; untitled: string; noFrames: string; link: string;
  export: string; svg: string; png: string; exportFailed: string; items(n: number): string;
};

export function boardText(t: (k: string) => string): BoardText {
  return {
    zoomIn: t("whiteboard.zoomIn"), zoomOut: t("whiteboard.zoomOut"), fit: t("whiteboard.fit"), actual: t("whiteboard.actual"), zoom: t("whiteboard.zoom"),
    frames: t("whiteboard.frames"), whole: t("whiteboard.whole"), untitled: t("whiteboard.untitled"), noFrames: t("whiteboard.noFrames"),
    link: t("whiteboard.link"), export: t("whiteboard.export"), svg: t("whiteboard.svg"), png: t("whiteboard.png"),
    exportFailed: t("whiteboard.exportFailed"),
    items: (n) => (n === 1 ? t("whiteboard.items.one") : t("whiteboard.items").replace("{n}", String(n))),
  };
}

export type BoardOptions = {
  host: HTMLElement;
  doc: Placed;
  text: BoardText;
  /** An image file's URL. */
  src(file: string): string;
  /** The board's SVG export (`_k/board.svg` or `_k/board-dark.svg`) on the same origin as this page. */
  svgUrl(dark: boolean): string | Promise<string>;
  /** Drawn item by item, for a board that is edited (`show`). */
  live?: boolean;
  onGrab?(target: Element, at: { x: number; y: number }, e: PointerEvent): Grab | null;
  view?: View;
  onView?(): void;
  /** A press that did not move: the item under it (null: the board) and the board point. */
  onTap?(item: PItem | null, at: { x: number; y: number }): void;
  onHover?(item: PItem | null, at: { x: number; y: number }): void;
  /** Copy a link to a frame (the outline's link button); none: no button. */
  onLink?(item: PItem): void;
  onError?(text: string): void;
};

const ICON_FRAMES = '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M3.5 9h17M9 9v10.5"/>';
const ICON_EXPORT = '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19.5h14"/>';
const ICON_LINK = '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>';

let styled = false;

export class Whiteboard {
  readonly pz: PanZoom;
  private byId = new Map<string, PItem>();
  private layer: Layer | null = null;
  private box: Box | null = null;
  doc: Placed;
  private hover: HTMLElement;
  private sel: HTMLElement;
  private panel: HTMLElement;
  private menu: HTMLElement;

  constructor(private o: BoardOptions) {
    if (!styled) {
      // The palette as variables, light and dark, once per page.
      const s = document.createElement("style");
      s.textContent = paletteCss(".wb");
      document.head.append(s);
      styled = true;
    }
    this.doc = o.doc;
    for (const it of o.doc.items) this.byId.set(it.id, it);
    this.pz = new PanZoom({
      host: o.host,
      text: o.text,
      fitTop: 40,
      bounds: () => (this.layer ? (this.box ??= boundsOf(this.doc.items)) : this.doc.bounds),
      ...(o.onGrab ? { onGrab: o.onGrab } : {}),
      ...(o.view ? { view: o.view } : {}),
      onView: () => o.onView?.(),
      onTap: (target, at) => o.onTap?.(this.itemAt(target), at),
      onHover: (target, at) => o.onHover?.(target ? this.itemAt(target) : null, at),
    });
    this.pz.el.classList.add("wb");
    if (o.live) {
      this.layer = new Layer(this.pz.world, o.src);
      this.layer.draw(o.doc.items);
    } else this.pz.world.innerHTML = renderSvg(o.doc, { paint: "vars", hit: true, src: o.src });
    this.hover = node("div", "wb-hl");
    this.sel = node("div", "wb-hl wb-sel");
    this.hover.hidden = this.sel.hidden = true;
    this.pz.world.append(this.hover, this.sel);

    // The bar: frames outline and export.
    const bar = node("div", "pz-ui wb-bar");
    const frames = this.barButton(ICON_FRAMES, o.text.frames);
    const exp = this.barButton(ICON_EXPORT, o.text.export);
    this.panel = node("div", "wb-pop wb-outline");
    this.menu = node("div", "wb-pop wb-menu");
    this.panel.hidden = this.menu.hidden = true;
    this.panel.setAttribute("role", "menu");
    // A long outline scrolls instead of panning the board.
    this.panel.addEventListener("wheel", (e) => e.stopPropagation());
    this.menu.setAttribute("role", "menu");
    frames.addEventListener("click", () => {
      this.buildOutline();
      this.toggle(this.panel, frames);
    });
    exp.addEventListener("click", () => this.toggle(this.menu, exp));
    this.menu.append(
      this.menuItem(o.text.svg, () => void this.download("svg")),
      this.menuItem(o.text.png, () => void this.download("png")),
    );
    bar.append(frames, exp, this.panel, this.menu);
    this.pz.el.append(bar);
    document.addEventListener("pointerdown", this.onDocDown, true);
  }

  destroy() {
    document.removeEventListener("pointerdown", this.onDocDown, true);
    this.pz.destroy();
  }

  get view(): View {
    return this.pz.view;
  }

  /** The board as it is now (a live one), drawn. `drawn`: shown in its place, while words are being typed over one. */
  show(items: readonly PItem[], title = this.doc.title, drawn = items) {
    this.box = null;
    this.doc = { ...this.doc, title, items: items as PItem[] };
    this.byId = new Map(items.map((p) => [p.id, p]));
    this.layer?.draw(drawn);
  }

  /** One more way to export, in the export menu. */
  addExport(label: string, run: () => void) {
    this.menu.append(this.menuItem(label, run));
  }

  /** Room for one more button in the bar at the bottom left. */
  addButton(icon: string, label: string, run: () => void): HTMLButtonElement {
    const b = this.barButton(icon, label);
    b.removeAttribute("aria-haspopup");
    b.removeAttribute("aria-expanded");
    b.addEventListener("click", run);
    this.panel.before(b);
    return b;
  }

  item(id: string): PItem | undefined {
    return this.byId.get(id);
  }

  get items(): readonly PItem[] {
    return this.doc.items;
  }

  /** A board point on the screen, relative to the plane. */
  toScreen(x: number, y: number) {
    return this.pz.toScreen(x, y);
  }

  /** The item a pressed element belongs to (the topmost `[data-id]`); groups are never picked. */
  itemAt(target: Element): PItem | null {
    const g = target.closest?.("[data-id]");
    const id = g?.getAttribute("data-id");
    const it = id ? this.byId.get(id) : undefined;
    return it && it.type !== "group" ? it : null;
  }

  /** Bring an item into view: fit it (frames and big items), or centre on it at a readable zoom. */
  focus(id: string) {
    const it = this.byId.get(id);
    if (!it) return;
    const pad = it.type === "frame" ? 24 : 160;
    this.pz.fitBox({ x: it.x - pad, y: it.y - pad, w: it.w + pad * 2, h: it.h + pad * 2 }, it.type === "frame" ? 1.5 : 1.25);
  }

  /** Outline an item: on hover (comment mode) or as the selection; `accent` colours it. */
  mark(which: "hover" | "sel", it: PItem | null, accent?: string) {
    const el = which === "hover" ? this.hover : this.sel;
    if (!it) {
      el.hidden = true;
      return;
    }
    const b: Box = it;
    el.style.cssText = `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px${accent ? `;--wb-accent:${accent}` : ""}`;
    el.classList.toggle("round", it.type === "shape" && (it.shape === "ellipse" || it.shape === "pill"));
    el.hidden = false;
  }

  set commenting(on: boolean) {
    this.pz.el.classList.toggle("commenting", on);
    if (!on) this.mark("hover", null);
  }

  private barButton(icon: string, label: string) {
    const b = node("button", "wb-btn");
    b.type = "button";
    b.title = label;
    b.setAttribute("aria-haspopup", "menu");
    b.setAttribute("aria-expanded", "false");
    b.append(svgIcon(icon), node("span", "wb-btn-label", label));
    return b;
  }

  private menuItem(label: string, run: () => void, extra?: HTMLElement[]) {
    const row = node("div", "wb-row");
    const b = node("button", "wb-menu-item");
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.append(node("span", "wb-menu-text", label), ...(extra ?? []));
    b.addEventListener("click", () => {
      this.closeAll();
      run();
    });
    row.append(b);
    return row;
  }

  private buildOutline() {
    const t = this.o.text;
    const rows: HTMLElement[] = [this.menuItem(t.whole, () => this.pz.fit())];
    const frames = this.doc.items.filter((i) => i.type === "frame");
    const held = new Map<string, number>();
    for (const i of this.doc.items) if (i.frame && i.type !== "group") held.set(i.frame, (held.get(i.frame) ?? 0) + 1);
    const depth = (it: PItem) => {
      let d = 0;
      for (let f = it.frame; f; f = this.byId.get(f)?.frame) d++;
      return d;
    };
    for (const f of frames) {
      if (f.type !== "frame") continue;
      const row = this.menuItem(f.title || t.untitled, () => this.focus(f.id), [node("span", "wb-count", String(this.layer ? (held.get(f.id) ?? 0) : f.count))]);
      row.style.setProperty("--wb-indent", String(depth(f)));
      if (this.o.onLink) {
        const link = node("button", "wb-link");
        link.type = "button";
        link.title = t.link;
        link.setAttribute("aria-label", `${t.link}: ${f.title || t.untitled}`);
        link.append(svgIcon(ICON_LINK));
        link.addEventListener("click", () => {
          this.closeAll();
          this.o.onLink!(f);
        });
        row.append(link);
      }
      rows.push(row);
    }
    if (!frames.length) rows.push(node("div", "wb-empty", t.noFrames));
    this.panel.replaceChildren(node("div", "wb-pop-head", t.frames), ...rows);
  }

  private toggle(pop: HTMLElement, btn: HTMLElement) {
    const open = pop.hidden;
    this.closeAll();
    if (!open) return;
    pop.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    (pop.querySelector("button") as HTMLElement | null)?.focus();
  }

  private closeAll() {
    this.panel.hidden = this.menu.hidden = true;
    for (const b of this.pz.el.querySelectorAll(".wb-btn")) b.setAttribute("aria-expanded", "false");
  }

  private onDocDown = (e: PointerEvent) => {
    if ((!this.panel.hidden || !this.menu.hidden) && !(e.target as Element).closest?.(".wb-bar")) this.closeAll();
  };

  /** Whether the board is shown dark now (from the plane's background). */
  private dark(): boolean {
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(this.pz.el).backgroundColor);
    return m ? Number(m[1]) * 0.3 + Number(m[2]) * 0.59 + Number(m[3]) * 0.11 < 110 : false;
  }

  /** Hands a file named after the board to the browser. */
  offer(blob: Blob, ext: string) {
    const name = (this.doc.title || "board").replace(/[\\/:*?"<>|]+/g, " ").trim() || "board";
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${name}.${ext}`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  }

  private async download(kind: "svg" | "png") {
    try {
      const r = await fetch(await this.o.svgUrl(this.dark()));
      if (!r.ok) throw new Error(String(r.status));
      const svg = await r.text();
      const blob = kind === "svg" ? new Blob([svg], { type: "image/svg+xml" }) : await toPng(svg);
      this.offer(blob, kind);
    } catch (e) {
      console.error("[whiteboard] export", e);
      this.o.onError?.(this.o.text.exportFailed);
    }
  }
}

/** Draws an SVG (its pictures inside it) into a PNG, twice its size when that stays reasonable. */
async function toPng(svg: string): Promise<Blob> {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.decoding = "async";
    await new Promise<void>((ok, fail) => {
      img.onload = () => ok();
      img.onerror = () => fail(new Error("svg did not load"));
      img.src = url;
    });
    const w = img.naturalWidth || 1000;
    const h = img.naturalHeight || 1000;
    const s = Math.max(0.1, Math.min(2, 12000 / Math.max(w, h), Math.sqrt(60e6 / (w * h))));
    const c = document.createElement("canvas");
    c.width = Math.round(w * s);
    c.height = Math.round(h * s);
    const g = c.getContext("2d")!;
    g.drawImage(img, 0, 0, c.width, c.height);
    return await new Promise<Blob>((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error("png"))), "image/png"));
  } finally {
    URL.revokeObjectURL(url);
  }
}
