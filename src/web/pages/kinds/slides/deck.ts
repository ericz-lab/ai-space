/**
 * A slide deck's viewer: the current slide on a stage, scaled to fit; a filmstrip of thumbnails; an
 * overview grid by section; the speaker notes; present mode (full screen, keys, click and swipe);
 * printing one slide per page. Each slide is a live frame of its own file at the deck's size, with
 * a cover (web/shared/cover.ts) so the viewer keeps every gesture. Used by the pages port's deck
 * page (public.ts) and the app's viewer (index.ts).
 *
 * Builds (`data-step="n"` in a slide) play only where the viewer can reach into the slide's
 * document: on the pages port (same origin). In the app's sandboxed preview every step shows.
 */
import { sections, type Deck, type Slide } from "../../../../space/pages/kinds/slides/format.ts";
import { cover } from "../../shared/cover.ts";
import { pressesControl } from "../../shared/keys.ts";
import { node, svgIcon } from "../../shared/panzoom.ts";
import "./slides.css";

export type DeckText = {
  prev: string; next: string; overview: string; notes: string; noNotes: string; present: string; print: string;
  alone: string; link: string; copied: string; exit: string; strip: string; comments: string; preparing: string;
};

export type DeckOptions = {
  host: HTMLElement;
  deck: Deck;
  text: DeckText;
  /** The slide's file, for a frame. */
  src(s: Slide): string;
  sandbox?: string;
  /** Where "open this slide alone" goes. */
  aloneHref(s: Slide): string;
  onLink?(s: Slide): void;
  /** Print: the default lays the slides out here and prints; the app opens the page's own address instead. */
  onPrint?(): void;
  /** More buttons in the bar, before the built-in ones (the app's "comment on this slide"). */
  tools?: HTMLElement[];
  /** Shown at the bar's left (the public page's deck title). */
  title?: string;
  /** Play builds (`data-step`): only when the slide frames are same-origin. */
  steps?: boolean;
  start?: string;
  notes?: boolean;
  /** The current slide changed. */
  onSlide?(s: Slide): void;
  /** Anything on screen moved: the stage was laid out again, another slide, overview on or off. */
  onView?(): void;
  /** A press on the stage outside present mode (slide px). */
  onStageClick?(s: Slide, x: number, y: number): void;
  /** The mouse over the stage (slide px); null when it left. */
  onStageHover?(s: Slide | null, x: number, y: number): void;
  /** A stage frame was made for a slide (it reports nothing until it is ready). */
  onFrame?(s: Slide): void;
};

const ICON = {
  grid: '<rect x="3.5" y="4" width="7.5" height="6.5" rx="1.5"/><rect x="13" y="4" width="7.5" height="6.5" rx="1.5"/><rect x="3.5" y="13.5" width="7.5" height="6.5" rx="1.5"/><rect x="13" y="13.5" width="7.5" height="6.5" rx="1.5"/>',
  prev: '<path d="M14.5 6l-6 6 6 6"/>',
  next: '<path d="M9.5 6l6 6-6 6"/>',
  notes: '<path d="M6.5 4h11A1.5 1.5 0 0 1 19 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 18.5v-13A1.5 1.5 0 0 1 6.5 4Z"/><path d="M8.5 9h7M8.5 12.5h7M8.5 16h4"/>',
  present: '<path d="M8 5.5v13l10.5-6.5Z"/>',
  print: '<path d="M7 9V4h10v5"/><rect x="3.5" y="9" width="17" height="8" rx="2"/><path d="M7 14h10v6H7z"/>',
  alone: '<path d="M14 4h6v6M20 4l-8 8"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
};

/** Stage frames kept loaded (the current slide, its neighbours, recently seen ones). */
const KEEP = 6;
const STEP_CSS = "html[data-wp-steps] [data-step]{transition:opacity .4s ease,translate .4s ease}[data-step][data-wp-hidden]{opacity:0!important;translate:0 18px}";

export function button(cls: string, icon: string, label: string): HTMLButtonElement {
  const b = node("button", `sl-btn ${cls}`);
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.append(svgIcon(icon, "sl-ic"));
  return b;
}

/** Scrolls `box` (only it, never the page around it) so `item` is in view. */
function reveal(box: HTMLElement, item: HTMLElement) {
  const b = box.getBoundingClientRect();
  const r = item.getBoundingClientRect();
  if (!b.width || !b.height) return;
  if (r.top < b.top) box.scrollTop += r.top - b.top - 12;
  else if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom + 12;
  if (r.left < b.left) box.scrollLeft += r.left - b.left - 12;
  else if (r.right > b.right) box.scrollLeft += r.right - b.right + 12;
}

/**
 * Lets a same-origin slide print its backgrounds with the browser's "background graphics" off:
 * colors are exact, and the page's own background (which the browser moves to the canvas, and
 * drops in print whatever the page says) is painted again by a layer behind everything.
 */
function printable(doc: Document | null | undefined) {
  if (!doc?.body) return;
  const st = doc.createElement("style");
  st.textContent = "*{-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important}";
  (doc.head ?? doc.documentElement).append(st);
  const win = doc.defaultView!;
  const painted = (e: Element) => {
    const c = win.getComputedStyle(e);
    return c.backgroundImage !== "none" || !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(c.backgroundColor) ? c : null;
  };
  const c = painted(doc.documentElement) ?? painted(doc.body);
  if (!c) return;
  const layer = doc.createElement("div");
  layer.setAttribute("aria-hidden", "true");
  layer.style.cssText = "position:fixed;inset:0;z-index:-2147483647;pointer-events:none";
  for (const k of ["backgroundColor", "backgroundImage", "backgroundSize", "backgroundPosition", "backgroundRepeat"] as const) layer.style[k] = c[k];
  doc.body.prepend(layer);
}

/** The highest `data-step` in a same-origin slide document; 0 when it has none or cannot be read. */
function maxStep(f: HTMLIFrameElement | undefined): number {
  try {
    const doc = f?.contentDocument;
    if (!doc) return 0;
    let n = 0;
    for (const e of doc.querySelectorAll("[data-step]")) n = Math.max(n, Number((e as HTMLElement).dataset.step) || 0);
    return n;
  } catch {
    return 0;
  }
}

export class DeckView {
  readonly root: HTMLElement;
  private bar: HTMLElement;
  private count: HTMLElement;
  private stage: HTMLElement;
  private fit: HTMLElement;
  private shield: HTMLElement;
  private strip: HTMLElement;
  private grid: HTMLElement | null = null;
  private notesEl: HTMLElement;
  private hud: HTMLElement;
  private frames = new Map<string, HTMLIFrameElement>();
  private thumbs = new Map<string, HTMLElement>();
  private observer: IntersectionObserver;
  private resize: ResizeObserver;
  private scale = 1;
  private i = 0;
  /** The build step shown on the current slide (Infinity: all). */
  private step = Infinity;
  private presenting = false;
  private hudTimer = 0;
  private gone = false;
  private printing: HTMLElement | null = null;

  constructor(private o: DeckOptions) {
    const d = o.deck;
    const t = o.text;
    this.root = node("div", "sl");
    this.root.style.setProperty("--sw", String(d.w));
    this.root.style.setProperty("--sh", String(d.h));
    this.root.tabIndex = -1;

    // The bar: overview, title, previous / n of m / next, the tools.
    this.bar = node("div", "sl-bar");
    const left = node("div", "sl-bar-l");
    const ov = button("sl-ov", ICON.grid, t.overview);
    ov.addEventListener("click", () => this.setOverview(!this.overview));
    left.append(ov);
    if (o.title) left.append(node("b", "sl-title", o.title));
    const nav = node("div", "sl-nav");
    const prev = button("sl-prev", ICON.prev, t.prev);
    prev.addEventListener("click", () => this.prev());
    const next = button("sl-next", ICON.next, t.next);
    next.addEventListener("click", () => this.next());
    this.count = node("span", "sl-count");
    nav.append(prev, this.count, next);
    const right = node("div", "sl-bar-r");
    const notes = button("sl-nt", ICON.notes, t.notes);
    notes.addEventListener("click", () => this.setNotes(!this.notesOn));
    const link = button("sl-link", ICON.link, t.link);
    link.hidden = !o.onLink;
    link.addEventListener("click", () => {
      o.onLink?.(this.current);
      link.replaceChildren(svgIcon(ICON.check, "sl-ic"));
      link.title = t.copied;
      setTimeout(() => {
        link.replaceChildren(svgIcon(ICON.link, "sl-ic"));
        link.title = t.link;
      }, 1400);
    });
    const alone = node("a", "sl-btn sl-alone");
    alone.target = "_blank";
    alone.rel = "noopener";
    alone.title = t.alone;
    alone.setAttribute("aria-label", t.alone);
    alone.append(svgIcon(ICON.alone, "sl-ic"));
    const print = button("sl-print-btn", ICON.print, t.print);
    print.addEventListener("click", () => (o.onPrint ? o.onPrint() : void this.print()));
    const present = node("button", "sl-present");
    present.type = "button";
    present.title = `${t.present} (F)`;
    present.append(svgIcon(ICON.present, "sl-ic"), node("span", "", t.present));
    present.addEventListener("click", () => this.present());
    right.append(...(o.tools ?? []), notes, link, alone, print, present);
    this.bar.append(left, nav, right);

    // The body: the filmstrip beside the stage, the notes under it.
    const body = node("div", "sl-body");
    this.strip = node("div", "sl-strip");
    this.strip.setAttribute("role", "listbox");
    this.strip.setAttribute("aria-label", t.strip);
    const center = node("div", "sl-center");
    this.stage = node("div", "sl-stage");
    this.fit = node("div", "sl-fit");
    this.shield = cover("stage");
    this.fit.append(this.shield);
    this.stage.append(this.fit);
    this.notesEl = node("div", "sl-notes");
    this.notesEl.hidden = true;
    center.append(this.stage, this.notesEl);
    body.append(this.strip, center);

    // Present mode's own controls, shown when the pointer moves.
    this.hud = node("div", "sl-hud");
    const hp = button("", ICON.prev, t.prev);
    hp.addEventListener("click", (e) => { e.stopPropagation(); this.prev(); });
    const hn = button("", ICON.next, t.next);
    hn.addEventListener("click", (e) => { e.stopPropagation(); this.next(); });
    const hx = button("", ICON.close, t.exit);
    hx.addEventListener("click", (e) => { e.stopPropagation(); this.exitPresent(); });
    this.hud.append(hp, node("span", "sl-hud-n"), hn, hx);

    this.root.append(this.bar, body, this.hud);
    o.host.append(this.root);

    this.observer = new IntersectionObserver((list) => {
      for (const e of list) if (e.isIntersecting) this.loadThumb(e.target as HTMLElement);
    }, { rootMargin: "300px" });
    this.buildStrip();
    this.resize = new ResizeObserver(() => this.layout());
    this.resize.observe(this.stage);
    this.wireStage();
    document.addEventListener("keydown", this.onKey);
    document.addEventListener("fullscreenchange", this.onFullscreen);
    window.addEventListener("afterprint", this.onAfterPrint);

    const at = o.start ? d.slides.findIndex((s) => s.id === o.start) : -1;
    this.setNotes(!!o.notes);
    this.go(Math.max(0, at), true);
  }

  destroy() {
    this.gone = true;
    clearTimeout(this.hudTimer);
    this.observer.disconnect();
    this.resize.disconnect();
    document.removeEventListener("keydown", this.onKey);
    document.removeEventListener("fullscreenchange", this.onFullscreen);
    window.removeEventListener("afterprint", this.onAfterPrint);
    if (document.fullscreenElement === this.root) void document.exitFullscreen().catch(() => {});
    this.onAfterPrint();
    this.root.remove();
  }

  get current(): Slide {
    return this.o.deck.slides[this.i]!;
  }

  get index() {
    return this.i;
  }

  get overview() {
    return this.root.classList.contains("overview");
  }

  get notesOn() {
    return !this.notesEl.hidden;
  }

  slide(id: string): Slide | undefined {
    return this.o.deck.slides.find((s) => s.id === id);
  }

  /** The frame on the stage now. */
  stageFrame(): HTMLIFrameElement | null {
    return this.overview ? null : this.frames.get(this.current.id) ?? null;
  }

  /** A point of a slide (slide px) on the host, with the scale; null when that slide is not on the stage. */
  toHost(id: string, x: number, y: number): { x: number; y: number; z: number } | null {
    if (this.overview || this.presenting || id !== this.current.id) return null;
    const h = this.o.host.getBoundingClientRect();
    const f = this.fit.getBoundingClientRect();
    return { x: f.left - h.left + x * this.scale, y: f.top - h.top + y * this.scale, z: this.scale };
  }

  set commenting(on: boolean) {
    this.root.classList.toggle("commenting", on);
  }

  /** How many comments each slide has (a mark on its thumbnail). */
  setMarks(counts: Map<string, number>) {
    for (const [id, th] of this.thumbs) {
      const n = counts.get(id) ?? 0;
      const m = th.querySelector<HTMLElement>(".sl-mark")!;
      m.hidden = !n;
      m.textContent = String(n);
      m.title = this.o.text.comments.replace("{n}", String(n));
    }
  }

  /** Show slide `i`; arriving from the slide after it shows every build. */
  go(i: number, first = false) {
    const d = this.o.deck;
    i = Math.max(0, Math.min(d.slides.length - 1, i));
    const back = i < this.i;
    const changed = i !== this.i || first;
    this.i = i;
    const s = this.current;
    this.step = back ? Infinity : 0;
    if (!this.frames.has(s.id)) this.makeFrame(s);
    // The next slide loads ahead, so stepping forward is instant.
    const ahead = d.slides[i + 1];
    if (ahead && !this.frames.has(ahead.id)) this.makeFrame(ahead);
    for (const [id, f] of this.frames) f.classList.toggle("on", id === s.id);
    this.trim();
    this.applySteps();
    this.count.textContent = `${i + 1} / ${d.slides.length}`;
    this.hud.querySelector(".sl-hud-n")!.textContent = `${i + 1} / ${d.slides.length}`;
    this.bar.querySelector<HTMLButtonElement>(".sl-prev")!.disabled = i === 0;
    this.bar.querySelector<HTMLButtonElement>(".sl-next")!.disabled = i === d.slides.length - 1;
    this.bar.querySelector<HTMLAnchorElement>(".sl-alone")!.href = this.o.aloneHref(s);
    for (const [id, th] of this.thumbs) {
      const on = id === s.id;
      th.setAttribute("aria-selected", String(on));
      if (on && changed) reveal(this.strip, th);
    }
    for (const c of this.grid?.querySelectorAll<HTMLElement>(".sl-card") ?? []) c.classList.toggle("on", c.dataset.id === s.id);
    this.renderNotes();
    if (changed) this.o.onSlide?.(s);
    this.layout();
  }

  goTo(id: string) {
    const i = this.o.deck.slides.findIndex((s) => s.id === id);
    if (i < 0) return;
    if (this.overview) this.setOverview(false);
    this.go(i);
  }

  /** The next build of this slide, else the next slide. */
  next() {
    if (this.o.steps && this.step < maxStep(this.frames.get(this.current.id))) {
      this.step++;
      this.applySteps();
      return;
    }
    if (this.i < this.o.deck.slides.length - 1) this.go(this.i + 1);
  }

  prev() {
    const max = this.o.steps ? maxStep(this.frames.get(this.current.id)) : 0;
    if (max && this.step > 0) {
      this.step = Math.min(this.step, max) - 1;
      this.applySteps();
      return;
    }
    if (this.i > 0) this.go(this.i - 1);
  }

  setOverview(on: boolean) {
    if (on === this.overview) return;
    if (on && !this.grid) this.buildGrid();
    this.root.classList.toggle("overview", on);
    this.bar.querySelector(".sl-ov")!.setAttribute("aria-pressed", String(on));
    const card = this.grid!.querySelector<HTMLElement>(".sl-card.on");
    if (on && card) reveal(this.grid!, card);
    this.layout();
  }

  setNotes(on: boolean) {
    this.notesEl.hidden = !on;
    this.root.classList.toggle("notes-on", on);
    this.bar.querySelector(".sl-nt")!.setAttribute("aria-pressed", String(on));
    this.renderNotes();
    this.layout();
  }

  /** Full screen: the stage alone on black; keys, clicks and swipes move through the deck and its builds. */
  present() {
    if (this.presenting) return;
    this.presenting = true;
    if (this.overview) this.setOverview(false);
    this.root.classList.add("present");
    this.root.focus({ preventScroll: true });
    // Without the Fullscreen API (iPhone Safari) the deck still fills the window.
    this.root.requestFullscreen?.().catch(() => {});
    this.poke();
    this.layout();
  }

  exitPresent() {
    if (!this.presenting) return;
    this.presenting = false;
    this.root.classList.remove("present");
    if (document.fullscreenElement === this.root) void document.exitFullscreen().catch(() => {});
    this.layout();
  }

  /** Lays every slide out one per page (the page sized to the slide) and opens the print dialog once they are loaded. */
  async print() {
    if (this.printing) return;
    const d = this.o.deck;
    const host = node("div", "sl-print");
    host.setAttribute("aria-hidden", "true");
    const style = node("style", "");
    style.textContent = `@page{size:${d.w}px ${d.h}px;margin:0}`;
    host.append(style);
    const loads: Promise<void>[] = [];
    for (const s of d.slides) {
      const page = node("div", "sl-page");
      page.style.cssText = `width:${d.w}px;height:${d.h}px`;
      const f = document.createElement("iframe");
      f.width = String(d.w);
      f.height = String(d.h);
      f.title = s.title;
      f.tabIndex = -1;
      if (this.o.sandbox !== undefined) f.setAttribute("sandbox", this.o.sandbox);
      loads.push(new Promise((ok) => f.addEventListener("load", () => {
        // Backgrounds are the slide: print them even when the browser's "background graphics" is off.
        try {
          printable(f.contentDocument);
        } catch {}
        ok();
      }, { once: true })));
      f.src = this.o.src(s);
      page.append(f);
      host.append(page);
    }
    const wait = node("div", "sl-wait", this.o.text.preparing);
    this.root.append(wait);
    // Outside the viewer, so nothing around it is printed; the print styles show only it.
    document.body.append(host);
    this.printing = host;
    await Promise.race([Promise.all(loads), new Promise((r) => setTimeout(r, 20000))]);
    await (document.fonts?.ready ?? Promise.resolve());
    await new Promise((r) => setTimeout(r, 400));
    wait.remove();
    if (this.gone || this.printing !== host) return;
    window.print();
  }

  // ------------------------------------------------------------------ inside

  private onAfterPrint = () => {
    this.printing?.remove();
    this.printing = null;
  };

  private onFullscreen = () => {
    if (!document.fullscreenElement && this.presenting) this.exitPresent();
    else this.layout();
  };

  private onKey = (e: KeyboardEvent) => {
    if (this.gone || e.altKey) return;
    const tgt = e.target as HTMLElement | null;
    if (tgt && (tgt.closest?.("input, textarea, select, [contenteditable]") || tgt.isContentEditable)) return;
    if (pressesControl(e)) return;
    // The app's other views (its list, a dialog) keep their keys: only when the deck is on screen.
    if (!this.root.isConnected || !this.root.offsetParent && !this.presenting) return;
    if ((e.metaKey || e.ctrlKey) && (e.key === "p" || e.key === "P") && !this.o.onPrint) {
      e.preventDefault();
      void this.print();
      return;
    }
    if (e.metaKey || e.ctrlKey) return;
    const k = e.key;
    let done = true;
    if (k === "ArrowRight" || k === "ArrowDown" || k === "PageDown" || (k === " " && !e.shiftKey) || (k === "Enter" && this.presenting)) this.next();
    else if (k === "ArrowLeft" || k === "ArrowUp" || k === "PageUp" || (k === " " && e.shiftKey)) this.prev();
    else if (k === "Home") this.go(0);
    else if (k === "End") this.go(this.o.deck.slides.length - 1);
    else if (k === "f" || k === "F") this.presenting ? this.exitPresent() : this.present();
    else if (k === "g" || k === "G") this.setOverview(!this.overview);
    else if (k === "n" || k === "N") this.setNotes(!this.notesOn);
    else if (k === "Escape" && this.presenting) this.exitPresent();
    else if (k === "Escape" && this.overview) this.setOverview(false);
    else done = false;
    if (done) {
      e.preventDefault();
      if (this.presenting) this.poke();
    }
  };

  /** Present mode: show its controls for a moment. */
  private poke() {
    this.root.classList.add("hud-on");
    clearTimeout(this.hudTimer);
    this.hudTimer = window.setTimeout(() => this.root.classList.remove("hud-on"), 2200);
  }

  private slidePoint(e: PointerEvent | MouseEvent) {
    const r = this.fit.getBoundingClientRect();
    return { x: (e.clientX - r.left) / this.scale, y: (e.clientY - r.top) / this.scale };
  }

  private wireStage() {
    let down: { x: number; y: number; id: number; t: number } | null = null;
    this.stage.addEventListener("pointerdown", (e) => {
      down = { x: e.clientX, y: e.clientY, id: e.pointerId, t: Date.now() };
    });
    this.stage.addEventListener("pointerup", (e) => {
      if (!down || down.id !== e.pointerId) return;
      const dx = e.clientX - down.x;
      const dy = e.clientY - down.y;
      down = null;
      // A swipe sideways moves through the deck (touch, or a drag with the mouse).
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        if (dx < 0) this.next();
        else this.prev();
        if (this.presenting) this.poke();
        return;
      }
      if (Math.abs(dx) > 8 || Math.abs(dy) > 8) return;
      const onSlide = e.target instanceof Element && e.target.closest(".sl-fit");
      if (this.presenting) {
        const r = this.stage.getBoundingClientRect();
        if (e.clientX - r.left < r.width / 3) this.prev();
        else this.next();
        this.poke();
        return;
      }
      if (!onSlide) {
        this.o.onStageClick?.(this.current, -1, -1);
        return;
      }
      const p = this.slidePoint(e);
      this.o.onStageClick?.(this.current, p.x, p.y);
    });
    this.stage.addEventListener("pointermove", (e) => {
      if (this.presenting) {
        if (e.pointerType === "mouse") this.poke();
        return;
      }
      if (e.pointerType !== "mouse" || !this.o.onStageHover) return;
      if (e.target instanceof Element && e.target.closest(".sl-fit")) {
        const p = this.slidePoint(e);
        this.o.onStageHover(this.current, p.x, p.y);
      } else this.o.onStageHover(null, 0, 0);
    });
    this.stage.addEventListener("pointerleave", () => this.o.onStageHover?.(null, 0, 0));
    this.hud.addEventListener("pointermove", () => this.poke());
  }

  private makeFrame(s: Slide) {
    const f = document.createElement("iframe");
    f.className = "sl-frame";
    f.width = String(this.o.deck.w);
    f.height = String(this.o.deck.h);
    f.title = s.title;
    f.tabIndex = -1;
    if (this.o.sandbox !== undefined) f.setAttribute("sandbox", this.o.sandbox);
    f.addEventListener("load", () => {
      if (s.id === this.current.id) {
        if (this.step === Infinity && this.o.steps) this.step = maxStep(f);
        this.applySteps();
      } else this.applySteps(f, 0);
    });
    f.src = this.o.src(s);
    this.fit.insertBefore(f, this.shield);
    this.frames.set(s.id, f);
    this.o.onFrame?.(s);
  }

  /** Keep the current slide, the ones next to it and the most recently seen. */
  private trim() {
    if (this.frames.size <= KEEP) return;
    const near = new Set([this.i - 1, this.i, this.i + 1].map((i) => this.o.deck.slides[i]?.id));
    for (const [id, f] of this.frames) {
      if (this.frames.size <= KEEP) break;
      if (near.has(id)) continue;
      f.remove();
      this.frames.delete(id);
    }
  }

  /** Hides the builds past the step in a same-origin slide (the current one by default). */
  private applySteps(f = this.frames.get(this.current.id), step = this.step) {
    if (!this.o.steps || !f) return;
    try {
      const doc = f.contentDocument;
      if (!doc?.documentElement) return;
      if (!doc.getElementById("wp-steps")) {
        const st = doc.createElement("style");
        st.id = "wp-steps";
        st.textContent = STEP_CSS;
        (doc.head ?? doc.documentElement).append(st);
      }
      for (const e of doc.querySelectorAll<HTMLElement>("[data-step]")) e.toggleAttribute("data-wp-hidden", (Number(e.dataset.step) || 0) > step);
      // Transitions only once the first state is drawn, so a slide never fades out as it loads.
      requestAnimationFrame(() => doc.documentElement.setAttribute("data-wp-steps", ""));
    } catch {}
  }

  private layout() {
    if (this.gone) return;
    const d = this.o.deck;
    const W = this.stage.clientWidth;
    const H = this.stage.clientHeight;
    if (W && H) {
      const pad = this.presenting ? 0 : W < 500 ? 10 : 28;
      this.scale = Math.max(0.01, Math.min((W - pad * 2) / d.w, (H - pad * 2) / d.h));
      const w = d.w * this.scale;
      const h = d.h * this.scale;
      this.fit.style.cssText = `width:${w}px;height:${h}px;left:${(W - w) / 2}px;top:${(H - h) / 2}px;--s:${this.scale}`;
    }
    this.o.onView?.();
  }

  private renderNotes() {
    if (this.notesEl.hidden) return;
    const s = this.current;
    const head = node("div", "sl-notes-h", `${this.i + 1}. ${s.title}`);
    const body = node("div", s.notes ? "sl-notes-b" : "sl-notes-b none", s.notes ?? this.o.text.noNotes);
    this.notesEl.replaceChildren(head, body);
  }

  /** A slide's thumbnail: its number, a small live frame (loaded when it comes near), its comment mark. */
  private thumb(s: Slide, i: number, cls: string): HTMLElement {
    const b = node("button", cls);
    b.type = "button";
    b.dataset.id = s.id;
    b.title = s.title;
    const box = node("span", "sl-tbox");
    box.append(node("span", "sl-ph", s.title));
    const mark = node("span", "sl-mark");
    mark.hidden = true;
    box.append(mark);
    b.append(node("span", "sl-num", String(i + 1)), box);
    b.addEventListener("click", () => {
      if (this.overview) this.setOverview(false);
      this.go(i);
    });
    this.observer.observe(b);
    return b;
  }

  private loadThumb(b: HTMLElement) {
    this.observer.unobserve(b);
    const s = this.slide(b.dataset.id!);
    const box = b.querySelector(".sl-tbox");
    if (!s || !box || box.querySelector("iframe")) return;
    const f = document.createElement("iframe");
    f.width = String(this.o.deck.w);
    f.height = String(this.o.deck.h);
    f.tabIndex = -1;
    f.setAttribute("aria-hidden", "true");
    f.loading = "lazy";
    if (this.o.sandbox !== undefined) f.setAttribute("sandbox", this.o.sandbox);
    f.src = this.o.src(s);
    box.querySelector(".sl-ph")?.replaceWith(f);
  }

  private buildStrip() {
    const groups = sections(this.o.deck);
    let n = 0;
    for (const g of groups) {
      if (g.name && groups.length > 1) this.strip.append(node("div", "sl-sec", g.name));
      for (const s of g.slides) {
        const th = this.thumb(s, n++, "sl-thumb");
        th.setAttribute("role", "option");
        this.thumbs.set(s.id, th);
        this.strip.append(th);
      }
    }
  }

  private buildGrid() {
    this.grid = node("div", "sl-grid");
    let n = 0;
    for (const g of sections(this.o.deck)) {
      const sec = node("section", "sl-gsec");
      if (g.name) sec.append(node("h3", "sl-gh", g.name));
      const cards = node("div", "sl-cards");
      for (const s of g.slides) {
        const c = this.thumb(s, n++, "sl-card");
        c.append(node("span", "sl-ct", s.title));
        if (s.id === this.current.id) c.classList.add("on");
        cards.append(c);
      }
      sec.append(cards);
      this.grid.append(sec);
    }
    this.root.querySelector(".sl-body")!.append(this.grid);
  }
}
