/**
 * An endless plane to pan and zoom: drag anywhere (or with the middle button) or scroll to move, pinch or Ctrl/⌘ + wheel to
 * zoom around the pointer, a zoom menu (bottom right) and + − ⇧1 ⇧0. A kind puts its content in
 * `world` in world px; the engine keeps `--z` (the zoom) on it so content can keep sizes on screen,
 * reports presses that did not move (`onTap`) and hovers with the element and the world point, and
 * tells the kind when the view moved (`onView`) so it can load what came near and place overlays.
 * Shared by kinds that show things side by side (design's boards; a whiteboard's notes).
 */
import "./panzoom.css";

export type Box = { x: number; y: number; w: number; h: number };
export type View = { x: number; y: number; z: number };
/** A press the kind took over from panning (`onGrab`): it hears where the pointer goes until it ends. */
export type Grab = {
  move(at: { x: number; y: number }, e: PointerEvent): void;
  /** `cancelled`: a second finger came, or the system took the pointer: undo what was shown. */
  end(at: { x: number; y: number }, cancelled: boolean): void;
};
export type PanZoomText = { zoomIn: string; zoomOut: string; fit: string; actual: string; zoom: string };

export type PanZoomOptions = {
  host: HTMLElement;
  text: PanZoomText;
  /** What "fit all" shows (world px); null when there is nothing. */
  bounds(): Box | null;
  /** Room kept above the fitted box for labels (screen px). */
  fitTop?: number;
  onView?(): void;
  /** A press that did not move: the element under it (inside `el`) and the world point. */
  onTap?(target: Element, at: { x: number; y: number }): void;
  /** A press on the plane (first finger, main button): take it, or null to pan or tap. */
  onGrab?(target: Element, at: { x: number; y: number }, e: PointerEvent): Grab | null;
  /** The pointer moved over the plane (mouse only); target null when it left. */
  onHover?(target: Element | null, at: { x: number; y: number }): void;
  /** Where to start; "fit all" on the first frame when unset. */
  view?: View;
};

const MIN_Z = 0.02;
const MAX_Z = 4;
const STEPS = [0.02, 0.05, 0.1, 0.15, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 3, 4];

export function svgIcon(d: string, cls = "pz-ic"): SVGSVGElement {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("aria-hidden", "true");
  s.classList.add(cls);
  s.innerHTML = d;
  return s;
}

export function node<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export class PanZoom {
  /** The plane (fills the host); floating controls go in it with class `pz-ui`. */
  readonly el: HTMLElement;
  /** Content, in world px. */
  readonly world: HTMLElement;
  private x = 0;
  private y = 0;
  private z = 1;
  private zoomBtn: HTMLButtonElement;
  private menu: HTMLElement;
  private ro: ResizeObserver;

  constructor(private o: PanZoomOptions) {
    this.el = node("div", "pz");
    this.el.tabIndex = -1;
    this.world = node("div", "pz-world");
    this.el.append(this.world);
    const zoomBox = node("div", "pz-ui pz-zoom");
    this.zoomBtn = node("button", "pz-zoom-btn");
    this.zoomBtn.type = "button";
    this.zoomBtn.title = o.text.zoom;
    this.zoomBtn.setAttribute("aria-haspopup", "menu");
    this.zoomBtn.setAttribute("aria-expanded", "false");
    this.menu = node("div", "pz-menu");
    this.menu.setAttribute("role", "menu");
    this.menu.hidden = true;
    const item = (label: string, keys: string, run: () => void) => {
      const b = node("button", "pz-menu-item");
      b.type = "button";
      b.setAttribute("role", "menuitem");
      b.append(node("span", "", label), node("kbd", "", keys));
      b.addEventListener("click", () => {
        this.closeMenu();
        run();
      });
      return b;
    };
    this.menu.append(
      item(o.text.zoomIn, "+", () => this.step(1)),
      item(o.text.zoomOut, "−", () => this.step(-1)),
      item(o.text.fit, "⇧1", () => this.fit()),
      item(o.text.actual, "⇧0", () => this.zoomAt(1)),
    );
    this.zoomBtn.addEventListener("click", () => (this.menu.hidden ? this.openMenu() : this.closeMenu()));
    zoomBox.append(this.menu, this.zoomBtn);
    this.el.append(zoomBox);
    o.host.append(this.el);
    this.gestures();
    this.ro = new ResizeObserver(() => this.o.onView?.());
    this.ro.observe(this.el);
    window.addEventListener("keydown", this.onKey);
    document.addEventListener("pointerdown", this.onDocDown, true);
    if (o.view) this.set(o.view);
    else {
      this.apply();
      requestAnimationFrame(() => this.fit());
    }
  }

  destroy() {
    this.ro.disconnect();
    window.removeEventListener("keydown", this.onKey);
    document.removeEventListener("pointerdown", this.onDocDown, true);
    this.el.remove();
  }

  get view(): View {
    return { x: this.x, y: this.y, z: this.z };
  }

  get size(): { w: number; h: number } {
    return { w: this.el.clientWidth, h: this.el.clientHeight };
  }

  set(v: View) {
    this.x = v.x;
    this.y = v.y;
    this.z = v.z;
    this.apply();
  }

  /** A world point on the screen, relative to the plane. */
  toScreen(wx: number, wy: number): { x: number; y: number; z: number } {
    return { x: this.x + wx * this.z, y: this.y + wy * this.z, z: this.z };
  }

  /** Fit a box (world px) in view, never above `max`. */
  fitBox(box: Box | null, max = 1) {
    const { w: W, h: H } = this.size;
    if (!box || !W || !H) return;
    const pad = Math.min(64, W * 0.06);
    const top = this.o.fitTop ?? 0;
    const z = Math.max(MIN_Z, Math.min(max, (W - pad * 2) / Math.max(box.w, 1), (H - pad * 2 - top) / Math.max(box.h, 1)));
    this.set({ z, x: (W - box.w * z) / 2 - box.x * z, y: (H - box.h * z + top) / 2 - box.y * z });
  }

  fit() {
    this.fitBox(this.o.bounds());
  }

  zoomAt(z: number, cx = this.el.clientWidth / 2, cy = this.el.clientHeight / 2) {
    const nz = Math.max(MIN_Z, Math.min(MAX_Z, z));
    this.set({ x: cx - ((cx - this.x) / this.z) * nz, y: cy - ((cy - this.y) / this.z) * nz, z: nz });
  }

  step(dir: 1 | -1) {
    const next = dir > 0 ? STEPS.find((s) => s > this.z + 1e-3) : [...STEPS].reverse().find((s) => s < this.z - 1e-3);
    this.zoomAt(next ?? this.z);
  }

  private apply() {
    this.world.style.transform = `translate(${this.x}px, ${this.y}px) scale(${this.z})`;
    this.world.style.setProperty("--z", String(this.z));
    this.el.style.setProperty("--grid", `${Math.max(8, 24 * this.z)}px`);
    this.el.style.backgroundPosition = `${this.x}px ${this.y}px`;
    this.el.classList.toggle("far", this.z < 0.12);
    const pct = `${Math.round(this.z * 100)}%`;
    this.zoomBtn.replaceChildren(node("span", "", pct), svgIcon('<path d="M7 10l5 5 5-5"/>'));
    this.zoomBtn.setAttribute("aria-label", `${this.o.text.zoom}: ${pct}`);
    this.o.onView?.();
  }

  private openMenu() {
    this.menu.hidden = false;
    this.zoomBtn.setAttribute("aria-expanded", "true");
    (this.menu.firstElementChild as HTMLElement | null)?.focus();
  }

  private closeMenu() {
    this.menu.hidden = true;
    this.zoomBtn.setAttribute("aria-expanded", "false");
  }

  private onDocDown = (e: PointerEvent) => {
    if (!this.menu.hidden && !(e.target as Element).closest?.(".pz-zoom")) this.closeMenu();
  };

  private onKey = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || !this.el.isConnected || this.el.offsetParent === null) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.closest("input, textarea, select, [contenteditable]") || t.isContentEditable)) return;
    if (e.key === "Escape" && !this.menu.hidden) this.closeMenu();
    else if (e.key === "+" || e.key === "=") this.step(1);
    else if (e.key === "-" || e.key === "_") this.step(-1);
    else if (e.shiftKey && (e.code === "Digit1" || e.key === "!")) this.fit();
    else if (e.shiftKey && (e.code === "Digit0" || e.key === ")")) this.zoomAt(1);
    else return;
    e.preventDefault();
  };

  private local(e: { clientX: number; clientY: number }) {
    const r = this.el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /** The world point under a pointer event. */
  pointAt(e: { clientX: number; clientY: number }): { x: number; y: number } {
    return this.toWorld(this.local(e));
  }

  private toWorld(p: { x: number; y: number }) {
    return { x: (p.x - this.x) / this.z, y: (p.y - this.y) / this.z };
  }

  private gestures() {
    const el = this.el;
    // Wheel: pan; with Ctrl/⌘ (a trackpad pinch arrives as Ctrl + wheel) zoom around the pointer.
    el.addEventListener("wheel", (e) => {
      if ((e.target as Element).closest(".pz-menu")) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
      if (e.ctrlKey || e.metaKey) {
        const dy = Math.max(-60, Math.min(60, e.deltaY * unit));
        const p = this.local(e);
        this.zoomAt(this.z * Math.exp(-dy * 0.01), p.x, p.y);
      } else this.set({ x: this.x - e.deltaX * unit, y: this.y - e.deltaY * unit, z: this.z });
    }, { passive: false });
    // Pointers: one drags the plane, two pinch; a press that does not move is a tap.
    const pts = new Map<number, { x: number; y: number }>();
    let start: { x: number; y: number; target: Element } | null = null;
    let moved = false;
    let grab: Grab | null = null;
    let pinch: { d: number; z: number; mx: number; my: number } | null = null;
    const pair = () => {
      const [a, b] = [...pts.values()];
      return { d: Math.hypot(a!.x - b!.x, a!.y - b!.y) || 1, mx: (a!.x + b!.x) / 2, my: (a!.y + b!.y) / 2 };
    };
    el.addEventListener("pointerdown", (e) => {
      const t = e.target as Element;
      if (t.closest(".pz-ui, a, button, input, textarea, select")) return;
      if (e.pointerType === "mouse" && e.button !== 0 && e.button !== 1) return;
      if (e.button === 1) e.preventDefault();
      el.setPointerCapture(e.pointerId);
      const p = this.local(e);
      pts.set(e.pointerId, p);
      if (pts.size === 1) {
        start = { ...p, target: t };
        moved = false;
        grab = e.button === 1 ? null : (this.o.onGrab?.(t, this.toWorld(p), e) ?? null);
      } else if (pts.size === 2) {
        grab?.end(this.toWorld(p), true);
        grab = null;
        const q = pair();
        pinch = { d: q.d, z: this.z, mx: q.mx, my: q.my };
        moved = true;
      }
      el.focus({ preventScroll: true });
    });
    el.addEventListener("pointermove", (e) => {
      const p = this.local(e);
      if (!pts.has(e.pointerId)) {
        if (this.o.onHover && e.pointerType === "mouse") this.o.onHover(e.target as Element, this.toWorld(p));
        return;
      }
      const last = pts.get(e.pointerId)!;
      pts.set(e.pointerId, p);
      if (pinch && pts.size >= 2) {
        const q = pair();
        this.zoomAt(pinch.z * (q.d / pinch.d), q.mx, q.my);
        this.set({ x: this.x + q.mx - pinch.mx, y: this.y + q.my - pinch.my, z: this.z });
        pinch.mx = q.mx;
        pinch.my = q.my;
        return;
      }
      if (grab) return grab.move(this.toWorld(p), e);
      if (!moved && start && Math.hypot(p.x - start.x, p.y - start.y) < 4) return;
      moved = true;
      el.classList.add("panning");
      this.set({ x: this.x + p.x - last.x, y: this.y + p.y - last.y, z: this.z });
    });
    const end = (e: PointerEvent) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      if (pts.size < 2) pinch = null;
      if (grab) {
        const g = grab;
        grab = null;
        start = null;
        return g.end(this.toWorld(this.local(e)), e.type !== "pointerup");
      }
      if (pts.size) return;
      el.classList.remove("panning");
      if (!moved && start && e.type === "pointerup") this.o.onTap?.(start.target, this.toWorld(start));
      start = null;
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("pointerleave", () => this.o.onHover?.(null, { x: 0, y: 0 }));
  }
}
