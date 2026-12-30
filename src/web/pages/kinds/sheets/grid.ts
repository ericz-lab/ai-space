/**
 * A workbook on screen: the formula bar, the grid with row and column headers and sticky frozen
 * panes, the sheet tabs and the status line. Rows and columns are virtualized: only what is near
 * the view is in the DOM, and scrolling is the browser's own. Cells are selected by click, drag,
 * shift-click and the arrow keys; a column's menu sorts and filters the view (never the file).
 * Used by the pages port's viewer (public.ts) and the app's viewer (index.ts), which adds comments
 * through `commenting` and `onPick`.
 */
import { showTab } from "../../shared/strip.ts";
import { type Box, boxName, colName } from "../../../../space/pages/kinds/sheets/a1.ts";
import type { Workbook } from "../../../../space/pages/kinds/sheets/format.ts";
import { displayValue, general } from "../../../../space/pages/kinds/sheets/numfmt.ts";
import { imeKey } from "../../../ime-keys.ts";
import { type CellLook, SheetModel } from "./model.ts";
import "./sheets.css";

export type Rect = { x: number; y: number; w: number; h: number };
export type GridText = (key: string, vars?: Record<string, string | number>) => string;

export type GridOptions = {
  host: HTMLElement;
  book: Workbook;
  t: GridText;
  sheet?: string;
  select?: Box;
  /** Kept scroll places by sheet id (from a previous version). */
  scroll?: Record<string, { x: number; y: number }>;
  csvHref(id: string): string;
  /** The address of a link to a sheet and cell. */
  linkFor(id: string, box: Box | null): string;
  /** A short note ("Copied"); without it the grid shows its own. */
  toast?(text: string): void;
  onSheet?(id: string): void;
  onSelect?(id: string, box: Box): void;
  /** What is on screen moved: scroll, another sheet, sort or filter, a resize. */
  onView?(): void;
  /** A press in the grid outside comment mode. */
  onPress?(): void;
  /** Comment mode: a cell or range was picked; fx/fy are the point inside its box (0–1). */
  onPick?(id: string, box: Box, fx: number, fy: number): void;
  /** Comment mode: the corner square (the whole sheet). */
  onPickSheet?(id: string): void;
  onEscape?(): void;
};

const RH = 28;
const HH = 24;
const ICON = {
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  fx: '<path d="M14 4h-2a3 3 0 0 0-3 3v13M6 10h7M15 12l5 6M20 12l-5 6"/>',
  up: '<path d="M7 10l5-5 5 5M12 5v14"/>',
  down: '<path d="M7 14l5 5 5-5M12 5v14"/>',
  filter: '<path d="M4 6h16M7 12h10M10 18h4"/>',
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const svg = (d: string) => `<svg class="sh-ic" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

type SheetState = { model: SheetModel; widths: number[]; colX: number[]; rw: number; scroll: { x: number; y: number } };
type Sel = { a: { r: number; c: number }; f: { r: number; c: number } };

let measureCtx: CanvasRenderingContext2D | null = null;
function textWidth(s: string, bold: boolean): number {
  if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d");
  if (!measureCtx) return s.length * 7;
  measureCtx.font = `${bold ? "600 " : ""}13px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", sans-serif`;
  return measureCtx.measureText(s).width;
}

export class Grid {
  readonly el: HTMLElement;
  private nameEl: HTMLElement;
  private fxEl: HTMLElement;
  private gridEl: HTMLElement;
  private scroller: HTMLElement;
  private topEl: HTMLElement;
  private cornerEl: HTMLElement;
  private bodyEl: HTMLElement;
  private leftEl: HTMLElement;
  private hoverEl: HTMLElement;
  private tabsEl: HTMLElement;
  private statusEl: HTMLElement;
  private downloadEl: HTMLAnchorElement;
  private menu: HTMLElement | null = null;
  private toastEl: HTMLElement | null = null;
  private toastTimer = 0;
  private states = new Map<string, SheetState>();
  private cur!: SheetState;
  private sel: Sel = { a: { r: 0, c: 0 }, f: { r: 0, c: 0 } };
  private win = { d0: 0, d1: 0, c0: 0, c1: 0, ok: false };
  private drag: { id: number; touch: boolean; x: number; y: number; moved: boolean; started: boolean } | null = null;
  private ro: ResizeObserver;
  private raf = 0;
  private gone = false;
  commenting = false;

  constructor(private o: GridOptions) {
    const el = (tag: string, cls: string, html = "") => {
      const e = document.createElement(tag);
      e.className = cls;
      if (html) e.innerHTML = html;
      return e;
    };
    this.el = el("div", "sh");
    const bar = el("div", "sh-bar");
    this.nameEl = el("div", "sh-name");
    this.nameEl.title = o.t("sheets.cell");
    const fx = el("div", "sh-fx", svg(ICON.fx));
    fx.title = o.t("sheets.formula");
    this.fxEl = el("span", "sh-fx-t");
    fx.append(this.fxEl);
    const tools = el("div", "sh-tools");
    const button = (icon: string, title: string, fn: () => void) => {
      const b = el("button", "sh-tool", svg(icon)) as HTMLButtonElement;
      b.type = "button";
      b.title = title;
      b.setAttribute("aria-label", title);
      b.addEventListener("click", fn);
      return b;
    };
    this.downloadEl = el("a", "sh-tool", svg(ICON.download)) as HTMLAnchorElement;
    this.downloadEl.title = o.t("sheets.download");
    this.downloadEl.setAttribute("aria-label", o.t("sheets.download"));
    tools.append(button(ICON.copy, o.t("sheets.copy"), () => this.copy()), button(ICON.link, o.t("sheets.link"), () => this.copyLink()), this.downloadEl);
    bar.append(this.nameEl, fx, tools);

    this.gridEl = el("div", "sh-grid");
    this.scroller = el("div", "sh-scroll");
    this.scroller.tabIndex = 0;
    this.scroller.setAttribute("role", "grid");
    this.topEl = el("div", "sh-top");
    this.cornerEl = el("div", "sh-corner");
    this.topEl.append(this.cornerEl);
    this.bodyEl = el("div", "sh-body");
    this.leftEl = el("div", "sh-left");
    this.bodyEl.append(this.leftEl);
    this.scroller.append(this.topEl, this.bodyEl);
    this.hoverEl = el("div", "sh-hover");
    this.hoverEl.hidden = true;
    this.gridEl.append(this.scroller, this.hoverEl);

    const foot = el("div", "sh-foot");
    this.tabsEl = el("div", "sh-tabs");
    this.tabsEl.setAttribute("role", "tablist");
    this.tabsEl.setAttribute("aria-label", o.t("sheets.tabs"));
    this.statusEl = el("div", "sh-status");
    this.statusEl.setAttribute("aria-live", "polite");
    foot.append(this.tabsEl, this.statusEl);
    this.el.append(bar, this.gridEl, foot);
    o.host.append(this.el);

    for (const sh of o.book.sheets) this.states.set(sh.id, this.prepare(new SheetModel(sh, o.book.currency), o.scroll?.[sh.id]));
    this.scroller.addEventListener("scroll", () => this.onScroll(), { passive: true });
    this.scroller.addEventListener("pointerdown", (e) => this.down(e));
    this.scroller.addEventListener("pointermove", (e) => this.move(e));
    this.scroller.addEventListener("pointerup", (e) => this.up(e));
    this.scroller.addEventListener("pointercancel", () => (this.drag = null));
    this.scroller.addEventListener("pointerleave", () => (this.hoverEl.hidden = true));
    this.scroller.addEventListener("keydown", (e) => this.key(e));
    this.scroller.addEventListener("copy", (e) => {
      e.preventDefault();
      e.clipboardData?.setData("text/plain", this.cur.model.tsv(this.box()));
    });
    this.onDocDown = this.onDocDown.bind(this);
    document.addEventListener("pointerdown", this.onDocDown, true);
    this.ro = new ResizeObserver(() => this.refresh());
    this.ro.observe(this.scroller);
    const first = o.sheet && this.states.has(o.sheet) ? o.sheet : o.book.sheets[0]!.id;
    this.show(first, o.select);
  }

  // ---------------------------------------------------------------- sheets

  private prepare(model: SheetModel, scroll?: { x: number; y: number }): SheetState {
    const widths: number[] = [];
    const sample: number[] = [];
    // Rows above the header row (titles, notes) run on over empty cells: they do not size columns.
    for (let r = Math.max(0, model.headRow); r < Math.min(model.rows, model.bodyStart + 300); r++) sample.push(r);
    for (let r = Math.max(model.bodyEnd, model.bodyStart + 300); r < model.rows; r++) sample.push(r);
    for (let c = 0; c < model.cols; c++) {
      const given = model.sh.widths[c];
      if (given) {
        widths.push(given);
        continue;
      }
      let w = 0;
      for (const r of sample) {
        const s = model.text(r, c);
        if (s) w = Math.max(w, textWidth(s.length > 60 ? s.slice(0, 60) : s, r === model.headRow || r >= model.bodyEnd));
      }
      widths.push(clamp(Math.ceil(w * 1.06) + 22, 52, 320));
    }
    const colX = [0];
    for (const w of widths) colX.push(colX[colX.length - 1]! + w);
    const rw = Math.max(40, 16 + 8 * String(model.rows).length);
    return { model, widths, colX, rw, scroll: scroll ?? { x: 0, y: 0 } };
  }

  get sheetId(): string {
    return this.cur.model.id;
  }

  has(id: string): boolean {
    return this.states.has(id);
  }

  model(id: string): SheetModel | undefined {
    return this.states.get(id)?.model;
  }

  /** The size of a sheet's cells in px (for a whole-sheet comment). */
  size(id: string): { w: number; h: number } | undefined {
    const st = this.states.get(id);
    return st ? { w: st.rw + st.colX[st.colX.length - 1]!, h: HH + st.model.rows * RH } : undefined;
  }

  show(id: string, select?: Box) {
    const st = this.states.get(id);
    if (!st) return;
    if (this.cur && this.cur !== st) this.cur.scroll = { x: this.scroller.scrollLeft, y: this.scroller.scrollTop };
    const changed = this.cur !== st;
    this.cur = st;
    this.closeMenu();
    this.scroller.setAttribute("aria-label", this.o.t("sheets.grid", { title: st.model.sh.title }));
    this.downloadEl.href = this.o.csvHref(id);
    this.downloadEl.setAttribute("download", st.model.sh.file.split("/").pop()!);
    const m = st.model;
    const b = select ?? (changed ? { r1: m.bodyStart < m.rows ? m.bodyStart : 0, c1: 0, r2: m.bodyStart < m.rows ? m.bodyStart : 0, c2: 0 } : this.box());
    this.sel = { a: { r: b.r1, c: b.c1 }, f: { r: b.r2, c: b.c2 } };
    this.layout();
    this.scroller.scrollTo(st.scroll.x, st.scroll.y);
    this.tabs();
    this.win.ok = false;
    this.paint();
    this.info();
    if (select) this.scrollTo(select, true);
    if (changed) this.o.onSheet?.(id);
    if (select) this.o.onSelect?.(id, this.box());
    this.o.onView?.();
  }

  private tabs() {
    this.tabsEl.replaceChildren(
      ...this.o.book.sheets.map((sh) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "sh-tab";
        b.textContent = sh.title;
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", String(sh.id === this.sheetId));
        b.addEventListener("click", () => this.show(sh.id));
        return b;
      }),
    );
    showTab(this.tabsEl, this.tabsEl.querySelector('[aria-selected="true"]'));
  }

  // ---------------------------------------------------------------- geometry

  private get frozen() {
    const st = this.cur;
    const m = st.model;
    let fc = Math.min(m.sh.freeze.cols, m.cols);
    // Frozen columns wider than most of a narrow screen would leave nothing to scroll: they scroll too.
    const room = (this.scroller.clientWidth || 1000) * 0.6;
    while (fc > 0 && st.rw + st.colX[fc]! > room) fc--;
    return { f: Math.min(m.sh.freeze.rows, m.order.length), fc };
  }

  private layout() {
    const st = this.cur;
    const { f, fc } = this.frozen;
    const W = st.rw + st.colX[st.colX.length - 1]!;
    const leftW = st.rw + st.colX[fc]!;
    const topH = HH + f * RH;
    const bodyH = Math.max(0, st.model.order.length - f) * RH;
    this.topEl.style.width = `${W}px`;
    this.topEl.style.height = `${topH}px`;
    this.cornerEl.style.width = `${leftW}px`;
    this.cornerEl.style.height = `${topH}px`;
    this.bodyEl.style.width = `${W}px`;
    this.bodyEl.style.height = `${bodyH}px`;
    this.leftEl.style.width = `${leftW}px`;
    this.leftEl.style.height = `${bodyH}px`;
    this.el.style.setProperty("--sh-rh", `${RH}px`);
    this.el.style.setProperty("--sh-hh", `${HH}px`);
  }

  /** The cell under a point of the scroller (its own px): display row (-1: column header), column (-1: row header). */
  private hit(x: number, y: number): { d: number; c: number } | null {
    const st = this.cur;
    const { f, fc } = this.frozen;
    const n = st.model.order.length;
    const topH = HH + f * RH;
    let d: number;
    if (y < HH) d = -1;
    else if (y < topH) d = Math.floor((y - HH) / RH);
    else d = f + Math.floor((y - topH + this.scroller.scrollTop) / RH);
    if (d >= n) return null;
    let c: number;
    const leftW = st.rw + st.colX[fc]!;
    if (x < st.rw) c = -1;
    else {
      const cx = x < leftW ? x - st.rw : x - st.rw + this.scroller.scrollLeft;
      c = this.colAt(cx);
      if (c < 0) return null;
    }
    return { d, c };
  }

  private colAt(cx: number): number {
    const xs = this.cur.colX;
    if (cx < 0 || cx >= xs[xs.length - 1]!) return -1;
    let lo = 0;
    let hi = xs.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (xs[mid]! <= cx) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  private yOf(d: number): number {
    const { f } = this.frozen;
    return d < f ? HH + d * RH : HH + f * RH + (d - f) * RH - this.scroller.scrollTop;
  }

  private xOf(c: number): number {
    const st = this.cur;
    return c < this.frozen.fc ? st.rw + st.colX[c]! : st.rw + st.colX[c]! - this.scroller.scrollLeft;
  }

  /**
   * Where a range of the shown sheet is, in px of `rel` (the host by default). Null when no row of it
   * is in view (filtered out) or it is past the sides; above or below the view gives a box off
   * the matching edge, so pins become "more above / below".
   */
  rectOf(id: string, b: Box, rel: HTMLElement = this.o.host): Rect | null {
    if (id !== this.sheetId) return null;
    const st = this.cur;
    const m = st.model;
    if (b.r1 >= m.rows || b.c1 >= m.cols) return null;
    let d1 = Infinity;
    let d2 = -1;
    for (let r = b.r1; r <= Math.min(b.r2, m.rows - 1); r++) {
      const d = m.displayOf(r);
      if (d < 0) continue;
      d1 = Math.min(d1, d);
      d2 = Math.max(d2, d);
      if (r - b.r1 > 5000) break;
    }
    if (d2 < 0) return null;
    const c2 = Math.min(b.c2, m.cols - 1);
    const { f, fc } = this.frozen;
    const s = this.scroller.getBoundingClientRect();
    const h = rel.getBoundingClientRect();
    const ox = s.left - h.left;
    const oy = s.top - h.top;
    const vw = this.scroller.clientWidth;
    const vh = this.scroller.clientHeight;
    let x = this.xOf(b.c1);
    const w = st.colX[c2 + 1]! - st.colX[b.c1]!;
    let y = this.yOf(d1);
    const hgt = (d2 - d1 + 1) * RH;
    const topH = HH + f * RH;
    const leftW = st.rw + st.colX[fc]!;
    // Scrolled under the frozen panes or past the view's sides: not in view.
    if (b.c1 >= fc && (x + w <= leftW || x >= vw)) return null;
    if (b.c1 >= fc && x < leftW) x = leftW;
    if (d1 >= f && y + hgt <= topH) return { x: ox + x, y: -100000, w, h: hgt };
    if (y >= vh) return { x: ox + x, y: 100000, w, h: hgt };
    if (d1 >= f && y < topH) y = topH;
    return { x: ox + x, y: oy + y, w, h: hgt };
  }

  /** The grid's visible area in px of the host (a whole-sheet comment's pin sits at its corner). */
  viewRect(): Rect {
    const s = this.scroller.getBoundingClientRect();
    const h = this.o.host.getBoundingClientRect();
    return { x: s.left - h.left, y: s.top - h.top, w: this.scroller.clientWidth, h: this.scroller.clientHeight };
  }

  /** Scrolls a range of the shown sheet into view (`center`: into the middle). */
  scrollTo(b: Box, center: boolean) {
    const st = this.cur;
    const m = st.model;
    const d = m.displayOf(b.r1);
    const { f, fc } = this.frozen;
    const vw = this.scroller.clientWidth;
    const vh = this.scroller.clientHeight;
    const topH = HH + f * RH;
    const leftW = st.rw + st.colX[fc]!;
    if (d >= f) {
      const y = (d - f) * RH;
      const room = vh - topH;
      if (center) this.scroller.scrollTop = Math.max(0, y - room / 2 + RH);
      else if (y < this.scroller.scrollTop) this.scroller.scrollTop = y;
      else if (y + RH > this.scroller.scrollTop + room) this.scroller.scrollTop = y + RH - room;
    }
    if (b.c1 >= fc && b.c1 < m.cols) {
      const x = st.colX[b.c1]! - st.colX[fc]!;
      const w = st.widths[b.c1]!;
      const room = vw - leftW;
      if (center && (x < this.scroller.scrollLeft || x + w > this.scroller.scrollLeft + room)) this.scroller.scrollLeft = Math.max(0, x - room / 3);
      else if (x < this.scroller.scrollLeft) this.scroller.scrollLeft = x;
      else if (x + w > this.scroller.scrollLeft + room) this.scroller.scrollLeft = x + w - room;
    }
  }

  // ---------------------------------------------------------------- painting

  private onScroll() {
    this.closeMenu();
    this.hoverEl.hidden = true;
    this.paint();
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      if (!this.gone) this.o.onView?.();
    });
  }

  private refresh() {
    if (this.gone) return;
    this.layout();
    this.win.ok = false;
    this.paint();
    this.o.onView?.();
  }

  /** Draws the cells near the view, unless what is drawn already covers it. */
  private paint(force = false) {
    const st = this.cur;
    const m = st.model;
    const n = m.order.length;
    const { f, fc } = this.frozen;
    const vw = this.scroller.clientWidth || 800;
    const vh = this.scroller.clientHeight || 600;
    const sy = this.scroller.scrollTop;
    const sx = this.scroller.scrollLeft;
    const topH = HH + f * RH;
    const leftW = st.rw + st.colX[fc]!;
    const vd0 = f + Math.floor(sy / RH);
    const vd1 = Math.min(n, f + Math.ceil((sy + Math.max(0, vh - topH)) / RH) + 1);
    const vc0 = Math.max(fc, this.colAt(sx + leftW - st.rw) < 0 ? fc : this.colAt(sx + leftW - st.rw));
    let vc1 = this.colAt(sx + vw - st.rw);
    vc1 = vc1 < 0 ? m.cols : vc1 + 1;
    const w = this.win;
    if (!force && w.ok && vd0 >= w.d0 && vd1 <= w.d1 && vc0 >= w.c0 && vc1 <= w.c1) return;
    w.d0 = Math.max(f, vd0 - 15);
    w.d1 = Math.min(n, vd1 + 15);
    w.c0 = Math.max(fc, vc0 - 2);
    w.c1 = Math.min(m.cols, vc1 + 2);
    w.ok = true;

    const box = this.box();
    const cur = this.sel.a;
    const headCols = (c: number) => (c >= box.c1 && c <= box.c2 ? " on" : "") + (m.filters.has(c) || m.sort?.col === c ? " filtered" : "");
    const colHead = (c: number) => `<div class="ch${headCols(c)}" style="left:${st.rw + st.colX[c]!}px;width:${st.widths[c]}px">${colName(c)}${m.filters.has(c) ? svg(ICON.filter) : m.sort?.col === c ? svg(m.sort.dir > 0 ? ICON.up : ICON.down) : ""}</div>`;
    const rowHead = (d: number, y: number) => {
      const r = m.order[d]!;
      return `<div class="rh${r >= box.r1 && r <= box.r2 ? " on" : ""}" style="top:${y}px;width:${st.rw}px">${r + 1}</div>`;
    };
    /** A row's cells from column `from` to `to`; left-aligned text runs on over the empty cells after it, as in a spreadsheet. */
    const cells = (d: number, from: number, to: number, y: number) => {
      const r = m.order[d]!;
      let out = "";
      for (let c = from; c < to; c++) {
        let width = st.widths[c]!;
        const text = m.text(r, c);
        if (text && typeof m.cell(r, c).v === "string" && m.align(r, c) === "left") {
          const need = textWidth(text.length > 200 ? text.slice(0, 200) : text, r === m.headRow) + 18;
          let k = c + 1;
          while (width < need && k < to && m.text(r, k) === "" && m.cell(r, k).v === null) width += st.widths[k++]!;
          out += this.cellHtml(r, c, st.rw + st.colX[c]!, y, width, box, cur);
          c = k - 1;
          continue;
        }
        out += this.cellHtml(r, c, st.rw + st.colX[c]!, y, width, box, cur);
      }
      return out;
    };

    // Corner: the corner square, frozen columns' headers, frozen rows × frozen columns.
    let corner = `<div class="cb" style="width:${st.rw}px" title="${esc(this.commenting ? this.o.t("sheets.whole") : "")}"></div>`;
    for (let c = 0; c < fc; c++) corner += colHead(c);
    for (let d = 0; d < f; d++) {
      corner += rowHead(d, HH + d * RH);
      corner += cells(d, 0, fc, HH + d * RH);
    }
    // Top: the other columns' headers and the frozen rows.
    let top = "";
    for (let c = w.c0; c < w.c1; c++) top += colHead(c);
    for (let d = 0; d < f; d++) top += cells(d, w.c0, w.c1, HH + d * RH);
    // Left: row headers and the frozen columns of the rows near the view.
    let left = "";
    let body = "";
    for (let d = w.d0; d < w.d1; d++) {
      const y = (d - f) * RH;
      left += rowHead(d, y);
      left += cells(d, 0, fc, y);
      body += cells(d, w.c0, w.c1, y);
    }
    this.cornerEl.innerHTML = corner;
    // The corner stays the first child of the top strip, the left strip the first of the body.
    this.topEl.replaceChildren(this.cornerEl);
    this.topEl.insertAdjacentHTML("beforeend", top);
    this.leftEl.innerHTML = left;
    this.bodyEl.replaceChildren(this.leftEl);
    this.bodyEl.insertAdjacentHTML("beforeend", body);
  }

  private cellHtml(r: number, c: number, x: number, y: number, w: number, box: Box, cur: { r: number; c: number }): string {
    const m = this.cur.model;
    const text = m.text(r, c);
    const look: CellLook = m.look(r, c);
    const cls = ["c", `a-${m.align(r, c)[0]}`];
    if (r === m.headRow) cls.push("head");
    else if (r < m.headRow) cls.push("lead");
    if (r >= m.bodyEnd) cls.push("foot");
    if (look.bold) cls.push("b");
    if (look.italic) cls.push("i");
    if (look.strike) cls.push("s");
    if (look.color) cls.push(`k-${look.color}`);
    if (look.fill && !look.scale) cls.push(`f-${look.fill}`);
    const v = m.cell(r, c).v;
    if (v !== null && typeof v === "object") cls.push("err");
    if (typeof v === "number") cls.push("n");
    if (r >= box.r1 && r <= box.r2 && c >= box.c1 && c <= box.c2) {
      cls.push("in");
      if (r === box.r1) cls.push("et");
      if (r === box.r2) cls.push("eb");
      if (c === box.c1) cls.push("el");
      if (c === box.c2) cls.push("er");
      if (r === cur.r && c === cur.c) cls.push("cur");
    }
    let style = `left:${x}px;top:${y}px;width:${w}px`;
    if (look.scale) style += `;background:color-mix(in srgb,var(--sh-${look.scale.color}) ${Math.round(6 + look.scale.t * 38)}%,var(--sh-cell))`;
    const title = text.length * 7 > w - 12 ? ` title="${esc(text)}"` : "";
    return `<div class="${cls.join(" ")}" style="${style}"${title}>${esc(text)}</div>`;
  }

  // ---------------------------------------------------------------- selection

  /** The selected range (data rows and columns). */
  box(): Box {
    const { a, f } = this.sel;
    return { r1: Math.min(a.r, f.r), c1: Math.min(a.c, f.c), r2: Math.max(a.r, f.r), c2: Math.max(a.c, f.c) };
  }

  select(b: Box, quiet = false) {
    this.sel = { a: { r: b.r1, c: b.c1 }, f: { r: b.r2, c: b.c2 } };
    this.changedSelection(quiet);
  }

  private changedSelection(quiet = false) {
    this.paint(true);
    this.info();
    if (!quiet) this.o.onSelect?.(this.sheetId, this.box());
  }

  /** The name box, the formula bar and the status line. */
  private info() {
    const m = this.cur.model;
    const b = this.box();
    this.nameEl.textContent = boxName(b);
    const src = m.source(this.sel.a.r, this.sel.a.c);
    this.fxEl.textContent = src;
    this.fxEl.parentElement!.title = src || this.o.t("sheets.formula");
    const parts: string[] = [];
    if (b.r1 !== b.r2 || b.c1 !== b.c2) {
      const s = m.stats(b);
      const show = (v: number) => displayValue(v, s.pattern, s.hint, this.o.book.currency);
      if (s.numbers) parts.push(this.o.t("sheets.sum", { v: show(s.sum) }), this.o.t("sheets.avg", { v: s.pattern || s.hint ? show(s.sum / s.numbers) : general(Number((s.sum / s.numbers).toPrecision(10))) }));
      parts.push(this.o.t("sheets.count", { v: s.count }));
    }
    this.statusEl.replaceChildren();
    if (m.filtered || m.sort) {
      const records = m.bodyEnd - m.bodyStart;
      const shown = m.order.length - m.bodyStart - (m.rows - m.bodyEnd);
      const span = document.createElement("span");
      span.className = "sh-view";
      span.textContent = m.filtered ? this.o.t("sheets.shown", { n: shown, m: records }) : "";
      const clear = document.createElement("button");
      clear.type = "button";
      clear.className = "sh-link";
      clear.textContent = this.o.t("sheets.clearView");
      clear.addEventListener("click", () => {
        m.clearView();
        this.viewChanged();
      });
      span.append(clear);
      this.statusEl.append(span);
    }
    if (parts.length) {
      const s = document.createElement("span");
      s.className = "sh-stats";
      s.textContent = parts.join("   ");
      this.statusEl.append(s);
    }
  }

  // ---------------------------------------------------------------- pointer and keys

  private local(e: PointerEvent | MouseEvent): { x: number; y: number } | null {
    const r = this.scroller.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    if (x < 0 || y < 0 || x >= this.scroller.clientWidth || y >= this.scroller.clientHeight) return null;
    return { x, y };
  }

  private down(e: PointerEvent) {
    if (e.button !== 0) return;
    const p = this.local(e);
    if (!p) return;
    const touch = e.pointerType === "touch";
    this.drag = { id: e.pointerId, touch, x: e.clientX, y: e.clientY, moved: false, started: false };
    if (!this.commenting) this.o.onPress?.();
    if (touch) return;
    const h = this.hit(p.x, p.y);
    if (!h || h.d < 0 || h.c < 0) return;
    e.preventDefault();
    this.scroller.focus({ preventScroll: true });
    const r = this.cur.model.order[h.d]!;
    if (e.shiftKey && !this.commenting) this.sel.f = { r, c: h.c };
    else this.sel = { a: { r, c: h.c }, f: { r, c: h.c } };
    this.drag.started = true;
    this.scroller.setPointerCapture(e.pointerId);
    this.changedSelection();
  }

  private move(e: PointerEvent) {
    const dr = this.drag;
    if (dr && dr.id === e.pointerId) {
      if (Math.abs(e.clientX - dr.x) + Math.abs(e.clientY - dr.y) > 8) dr.moved = true;
      if (!dr.started) return;
      const rect = this.scroller.getBoundingClientRect();
      // Past an edge while dragging: scroll that way.
      if (e.clientY > rect.bottom - 8) this.scroller.scrollTop += RH;
      else if (e.clientY < rect.top + HH + this.frozen.f * RH && this.scroller.scrollTop > 0) this.scroller.scrollTop -= RH;
      if (e.clientX > rect.right - 8) this.scroller.scrollLeft += 40;
      const x = clamp(e.clientX - rect.left, 0, this.scroller.clientWidth - 1);
      const y = clamp(e.clientY - rect.top, HH, this.scroller.clientHeight - 1);
      const h = this.hit(Math.max(x, this.cur.rw), y);
      if (!h || h.d < 0 || h.c < 0) return;
      const r = this.cur.model.order[h.d]!;
      if (r !== this.sel.f.r || h.c !== this.sel.f.c) {
        this.sel.f = { r, c: h.c };
        this.changedSelection();
      }
      return;
    }
    if (!this.commenting || e.pointerType === "touch") return;
    const p = this.local(e);
    const h = p && this.hit(p.x, p.y);
    if (!h || h.d < 0 || h.c < 0) {
      this.hoverEl.hidden = true;
      return;
    }
    const r = this.cur.model.order[h.d]!;
    const rect = this.rectOf(this.sheetId, { r1: r, c1: h.c, r2: r, c2: h.c }, this.gridEl);
    if (!rect || rect.y < 0) {
      this.hoverEl.hidden = true;
      return;
    }
    this.hoverEl.hidden = false;
    Object.assign(this.hoverEl.style, { transform: `translate(${rect.x}px,${rect.y}px)`, width: `${rect.w}px`, height: `${rect.h}px` });
  }

  private up(e: PointerEvent) {
    const dr = this.drag;
    if (!dr || dr.id !== e.pointerId) return;
    this.drag = null;
    if (this.scroller.hasPointerCapture(e.pointerId)) this.scroller.releasePointerCapture(e.pointerId);
    if (dr.started) {
      if (this.commenting) this.pick(e);
      return;
    }
    if (dr.touch && dr.moved) return;
    // A tap or click on a header, the corner, or (touch) a cell.
    const p = this.local(e);
    const h = p && this.hit(p.x, p.y);
    const m = this.cur.model;
    if (!p) return;
    if (p.x < this.cur.rw && p.y < HH) {
      if (this.commenting) this.o.onPickSheet?.(this.sheetId);
      else this.select({ r1: 0, c1: 0, r2: m.rows - 1, c2: m.cols - 1 });
      return;
    }
    if (!h) return;
    if (h.d < 0 && h.c >= 0) {
      if (this.commenting) {
        this.select({ r1: 0, c1: h.c, r2: m.rows - 1, c2: h.c });
        this.pick(e);
      } else this.openMenu(h.c);
      return;
    }
    const r = m.order[h.d]!;
    if (h.c < 0) {
      this.select({ r1: r, c1: 0, r2: r, c2: m.cols - 1 });
      if (this.commenting) this.pick(e);
      return;
    }
    if (dr.touch) {
      this.select({ r1: r, c1: h.c, r2: r, c2: h.c });
      if (this.commenting) this.pick(e);
    }
  }

  private pick(e: PointerEvent) {
    const b = this.box();
    const rect = this.rectOf(this.sheetId, b, this.gridEl);
    const g = this.gridEl.getBoundingClientRect();
    let fx = 0.5;
    let fy = 0.5;
    if (rect && rect.w > 0 && rect.h > 0 && rect.y >= 0) {
      fx = clamp((e.clientX - g.left - rect.x) / rect.w, 0, 1);
      fy = clamp((e.clientY - g.top - rect.y) / rect.h, 0, 1);
    }
    this.hoverEl.hidden = true;
    this.o.onPick?.(this.sheetId, b, fx, fy);
  }

  private key(e: KeyboardEvent) {
    const m = this.cur.model;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "c") {
      e.preventDefault();
      this.copy();
      return;
    }
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      this.select({ r1: 0, c1: 0, r2: m.rows - 1, c2: m.cols - 1 });
      return;
    }
    if (e.key === "Escape") {
      if (this.menu) this.closeMenu();
      else this.o.onEscape?.();
      return;
    }
    const step: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1], Enter: [1, 0], Tab: [0, e.shiftKey ? -1 : 1] };
    const s = step[e.key];
    if (!s) return;
    e.preventDefault();
    const at = e.shiftKey && e.key.startsWith("Arrow") ? this.sel.f : this.sel.a;
    const d = clamp(m.displayOf(at.r) + s[0], 0, m.order.length - 1);
    const c = clamp(at.c + s[1], 0, m.cols - 1);
    const r = m.order[d]!;
    if (e.shiftKey && e.key.startsWith("Arrow")) this.sel.f = { r, c };
    else this.sel = { a: { r, c }, f: { r, c } };
    this.scrollTo({ r1: r, c1: c, r2: r, c2: c }, false);
    this.changedSelection();
  }

  // ---------------------------------------------------------------- copy, link

  copy() {
    const text = this.cur.model.tsv(this.box());
    const done = () => this.toast(this.o.t("sheets.copied"));
    const fallback = () => {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;opacity:0";
      document.body.append(ta);
      ta.select();
      try {
        document.execCommand("copy");
        done();
      } catch {
        /* nothing more to try */
      }
      ta.remove();
      this.scroller.focus({ preventScroll: true });
    };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, fallback);
    else fallback();
  }

  private toast(text: string) {
    if (this.o.toast) return this.o.toast(text);
    if (!this.toastEl) {
      this.toastEl = document.createElement("div");
      this.toastEl.className = "sh-toast";
      this.toastEl.setAttribute("role", "status");
      this.el.append(this.toastEl);
    }
    this.toastEl.textContent = text;
    this.toastEl.classList.add("show");
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toastEl?.classList.remove("show"), 1600);
  }

  private copyLink() {
    const url = this.o.linkFor(this.sheetId, this.box());
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(url).then(() => this.toast(this.o.t("sheets.linkCopied")), () => this.toast(url));
    else this.toast(url);
  }

  // ---------------------------------------------------------------- the column menu: sort and filter

  private viewChanged() {
    this.layout();
    this.win.ok = false;
    this.paint();
    this.info();
    this.o.onView?.();
  }

  private onDocDown(e: Event) {
    if (this.menu && !this.menu.contains(e.target as Node)) this.closeMenu();
  }

  private closeMenu() {
    this.menu?.remove();
    this.menu = null;
  }

  private openMenu(c: number) {
    this.closeMenu();
    const m = this.cur.model;
    const t = this.o.t;
    const menu = document.createElement("div");
    menu.className = "sh-menu";
    menu.setAttribute("role", "dialog");
    const label = m.colLabel(c);
    menu.setAttribute("aria-label", t("sheets.column", { c: colName(c) }));
    const head = document.createElement("div");
    head.className = "sh-menu-h";
    head.textContent = label ? `${colName(c)} · ${label}` : t("sheets.column", { c: colName(c) });
    const item = (icon: string, text: string, on: boolean, fn: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `sh-mi${on ? " on" : ""}`;
      b.innerHTML = `${svg(icon)}<span></span>`;
      b.querySelector("span")!.textContent = text;
      b.addEventListener("click", fn);
      return b;
    };
    const sortBy = (dir: 1 | -1) => () => {
      m.setSort(m.sort?.col === c && m.sort.dir === dir ? null : { col: c, dir });
      this.closeMenu();
      this.viewChanged();
    };
    const values = m.distinct(c);
    const allowed = new Set(m.filters.get(c) ?? values.map((v) => v.text));
    const search = document.createElement("input");
    search.type = "search";
    search.className = "sh-search";
    search.placeholder = t("sheets.search");
    search.setAttribute("aria-label", t("sheets.search"));
    const list = document.createElement("div");
    list.className = "sh-values";
    const apply = () => {
      m.setFilter(c, allowed.size === values.length ? null : new Set(allowed));
      this.viewChanged();
    };
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const shown = values.filter((v) => !q || v.text.toLowerCase().includes(q));
      const max = 300;
      list.replaceChildren(
        ...shown.slice(0, max).map((v) => {
          const row = document.createElement("label");
          row.className = "sh-val";
          const box = document.createElement("input");
          box.type = "checkbox";
          box.checked = allowed.has(v.text);
          box.addEventListener("change", () => {
            if (box.checked) allowed.add(v.text);
            else allowed.delete(v.text);
            apply();
          });
          const name = document.createElement("span");
          name.textContent = v.text || t("sheets.blank");
          if (!v.text) name.className = "sh-muted";
          const n = document.createElement("span");
          n.className = "sh-muted";
          n.textContent = String(v.n);
          row.append(box, name, n);
          return row;
        }),
      );
      if (shown.length > max) {
        const more = document.createElement("div");
        more.className = "sh-muted sh-more";
        more.textContent = t("sheets.more", { n: shown.length - max });
        list.append(more);
      }
    };
    search.addEventListener("input", draw);
    const foot = document.createElement("div");
    foot.className = "sh-menu-f";
    const all = document.createElement("button");
    all.type = "button";
    all.className = "sh-link";
    all.textContent = t("sheets.all");
    all.addEventListener("click", () => {
      for (const v of values) allowed.add(v.text);
      apply();
      draw();
    });
    const none = document.createElement("button");
    none.type = "button";
    none.className = "sh-link";
    none.textContent = t("sheets.none");
    none.addEventListener("click", () => {
      allowed.clear();
      apply();
      draw();
    });
    const pick = document.createElement("button");
    pick.type = "button";
    pick.className = "sh-link";
    pick.textContent = t("sheets.selectColumn");
    pick.addEventListener("click", () => {
      this.closeMenu();
      this.select({ r1: 0, c1: c, r2: m.rows - 1, c2: c });
    });
    foot.append(all, none, pick);
    menu.append(head, item(ICON.up, t("sheets.sortUp"), m.sort?.col === c && m.sort.dir === 1, sortBy(1)), item(ICON.down, t("sheets.sortDown"), m.sort?.col === c && m.sort.dir === -1, sortBy(-1)));
    if (m.bodyEnd > m.bodyStart) menu.append(search, list, foot);
    else menu.append(foot);
    draw();
    menu.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !imeKey(e)) {
        e.stopPropagation();
        this.closeMenu();
        this.scroller.focus({ preventScroll: true });
      }
    });
    this.el.append(menu);
    this.menu = menu;
    const g = this.gridEl.getBoundingClientRect();
    const root = this.el.getBoundingClientRect();
    const w = menu.offsetWidth;
    const x = clamp(g.left - root.left + this.xOf(c), 8, Math.max(8, root.width - w - 8));
    menu.style.left = `${x}px`;
    menu.style.top = `${g.top - root.top + HH + 2}px`;
    menu.style.maxHeight = `${Math.max(160, root.height - (g.top - root.top) - HH - 16)}px`;
  }

  // ---------------------------------------------------------------- comment mode, state, end

  setCommenting(on: boolean, accent: string) {
    this.commenting = on;
    this.el.classList.toggle("commenting", on);
    if (accent) this.el.style.setProperty("--sh-accent", accent);
    if (!on) this.hoverEl.hidden = true;
    this.win.ok = false;
    this.paint();
  }

  /** The sheet shown and each sheet's scroll place. */
  save(): { sheet: string; scroll: Record<string, { x: number; y: number }> } {
    this.cur.scroll = { x: this.scroller.scrollLeft, y: this.scroller.scrollTop };
    const scroll: Record<string, { x: number; y: number }> = {};
    for (const [id, st] of this.states) scroll[id] = st.scroll;
    return { sheet: this.sheetId, scroll };
  }

  destroy() {
    this.gone = true;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.toastTimer);
    this.ro.disconnect();
    document.removeEventListener("pointerdown", this.onDocDown, true);
    this.el.remove();
  }
}
