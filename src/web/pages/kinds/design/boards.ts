/**
 * A design's boards on the pan and zoom plane: each board a live frame of its file at its own
 * size, with its title (and tools) above it, section headings, the canvas pages switcher, and
 * frames loaded once they come near the view. Each frame has a cover (web/shared/cover.ts), so
 * boards take no clicks here: "open alone" shows a board as a page of its own. Used by the pages
 * port's design page (public.ts) and the app's viewer (index.ts).
 */
import { bounds, HEADING_H, type Placed, type PlacedBoard } from "../../../../space/pages/kinds/design/format.ts";
import { cover, coverPart } from "../../shared/cover.ts";
import { node, PanZoom, svgIcon, type PanZoomText, type View } from "../../shared/panzoom.ts";
import "./design.css";

export type BoardsText = PanZoomText & { alone: string; link: string; pages: string };

export type BoardsOptions = {
  host: HTMLElement;
  doc: Placed;
  text: BoardsText;
  src(b: PlacedBoard): string;
  sandbox?: string;
  aloneHref(b: PlacedBoard): string;
  onLink?(b: PlacedBoard): void;
  /** More buttons in a board's title strip, before the built-in ones. */
  tools?(b: PlacedBoard): HTMLElement[];
  onView?(): void;
  onBoardClick?(b: PlacedBoard, x: number, y: number): void;
  onBoardHover?(b: PlacedBoard | null, x: number, y: number): void;
  onBackground?(): void;
  page?: string;
  view?: View;
};

const ICON_ALONE = '<path d="M14 4h6v6M20 4l-8 8"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>';
const ICON_LINK = '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>';

type Item = { b: PlacedBoard; el: HTMLElement; slot: HTMLElement; frame: HTMLIFrameElement | null };

export class Boards {
  readonly pz: PanZoom;
  private items = new Map<string, Item>();
  private pageBar: HTMLElement;
  page: string;
  private raf = 0;
  private gone = false;

  constructor(private o: BoardsOptions) {
    this.page = o.page && o.doc.pages.some((p) => p.id === o.page) ? o.page : o.doc.pages[0]!.id;
    const board = (target: Element | null) => {
      const id = coverPart(target);
      return id ? this.board(id) : undefined;
    };
    this.pz = new PanZoom({
      host: o.host,
      text: o.text,
      fitTop: 40,
      bounds: () => bounds(o.doc, this.page),
      ...(o.view ? { view: o.view } : {}),
      onView: () => {
        this.schedule();
        o.onView?.();
      },
      onTap: (target, at) => {
        const b = board(target);
        for (const it of this.items.values()) it.el.classList.toggle("on", it.b === b);
        if (b) o.onBoardClick?.(b, at.x - b.x, at.y - b.y);
        else o.onBackground?.();
      },
      onHover: (target, at) => {
        if (!o.onBoardHover) return;
        const b = board(target);
        if (b) o.onBoardHover(b, at.x - b.x, at.y - b.y);
        else o.onBoardHover(null, 0, 0);
      },
    });
    this.pz.el.classList.add("cv");
    this.pageBar = node("div", "pz-ui cv-pages");
    this.pageBar.setAttribute("role", "tablist");
    this.pageBar.setAttribute("aria-label", o.text.pages);
    this.pz.el.append(this.pageBar);
    this.build();
  }

  destroy() {
    this.gone = true;
    cancelAnimationFrame(this.raf);
    this.pz.destroy();
  }

  get view() {
    return this.pz.view;
  }

  board(id: string): PlacedBoard | undefined {
    return this.o.doc.boards.find((b) => b.id === id);
  }

  /** The loaded frame of a board on the shown canvas page. */
  frame(id: string): HTMLIFrameElement | null {
    return this.items.get(id)?.frame ?? null;
  }

  frames(): { b: PlacedBoard; frame: HTMLIFrameElement }[] {
    return [...this.items.values()].filter((it) => it.frame).map((it) => ({ b: it.b, frame: it.frame! }));
  }

  /** A point in a board (board px) on the screen, relative to the plane; null when the board is on another canvas page. */
  toScreen(id: string, x: number, y: number): { x: number; y: number; z: number } | null {
    const b = this.board(id);
    if (!b || b.page !== this.page) return null;
    return this.pz.toScreen(b.x + x, b.y + y);
  }

  setPage(id: string, fit = true) {
    if (id === this.page || !this.o.doc.pages.some((p) => p.id === id)) return;
    this.page = id;
    this.build();
    if (fit) this.pz.fit();
    else this.o.onView?.();
  }

  fit() {
    this.pz.fit();
  }

  /** Show one board, switching canvas page when it is on another. */
  focus(id: string) {
    const b = this.board(id);
    if (!b) return;
    if (b.page !== this.page) this.setPage(b.page, false);
    this.pz.fitBox(bounds(this.o.doc, this.page, (x) => x.id === id));
  }

  set commenting(on: boolean) {
    this.pz.el.classList.toggle("commenting", on);
  }

  private build() {
    const world = this.pz.world;
    world.replaceChildren();
    this.items.clear();
    const d = this.o.doc;
    this.pageBar.hidden = d.pages.length < 2;
    this.pageBar.replaceChildren(...d.pages.map((p) => {
      const b = node("button", "cv-page", p.name || p.id);
      b.type = "button";
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(p.id === this.page));
      b.addEventListener("click", () => this.setPage(p.id));
      return b;
    }));
    for (const h of d.headings) {
      if (h.page !== this.page) continue;
      // Sits on its first row's top edge and keeps its size on screen, above the boards' titles.
      const e = node("div", "cv-heading", h.text);
      e.style.cssText = `left:${h.x}px;top:${h.y + HEADING_H}px;--hw:${Math.max(h.w, 400)}`;
      world.append(e);
    }
    for (const b of d.boards) {
      if (b.page !== this.page) continue;
      const el = node("div", "cv-board");
      el.id = `board-${b.id}`;
      el.style.cssText = `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;--bw:${b.w}`;
      const label = node("div", "cv-label");
      const name = node("span", "cv-name", b.title);
      name.title = `${b.title} · ${b.w}×${b.h}`;
      const tools = node("span", "cv-tools");
      const alone = node("a", "cv-tool");
      alone.href = this.o.aloneHref(b);
      alone.target = "_blank";
      alone.rel = "noopener";
      alone.title = this.o.text.alone;
      alone.setAttribute("aria-label", `${this.o.text.alone}: ${b.title}`);
      alone.append(svgIcon(ICON_ALONE));
      tools.append(...(this.o.tools?.(b) ?? []), alone);
      if (this.o.onLink) {
        const link = node("button", "cv-tool");
        link.type = "button";
        link.title = this.o.text.link;
        link.setAttribute("aria-label", `${this.o.text.link}: ${b.title}`);
        link.append(svgIcon(ICON_LINK));
        link.addEventListener("click", () => this.o.onLink!(b));
        tools.append(link);
      }
      label.append(name, tools);
      const slot = node("div", "cv-slot");
      slot.append(node("span", "cv-ph", b.title));
      el.append(label, slot, cover(b.id));
      world.append(el);
      this.items.set(b.id, { b, el, slot, frame: null });
    }
    this.schedule();
  }

  /** Frames load once they come within half a view of the screen, and stay. */
  private schedule() {
    if (this.raf || this.gone) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      const { w: W, h: H } = this.pz.size;
      const m = Math.max(W, H) * 0.5;
      for (const it of this.items.values()) {
        if (it.frame) continue;
        const b = it.b;
        const p = this.pz.toScreen(b.x, b.y);
        if (p.x > W + m || p.y > H + m || p.x + b.w * p.z < -m || p.y + b.h * p.z < -m) continue;
        const f = document.createElement("iframe");
        f.className = "cv-frame";
        f.width = String(b.w);
        f.height = String(b.h);
        f.title = b.title;
        f.tabIndex = -1;
        if (this.o.sandbox !== undefined) f.setAttribute("sandbox", this.o.sandbox);
        f.src = this.o.src(b);
        it.slot.replaceChildren(f);
        it.frame = f;
      }
    });
  }
}
