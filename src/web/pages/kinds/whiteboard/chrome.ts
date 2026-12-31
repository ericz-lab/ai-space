/**
 * What is around a board being edited: its name with undo and the save state (top left), the style
 * of what is drawn or picked (under it), the tools (bottom), the menu of a right click and the small
 * map. It shows the editor's state and calls its actions; it decides nothing.
 */
import { INKS, type ShapeKind, SHAPES } from "../../../../space/pages/kinds/whiteboard/format.ts";
import { boundsOf } from "../../../../space/pages/kinds/whiteboard/layout.ts";
import { marks, outline } from "../../../../space/pages/kinds/whiteboard/outline.ts";
import { imeKey } from "../../../ime-keys.ts";
import { node, svgIcon } from "../../shared/panzoom.ts";
import type { Action, Editor, Tool } from "./editor.ts";
import type { SaveState } from "./saver.ts";

const ICONS = {
  select: '<path d="M6 3.5 18.5 11l-5.6 1.6L10 18z"/>',
  hand: '<path d="M8 12.5V6a1.5 1.5 0 0 1 3 0v5m0-1V4.8a1.5 1.5 0 0 1 3 0V11m0-4.2a1.5 1.5 0 0 1 3 0V14a6 6 0 0 1-6 6c-3 0-4.3-1.3-5.7-3.8L3.9 13a1.5 1.5 0 0 1 2.6-1.5L8 13.5"/>',
  pen: '<path d="m4 20 1.2-4.6L16.4 4.2a2 2 0 0 1 2.8 0l.6.6a2 2 0 0 1 0 2.8L8.6 18.8zM14.5 6.2l3.3 3.3"/>',
  highlight: '<path d="m9 14.5-1.5 4H4.5l1.8-5.2L15 4.6a1.8 1.8 0 0 1 2.5 0l1.9 1.9a1.8 1.8 0 0 1 0 2.5L10.7 17.7M6.3 13.3l4.4 4.4M13 20h7"/>',
  eraser: '<path d="m8.5 19-4.3-4.3a2 2 0 0 1 0-2.8l7.7-7.7a2 2 0 0 1 2.8 0l5.1 5.1a2 2 0 0 1 0 2.8L13 19zM8 8l8 8M8.5 19.5H20"/>',
  arrow: '<path d="M5 19 19 5M9.5 5H19v9.5"/>',
  line: '<path d="M5 19 19 5"/>',
  text: '<path d="M5 7V5h14v2M12 5v14M9 19h6"/>',
  note: '<path d="M5 4h14a1 1 0 0 1 1 1v9l-6 6H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM20 14h-5a1 1 0 0 0-1 1v5"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="m4 17 5-4 3 2.4 3.5-3.4 5 4.5"/>',
  frame: '<path d="M7.5 3v18M16.5 3v18M3 7.5h18M3 16.5h18"/>',
  laser: '<path d="M4 20 13 11M15.5 3.5v3M20.5 8.5h-3M19.6 4.4l-2.1 2.1M11.5 5l1.6 1.6M19 12.5l-1.6-1.6"/>',
  lock: '<rect x="5" y="10.5" width="14" height="9.5" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>',
  undo: '<path d="M8.5 5 4 9.5 8.5 14M4.5 9.5H14a5.5 5.5 0 0 1 0 11h-3"/>',
  redo: '<path d="M15.5 5 20 9.5 15.5 14M19.5 9.5H10a5.5 5.5 0 0 0 0 11h3"/>',
  palette: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17M12 8h7.4M12 12h8.5M12 16h7.4"/>',
  more: '<circle cx="6" cy="12" r=".6"/><circle cx="12" cy="12" r=".6"/><circle cx="18" cy="12" r=".6"/>',
  map: '<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><rect x="11.5" y="11" width="6" height="5" rx="1"/>',
  down: '<path d="m8 10 4 4 4-4"/>',
};

/** A shape's picture from its own outline. */
function shapeIcon(s: ShapeKind): string {
  const b = { x: 4, y: s === "pill" || s === "rect" || s === "rounded" ? 6.5 : 4, w: 16, h: s === "pill" || s === "rect" || s === "rounded" ? 11 : 16 };
  if (s === "rounded") return '<rect x="4" y="6.5" width="16" height="11" rx="3"/>';
  const d = (pts: readonly (readonly [number, number])[], shut: boolean) => `<path d="M${pts.map((p) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join("L")}${shut ? "Z" : ""}"/>`;
  return d(outline(s, b), true) + marks(s, b).map((m) => d(m, false)).join("");
}

const MAC = navigator.platform.startsWith("Mac") || /iP(hone|ad)/.test(navigator.platform);
const key = (k: string) => (MAC ? k : k.replace("⌘", "Ctrl+").replace("⇧", "Shift+").replace("⌥", "Alt+").replace("⌫", "Del"));

const TOOLS: [Tool | "image" | "more", string][] = [
  ["select", "V"], ["hand", "H"], ["pen", "D"], ["eraser", "E"], ["arrow", "A"], ["text", "T"], ["note", "N"], ["image", "⌘U"], ["shape", "R"], ["line", "L"], ["highlight", "⇧D"], ["laser", "K"], ["frame", "F"],
];
const FILLS = ["none", "paper", "tint", "hatch", "solid"] as const;
const DASHES = ["solid", "dashed", "dotted", "draw"] as const;
const SIZES = ["s", "m", "l", "xl"] as const;
const OPACITY = [10, 25, 50, 75, 100];
/** The picture of a fill, a line, on a small button. */
const FILL_ICON = {
  none: '<rect x="5" y="5" width="14" height="14" rx="3" stroke-dasharray="2.5 2.5"/>', paper: '<rect x="5" y="5" width="14" height="14" rx="3"/>',
  tint: '<rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor" fill-opacity=".22"/>', hatch: '<rect x="5" y="5" width="14" height="14" rx="3"/><path d="M6 13l7-7M6 18 18 6M11 18l7-7" stroke-width="1.2"/>',
  solid: '<rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor"/>',
};
const DASH_ICON = {
  solid: '<path d="M4 12h16"/>', dashed: '<path d="M4 12h16" stroke-dasharray="4 3.5"/>', dotted: '<path d="M4 12h16" stroke-dasharray=".1 4"/>',
  draw: '<path d="M4 13c2-3 4 2 6.5-1s4 2 9.5-1"/>',
};

type Entry = [Action, string] | "-";
const MAP = { w: 200, h: 132 };

export class Chrome {
  private head = node("div", "pz-ui wb-head");
  private name = node("input", "wb-name");
  private saved = node("span", "wb-saved");
  private undo: HTMLButtonElement;
  private redo: HTMLButtonElement;
  private look = node("div", "pz-ui wb-look");
  private lookOpen: boolean;
  private tools = node("div", "pz-ui wb-tools");
  private shapes = node("div", "wb-pop wb-shapes");
  private pop = node("div", "wb-pop wb-context");
  private clash = node("div", "pz-ui wb-clash");
  private map = node("canvas", "pz-ui wb-map");
  private mapDue = 0;
  private marks: { el: HTMLElement; on(): boolean }[] = [];
  private shapeBtn!: HTMLButtonElement;

  constructor(private e: Editor) {
    const { t } = e;
    const el = e.board.pz.el;
    this.lookOpen = el.clientWidth >= 760;

    this.name.placeholder = t("untitledBoard");
    this.name.setAttribute("aria-label", t("boardName"));
    this.name.maxLength = 200;
    this.name.addEventListener("change", () => e.rename(this.name.value));
    this.name.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (imeKey(ev)) return;
      if (ev.key === "Escape") this.name.value = e.title;
      if (ev.key === "Enter" || ev.key === "Escape") this.name.blur();
    });
    this.undo = this.button(ICONS.undo, `${t("undo")} ${key("⌘Z")}`, () => e.act("undo"));
    this.redo = this.button(ICONS.redo, `${t("redo")} ${key("⇧⌘Z")}`, () => e.act("redo"));
    const palette = this.button(ICONS.palette, t("style"), () => {
      this.lookOpen = !this.lookOpen;
      this.paint();
    });
    this.marks.push({ el: palette, on: () => this.lookOpen });
    this.saved.setAttribute("role", "status");
    this.head.append(this.name, this.saved, this.undo, this.redo, palette);

    this.buildLook();
    this.buildTools();
    this.pop.hidden = this.shapes.hidden = this.clash.hidden = true;
    this.pop.setAttribute("role", "menu");
    // A long menu scrolls instead of panning the board.
    this.pop.addEventListener("wheel", (e) => e.stopPropagation());
    this.clash.setAttribute("role", "alert");
    const take = node("button", "wb-btn", t("clash.theirs"));
    const keep = node("button", "wb-btn wb-strong", t("clash.mine"));
    take.type = keep.type = "button";
    take.addEventListener("click", () => void e.resolve(false));
    keep.addEventListener("click", () => void e.resolve(true));
    this.clash.append(node("span", "wb-clash-text", t("clash")), take, keep);

    this.map.width = MAP.w * 2;
    this.map.height = MAP.h * 2;
    this.map.hidden = localGet("wpages.board.map") !== "1";
    this.map.setAttribute("aria-hidden", "true");
    this.map.addEventListener("pointerdown", (ev) => {
      this.map.setPointerCapture(ev.pointerId);
      this.mapTo(ev);
    });
    this.map.addEventListener("pointermove", (ev) => { if (ev.buttons & 1) this.mapTo(ev); });
    const mapBtn = e.board.addButton(ICONS.map, t("map"), () => {
      this.map.hidden = !this.map.hidden;
      localSet("wpages.board.map", this.map.hidden ? null : "1");
      this.paint();
      this.moved();
    });
    mapBtn.querySelector("span")?.remove();
    mapBtn.setAttribute("aria-label", t("map"));
    this.marks.push({ el: mapBtn, on: () => !this.map.hidden });
    e.board.addExport(t("json"), () => e.board.offer(new Blob([e.json()], { type: "application/json" }), "json"));
    el.append(this.head, this.look, this.tools, this.shapes, this.pop, this.clash, this.map);
    document.addEventListener("pointerdown", this.onDocDown, true);
    this.state("saved");
    this.paint();
  }

  destroy() {
    document.removeEventListener("pointerdown", this.onDocDown, true);
    cancelAnimationFrame(this.mapDue);
  }

  /** Comment mode: only the board is there. */
  hide(on: boolean) {
    this.e.board.pz.el.classList.toggle("wb-bare", on);
    this.closeMenus();
  }

  // ---------------------------------------------------------------- building

  private button(icon: string, label: string, run: () => void, cls = "wb-tool") {
    const b = node("button", cls);
    b.type = "button";
    b.title = label;
    b.setAttribute("aria-label", label);
    b.append(svgIcon(icon));
    b.addEventListener("click", () => {
      run();
      // The keys belong to the board again.
      if (!b.matches(":focus-visible")) b.blur();
    });
    return b;
  }

  private buildTools() {
    const { e } = this;
    const { t } = e;
    const strip = node("div", "wb-strip");
    this.tools.setAttribute("role", "toolbar");
    this.tools.setAttribute("aria-label", t("tools"));
    for (const [tool, k] of TOOLS) {
      const label = `${t(`tool.${tool}`)} ${key(k)}`;
      if (tool === "shape") {
        this.shapeBtn = this.button(shapeIcon(e.shape), label, () => {
          const again = e.tool === "shape";
          e.use("shape");
          this.openShapes(again ? this.shapes.hidden : true);
        });
        this.shapeBtn.classList.add("wb-has-more");
        this.shapeBtn.setAttribute("aria-haspopup", "menu");
        this.marks.push({ el: this.shapeBtn, on: () => e.tool === "shape" });
        strip.append(this.shapeBtn);
        continue;
      }
      const b = this.button(ICONS[tool as keyof typeof ICONS], label, () => (tool === "image" ? e.choosePictures() : e.use(tool as Tool)));
      if (tool !== "image") this.marks.push({ el: b, on: () => e.tool === tool });
      strip.append(b);
    }
    const lock = this.button(ICONS.lock, `${t("keep")} Q`, () => e.toggleKeep());
    this.marks.push({ el: lock, on: () => e.keep });
    strip.append(node("span", "wb-sep"), lock);
    this.tools.append(strip);
    this.shapes.setAttribute("role", "menu");
    for (const s of SHAPES) {
      const b = this.button(shapeIcon(s), t(`shape.${s}`), () => {
        this.shapes.hidden = true;
        e.use("shape", s);
      });
      this.marks.push({ el: b, on: () => e.shape === s });
      this.shapes.append(b);
    }
  }

  private openShapes(open: boolean) {
    this.shapes.hidden = !open;
    if (!open) return;
    const host = this.e.board.pz.el.getBoundingClientRect();
    const r = this.shapeBtn.getBoundingClientRect();
    const w = this.shapes.offsetWidth;
    this.shapes.style.left = `${Math.max(8, Math.min(host.width - w - 8, r.left - host.left + r.width / 2 - w / 2))}px`;
    this.shapes.style.bottom = `${host.bottom - this.tools.getBoundingClientRect().top + 6}px`;
  }

  private buildLook() {
    const { e } = this;
    const { t } = e;
    const row = (label: string, cls: string, kids: HTMLElement[]) => {
      const r = node("div", `wb-look-row ${cls}`);
      r.setAttribute("role", "group");
      r.setAttribute("aria-label", label);
      r.append(...kids);
      return r;
    };
    const inks = INKS.map((c) => {
      const b = this.button("", t(`ink.${c}`), () => e.setStyle({ color: c }), "wb-ink");
      b.replaceChildren();
      b.style.setProperty("--c", `var(--wb-i-${c})`);
      this.marks.push({ el: b, on: () => e.shownStyle().color === c });
      return b;
    });
    const fills = FILLS.map((f) => {
      const b = this.button(FILL_ICON[f], t(`fill.${f}`), () => e.setStyle({ fill: f }));
      this.marks.push({ el: b, on: () => e.shownStyle().fill === f });
      return b;
    });
    const dashes = DASHES.map((d) => {
      const b = this.button(DASH_ICON[d], t(`dash.${d}`), () => e.setStyle({ dash: d }));
      this.marks.push({ el: b, on: () => e.shownStyle().dash === d });
      return b;
    });
    const sizes = SIZES.map((s) => {
      const b = this.button("", t(`size.${s}`), () => e.setStyle({ size: s }), "wb-tool wb-size");
      b.replaceChildren(s.toUpperCase());
      this.marks.push({ el: b, on: () => e.shownStyle().size === s });
      return b;
    });
    const opacity = OPACITY.map((o) => {
      const b = this.button("", `${t("opacity")} ${o}%`, () => e.setStyle({ opacity: o }), "wb-tool wb-opacity");
      const dot = node("i", "wb-dot");
      dot.style.opacity = String(o / 100);
      b.replaceChildren(dot);
      this.marks.push({ el: b, on: () => e.shownStyle().opacity === o });
      return b;
    });
    const more = this.button(ICONS.more, t("more"), () => {
      const host = this.e.board.pz.el.getBoundingClientRect();
      const r = more.getBoundingClientRect();
      this.menu(r.left - host.left, r.bottom - host.top + 6);
    });
    more.classList.add("wb-more");
    this.look.append(
      row(t("colour"), "wb-inks", inks), row(t("fill"), "", fills), row(t("line"), "", dashes), row(t("size"), "", sizes), row(t("opacity"), "", opacity),
      row(t("more"), "wb-only-sel", [more]));
  }

  // ---------------------------------------------------------------- showing the state

  paint() {
    const { e } = this;
    for (const m of this.marks) m.el.setAttribute("aria-pressed", String(m.on()));
    this.undo.disabled = !e.canUndo;
    this.redo.disabled = !e.canRedo;
    if (document.activeElement !== this.name) this.name.value = e.title;
    this.name.title = e.title;
    this.shapeBtn.replaceChildren(svgIcon(shapeIcon(e.shape)));
    const draws = !["select", "hand", "eraser", "laser", "frame"].includes(e.tool);
    this.look.hidden = !this.lookOpen || !(draws || e.sel.size);
    this.look.classList.toggle("wb-picked", e.sel.size > 0);
  }

  state(s: SaveState) {
    this.saved.textContent = this.e.t(`save.${s}`);
    this.saved.className = `wb-saved ${s}`;
    this.clash.hidden = s !== "conflict";
  }

  // ---------------------------------------------------------------- the menu

  menu(x: number, y: number) {
    const { e } = this;
    const { t } = e;
    const picked = e.items.filter((p) => e.sel.has(p.id));
    const n = picked.length;
    const locked = picked.some((p) => p.locked);
    const list: Entry[] = !n
      ? [["paste", "⌘V"], ["all", "⌘A"], "-", ["undo", "⌘Z"], ["redo", "⇧⌘Z"]]
      : locked
        ? [["copy", "⌘C"], ["lock", "⇧L"]]
        : [
            ["cut", "⌘X"], ["copy", "⌘C"], ["paste", "⌘V"], ["duplicate", "⌘D"], "-",
            ...(n === 1 && picked[0]!.type === "image" ? ([["crop", "↵"], "-"] as Entry[]) : []),
            ["front", "]"], ["forward", "⌥]"], ["backward", "⌥["], ["back", "["], "-",
            ...(n > 1 ? ([["group", "⌘G"]] as Entry[]) : []), ...(picked.some((p) => p.group) ? ([["ungroup", "⇧⌘G"]] as Entry[]) : []),
            ["lock", "⇧L"], ["flipX", "⇧H"], ["flipY", "⇧V"], "-",
            ...(n > 1 ? ([["left", "⌥A"], ["center", "⌥H"], ["right", "⌥D"], ["top", "⌥W"], ["middle", "⌥V"], ["bottom", "⌥S"], ...(n > 2 ? ([["spreadX", "⌥⇧H"], ["spreadY", "⌥⇧V"]] as Entry[]) : []), "-"] as Entry[]) : []),
            ["delete", "⌫"],
          ];
    this.pop.replaceChildren(...list.map((it) => {
      if (it === "-") return node("hr", "wb-rule");
      const [a, k] = it;
      const b = node("button", "pz-menu-item");
      b.type = "button";
      b.setAttribute("role", "menuitem");
      b.disabled = (a === "paste" && !e.canPaste) || (a === "undo" && !e.canUndo) || (a === "redo" && !e.canRedo);
      b.append(node("span", "", t(a === "lock" && locked ? "act.unlock" : `act.${a}`)), node("kbd", "", key(k)));
      b.addEventListener("click", () => {
        this.closeMenus();
        e.act(a);
      });
      return b;
    }));
    this.pop.hidden = false;
    this.pop.scrollTop = 0;
    const host = this.e.board.pz.size;
    this.pop.style.left = `${Math.max(8, Math.min(x, host.w - this.pop.offsetWidth - 8))}px`;
    this.pop.style.top = `${Math.max(8, Math.min(y, host.h - this.pop.offsetHeight - 8))}px`;
  }

  closeMenus() {
    this.pop.hidden = this.shapes.hidden = true;
  }

  private onDocDown = (ev: PointerEvent) => {
    const t = ev.target as Element;
    if (!t.closest?.(".wb-context, .wb-shapes") && !this.shapeBtn.contains(t)) this.closeMenus();
  };

  // ---------------------------------------------------------------- the map

  /** The board or the view moved. */
  moved() {
    if (this.map.hidden || this.mapDue) return;
    this.mapDue = requestAnimationFrame(() => {
      this.mapDue = 0;
      this.drawMap();
    });
  }

  private scale() {
    const { board } = this.e;
    const v = board.view;
    const { w, h } = board.pz.size;
    const seen = { x: -v.x / v.z, y: -v.y / v.z, w: w / v.z, h: h / v.z };
    const b = boundsOf(board.items) ?? seen;
    const x = Math.min(b.x, seen.x);
    const y = Math.min(b.y, seen.y);
    const all = { x, y, w: Math.max(b.x + b.w, seen.x + seen.w) - x, h: Math.max(b.y + b.h, seen.y + seen.h) - y };
    const k = Math.min((MAP.w - 12) / all.w, (MAP.h - 12) / all.h);
    return { k, ox: (MAP.w - all.w * k) / 2 - all.x * k, oy: (MAP.h - all.h * k) / 2 - all.y * k, seen };
  }

  private drawMap() {
    const g = this.map.getContext("2d")!;
    const css = getComputedStyle(this.map);
    const { k, ox, oy, seen } = this.scale();
    g.setTransform(2, 0, 0, 2, 0, 0);
    g.clearRect(0, 0, MAP.w, MAP.h);
    g.fillStyle = css.color;
    for (const p of this.e.board.items) {
      if (p.type === "connector") continue;
      g.globalAlpha = p.type === "frame" ? 0.12 : 0.4;
      g.fillRect(ox + p.x * k, oy + p.y * k, Math.max(1, p.w * k), Math.max(1, p.h * k));
    }
    g.globalAlpha = 1;
    g.strokeStyle = css.getPropertyValue("--sv-accent").trim() || "#7c5cff";
    g.lineWidth = 1.5;
    g.strokeRect(ox + seen.x * k, oy + seen.y * k, seen.w * k, seen.h * k);
  }

  private mapTo(ev: PointerEvent) {
    const r = this.map.getBoundingClientRect();
    const { k, ox, oy } = this.scale();
    const [x, y] = [(ev.clientX - r.left - ox) / k, (ev.clientY - r.top - oy) / k];
    const { pz } = this.e.board;
    const v = pz.view;
    pz.set({ z: v.z, x: pz.size.w / 2 - x * v.z, y: pz.size.h / 2 - y * v.z });
  }
}

function localGet(k: string): string | null {
  try { return localStorage.getItem(k); } catch { return null; }
}
function localSet(k: string, v: string | null) {
  try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode: lasts this visit */ }
}
