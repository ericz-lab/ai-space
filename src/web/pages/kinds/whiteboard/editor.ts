/**
 * Editing a whiteboard by hand: tools, selection, words, undo, the clipboard and saving. What an
 * edit does to the board is src/space/pages/kinds/whiteboard/edit.ts; here is what the pointer and
 * the keys mean. The board always shows `items`, or while a drag goes on a preview made from them;
 * only its end is an edit. Tool bar, style panel and menus: chrome.ts. Saving: saver.ts.
 */
import { decode, object, record, string } from "../../../../space/decode.ts";
import {
  align, byId, connect, copies, crossed, distribute, type Edge, flip, fromPlaced, group, inBox, itemAt, type Items, LINES, lock, move, order,
  remove, resize, reroute, rotate, setText, settle, type Snap, snap, strokeBox, style, styled, type Style, styleOf, thin, tidy, toBoard, touched, unturned, withGroups, withHeld,
} from "../../../../space/pages/kinds/whiteboard/edit.ts";
import { parseBoard, type ShapeKind } from "../../../../space/pages/kinds/whiteboard/format.ts";
import { type Box, boundsOf, LINE, NOTE, type PConnector, type PImage, type PItem, place, type Placed, type Pt, rewrap } from "../../../../space/pages/kinds/whiteboard/layout.ts";
import { turn } from "../../../../space/pages/kinds/whiteboard/outline.ts";
import { imeKey } from "../../../ime-keys.ts";
import { pressesControl } from "../../shared/keys.ts";
import { type Grab, node } from "../../shared/panzoom.ts";
import type { MountContext } from "../types.ts";
import type { Whiteboard } from "./board.ts";
import { Chrome } from "./chrome.ts";
import { type SaveResult, type SaveState, Saver } from "./saver.ts";

export type Tool = "select" | "hand" | "pen" | "highlight" | "eraser" | "arrow" | "line" | "shape" | "text" | "note" | "frame" | "laser";
export type Action =
  | "cut" | "copy" | "paste" | "duplicate" | "delete" | "all" | "group" | "ungroup" | "lock" | "front" | "back" | "forward" | "backward"
  | "flipX" | "flipY" | "left" | "center" | "right" | "top" | "middle" | "bottom" | "spreadX" | "spreadY" | "undo" | "redo" | "crop";
/** The data an edited board comes with: the page's view, and the board.json it was made from. */
export type EditDoc = Placed & { rev: string };

const CLIP = "application/x-space-board";
/** `board`: the copied items as a board.json; `files`: where its pictures are. */
type Clip = { board: string; files: Record<string, string> };
/** What was copied last, for the menu's Paste (the browser hands the clipboard only to the keys). */
let clip: Clip | null = null;

const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
type Handle = (typeof HANDLES)[number];
const typing = (t: EventTarget | null) => !!(t as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable]");
const newId = () => `i${Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => (b % 36).toString(36)).join("")}${(Date.now() % 1679616).toString(36)}`;
const NONE: ReadonlySet<string> = new Set();
const FULL: [number, number, number, number] = [0, 0, 1, 1];

type State = { items: Items; title: string };

export class Editor {
  items: Items;
  title: string;
  sel: ReadonlySet<string> = NONE;
  tool: Tool;
  shape: ShapeKind = "rounded";
  /** Keep the tool after drawing with it. */
  keep = false;
  style: Style = { color: "ink", fill: "none", dash: "solid", size: "m", opacity: 100 };
  readonly saver: Saver;
  private undos: State[] = [];
  private redos: State[] = [];
  private commenting = false;
  private space = false;
  private dragging = false;
  private pictures = new Map<string, { blob: Blob; url: string; sent: boolean }>();
  private writing: { id: string; before: Items; ta: HTMLTextAreaElement; place(): void } | null = null;
  private cropping: string | null = null;
  private over = node("div", "wb-over");
  private boxEl = node("div", "wb-box");
  private brush = node("div", "wb-brush");
  private guides = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  private ghost = node("img", "wb-ghost");
  private chrome: Chrome;
  private at: Pt | null = null;

  constructor(readonly board: Whiteboard, readonly ctx: MountContext, doc: EditDoc) {
    this.items = fromPlaced(doc);
    this.title = doc.title;
    // A laid-out board an agent made is first looked at; one placed by hand is worked on.
    this.tool = doc.canvas && !matchMedia("(pointer: coarse)").matches ? "select" : "hand";
    this.saver = new Saver({ rev: doc.rev, send: (base, apart) => this.send(base, apart), onState: (s) => this.onState(s) });
    const el = board.pz.el;
    this.guides.setAttribute("class", "wb-guides");
    this.boxEl.hidden = this.brush.hidden = this.ghost.hidden = true;
    for (const h of [...HANDLES, "rotate", "from", "to"]) {
      const d = node("i", `wb-h wb-h-${h}`);
      d.dataset.h = h;
      this.boxEl.append(d);
    }
    this.over.append(this.ghost, this.guides, this.brush, this.boxEl);
    el.append(this.over);
    this.chrome = new Chrome(this);
    el.addEventListener("dblclick", this.onDouble);
    el.addEventListener("contextmenu", this.onMenu);
    el.addEventListener("pointermove", this.onMove);
    el.addEventListener("dragover", this.onDragOver);
    el.addEventListener("drop", this.onDrop);
    window.addEventListener("keydown", this.onKey);
    window.addEventListener("keyup", this.onKeyUp);
    document.addEventListener("copy", this.onCopy);
    document.addEventListener("cut", this.onCopy);
    document.addEventListener("paste", this.onPaste);
    document.addEventListener("visibilitychange", this.onHide);
    window.addEventListener("beforeunload", this.onLeave);
    this.show();
    this.restyle();
  }

  destroy() {
    this.finish();
    this.saver.stop();
    window.removeEventListener("keydown", this.onKey);
    window.removeEventListener("keyup", this.onKeyUp);
    document.removeEventListener("copy", this.onCopy);
    document.removeEventListener("cut", this.onCopy);
    document.removeEventListener("paste", this.onPaste);
    document.removeEventListener("visibilitychange", this.onHide);
    window.removeEventListener("beforeunload", this.onLeave);
    this.chrome.destroy();
    // The pictures' blob URLs stay: what was copied here may still be pasted on another board.
  }

  t = (key: string, vars?: Record<string, string | number>) => this.ctx.t(`whiteboard.${key}`, vars);

  // ---------------------------------------------------------------- the board, and what was before

  private show(items: Items = this.items) {
    this.board.show(items, this.title);
    this.overlay();
  }

  private restyle() {
    this.board.pz.el.dataset.tool = this.space ? "hand" : this.tool;
    this.chrome.paint();
  }

  /** The board changed: `before` is what undo goes back to. */
  private commit(next: Items, sel: ReadonlySet<string> = this.sel, before: Items = this.items) {
    if (next !== before) {
      this.undos.push({ items: before, title: this.title });
      if (this.undos.length > 300) this.undos.shift();
      this.redos = [];
      this.items = next;
      this.saver.touch();
    }
    this.pick(sel);
  }

  pick(sel: ReadonlySet<string>) {
    const here = byId(this.items);
    this.sel = new Set([...sel].filter((id) => here.has(id)));
    this.show();
    this.restyle();
  }

  private step(from: State[], to: State[]) {
    this.finish();
    const s = from.pop();
    if (!s) return;
    to.push({ items: this.items, title: this.title });
    this.items = s.items;
    this.title = s.title;
    this.saver.touch();
    this.pick(this.sel);
  }

  get canUndo() {
    return this.undos.length > 0;
  }

  get canRedo() {
    return this.redos.length > 0;
  }

  rename(title: string) {
    title = title.replace(/\s+/g, " ").trim().slice(0, 200);
    if (title === this.title) return;
    this.undos.push({ items: this.items, title: this.title });
    this.redos = [];
    this.title = title;
    this.saver.touch();
    this.show();
    this.restyle();
  }

  // ---------------------------------------------------------------- saving

  private async send(base: string, apart: boolean): Promise<SaveResult> {
    const files = [{ path: "board.json", body: new Blob([`${JSON.stringify(toBoard(this.title, this.items), null, 1)}\n`], { type: "application/json" }) }];
    const going = [...this.pictures].filter(([, p]) => !p.sent);
    for (const [path, p] of going) files.push({ path, body: p.blob });
    const r = await this.ctx.edit!.save({ base, apart, files });
    if (r !== "conflict") for (const [, p] of going) p.sent = true;
    return r;
  }

  private onState(s: SaveState) {
    this.chrome.state(s);
  }

  /** Everything is on the page, or could not be put there. */
  async settle(): Promise<void> {
    this.finish();
    await this.saver.flush();
    if (this.saver.dirty) this.ctx.onError(this.t("notSaved"));
  }

  /** The page was written: by this editor (nothing to do), or elsewhere: shown, or asked about when there are changes here. */
  async refresh(at: string): Promise<"own" | "shown" | "kept" | "remount"> {
    if (this.saver.state === "saving") await this.saver.flush();
    if (at <= this.saver.at) return "own";
    const next = (await this.ctx.edit!.read()) as EditDoc | null;
    if (!next) return "remount";
    if (next.rev === this.saver.rev) return "own";
    if (this.saver.dirty || this.writing || this.dragging) {
      this.saver.conflict();
      return "kept";
    }
    const shown = (await this.ctx.edit!.read(true)) as EditDoc | null;
    if (!shown) return "remount";
    this.load(shown);
    return "shown";
  }

  private load(doc: EditDoc) {
    this.undos = [];
    this.redos = [];
    this.items = fromPlaced(doc);
    this.title = doc.title;
    this.saver.reset(doc.rev);
    this.pick(this.sel);
  }

  /** The answer to a page that changed on both sides. */
  async resolve(mine: boolean) {
    this.finish();
    try {
      const doc = (await this.ctx.edit!.read(!mine)) as EditDoc | null;
      if (!doc) return;
      if (mine) return await this.saver.keep(doc.rev);
      const was: State = { items: this.items, title: this.title };
      this.load(doc);
      // Undo still has the board that was given up.
      this.undos = [was];
      this.restyle();
    } catch {
      this.ctx.onError(this.t("notSaved"));
    }
  }

  json(): string {
    return `${JSON.stringify(toBoard(this.title, this.items), null, 2)}\n`;
  }

  src(file: string): string {
    return this.pictures.get(file)?.url ?? this.ctx.previewUrl(file);
  }

  // ---------------------------------------------------------------- over the board: selection, brush, guides

  set comments(on: boolean) {
    this.finish();
    this.commenting = on;
    if (on) this.pick(NONE);
    this.chrome.hide(on);
  }

  /** The box the handles are on: one item's own (turned with it), or the one around them all. */
  private frame(items: Items = this.board.items): { box: Box; deg: number; one: PItem | null } | null {
    const list = items.filter((p) => this.sel.has(p.id));
    if (!list.length) return null;
    if (list.length === 1) return { box: list[0]!, deg: list[0]!.rotation ?? 0, one: list[0]! };
    return { box: boundsOf(list)!, deg: 0, one: null };
  }

  overlay() {
    this.writing?.place();
    const f = this.commenting || this.writing ? null : this.frame();
    this.boxEl.hidden = !f;
    this.chrome?.moved();
    this.ghost.hidden = !this.cropping;
    if (!f) return;
    const { box, deg, one } = f;
    const p = this.board.toScreen(box.x, box.y);
    const line = one && (one.type === "connector" || (one.type === "stroke" && one.straight && one.points.length === 2)) ? one : null;
    this.boxEl.className = `wb-box${line ? " line" : ""}${one?.locked ? " locked" : ""}${one?.type === "frame" ? " flat" : ""}${this.cropping ? " crop" : ""}${box.w * p.z < 28 || box.h * p.z < 28 ? " small" : ""}`;
    this.boxEl.style.cssText = `left:${p.x}px;top:${p.y}px;width:${box.w * p.z}px;height:${box.h * p.z}px${deg ? `;transform:rotate(${deg}deg)` : ""}`;
    if (line) {
      for (const [h, q] of [["from", line.points[0]!], ["to", line.points[line.points.length - 1]!]] as const) {
        const d = this.boxEl.querySelector<HTMLElement>(`.wb-h-${h}`)!;
        d.style.left = `${(q[0] - box.x) * p.z}px`;
        d.style.top = `${(q[1] - box.y) * p.z}px`;
      }
    }
    if (this.cropping && one?.type === "image") {
      const w = whole(one);
      const q = this.board.toScreen(w.x, w.y);
      this.ghost.style.cssText = `left:${q.x}px;top:${q.y}px;width:${w.w * q.z}px;height:${w.h * q.z}px;transform-origin:${(box.x + box.w / 2 - w.x) * q.z}px ${(box.y + box.h / 2 - w.y) * q.z}px;transform:rotate(${deg}deg)`;
    }
  }

  private draw(lines: [Pt, Pt][], ring: PItem | null = null) {
    const at = (q: Pt) => this.board.toScreen(q[0], q[1]);
    let s = lines.map(([a, b]) => {
      const [p, q] = [at(a), at(b)];
      return `<path d="M${p.x} ${p.y}L${q.x} ${q.y}" class="wb-guide"/>`;
    }).join("");
    if (ring) {
      const p = at([ring.x, ring.y]);
      s += `<rect x="${p.x - 3}" y="${p.y - 3}" width="${ring.w * p.z + 6}" height="${ring.h * p.z + 6}" rx="6" class="wb-ring"${ring.rotation ? ` transform="rotate(${ring.rotation} ${p.x + (ring.w * p.z) / 2} ${p.y + (ring.h * p.z) / 2})"` : ""}/>`;
    }
    this.guides.innerHTML = s;
  }

  // ---------------------------------------------------------------- the pointer

  private get z() {
    return this.board.view.z;
  }

  /** Picked and not locked. */
  private free(): Set<string> {
    return new Set(this.items.filter((p) => this.sel.has(p.id) && !p.locked).map((p) => p.id));
  }

  grab = (target: Element, at: { x: number; y: number }, e: PointerEvent): Grab | null => {
    this.chrome.closeMenus();
    if (this.commenting) return null;
    this.endWriting();
    if (e.pointerType === "mouse" && e.button !== 0) return null;
    // Ctrl + click is the Mac's right click.
    if (e.ctrlKey && navigator.platform.startsWith("Mac")) return { move() {}, end() {} };
    const p: Pt = [at.x, at.y];
    this.at = p;
    const h = target.closest<HTMLElement>("[data-h]")?.dataset.h;
    if (this.space) return null;
    if (h) return this.track(h === "rotate" ? this.turning(p) : h === "from" || h === "to" ? this.ending(h) : this.cropping ? this.trimming(h as Handle, p) : this.sizing(h as Handle, p));
    if (this.cropping) this.endCrop();
    switch (this.tool) {
      case "hand": return null;
      case "select": return this.track(this.selecting(p, e));
      case "pen": case "highlight": return this.track(this.inking(p));
      case "eraser": return this.track(this.erasing(p));
      case "laser": return this.pointing(p);
      case "arrow": case "line": return this.track(this.lining(p));
      case "text": return { move() {}, end: (_, off) => { if (!off) this.write(null, p); } };
      case "note": return { move() {}, end: (_, off) => { if (!off) this.add(this.make({ type: "note", text: "", lines: [], color: "yellow", px: 22, center: true, x: p[0] - 100, y: p[1] - 100, w: 200, h: 200 }), true); } };
      default: return this.track(this.boxing(p));
    }
  };

  private track(g: Grab): Grab {
    return {
      move: (at, e) => {
        this.dragging = true;
        g.move(at, e);
      },
      end: (at, off) => {
        this.dragging = false;
        this.guides.innerHTML = "";
        this.brush.hidden = true;
        g.end(at, off);
        if (off) this.show();
      },
    };
  }

  /** A press that did not move, with the hand: pick what is there (the board pans on a drag). */
  tap(at: { x: number; y: number }) {
    if (this.space) return;
    const hit = itemAt(this.items, [at.x, at.y], 6 / this.z);
    this.pick(hit ? withGroups(this.items, [hit.id]) : NONE);
  }

  private far(a: Pt, b: { x: number; y: number }) {
    return Math.hypot(b.x - a[0], b.y - a[1]) * this.z >= 4;
  }

  private selecting(p: Pt, e: PointerEvent): Grab {
    const hit = itemAt(this.items, p, 6 / this.z);
    const was = this.sel;
    if (!hit) return this.brushing(p, e.shiftKey ? was : NONE);
    const unit = withGroups(this.items, [hit.id]);
    // What a picked frame holds moves with it.
    const had = withHeld(this.items, was).has(hit.id);
    if (!had) this.pick(e.shiftKey ? new Set([...was, ...unit]) : unit);
    let base = this.items;
    let ids = this.free();
    let moved = false;
    let out = base;
    let others: Box[] = [];
    let box: Box | null = null;
    return {
      move: (at, ev) => {
        if (!moved) {
          if (!this.far(p, at)) return;
          moved = true;
          if (ev.altKey) {
            // Pull a copy off, leaving the original.
            const made = copies(base.filter((q) => withHeld(base, ids).has(q.id)), 0, 0, newId);
            base = tidy([...base, ...made]);
            ids = new Set(made.map((q) => q.id));
            this.sel = ids;
          }
          const all = withHeld(base, ids);
          box = boundsOf(base.filter((q) => ids.has(q.id)));
          const { w, h } = this.board.pz.size;
          const v = this.board.view;
          const seen = { x: -v.x / v.z, y: -v.y / v.z, w: w / v.z, h: h / v.z };
          others = base.filter((q) => !all.has(q.id) && q.type !== "connector" && q.type !== "stroke").map((q) => boundsOf([q])!).filter((b) => b.x < seen.x + seen.w && b.x + b.w > seen.x && b.y < seen.y + seen.h && b.y + b.h > seen.y);
        }
        let [dx, dy] = [at.x - p[0], at.y - p[1]];
        if (ev.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
        let s: Snap = { dx: 0, dy: 0, lines: [] };
        if (box && !ev.metaKey && !ev.ctrlKey) s = snap({ ...box, x: box.x + dx, y: box.y + dy }, others, 6 / this.z);
        if (ev.shiftKey) s = dx ? { ...s, dy: 0 } : { ...s, dx: 0 };
        out = move(base, ids, Math.round(dx + s.dx), Math.round(dy + s.dy));
        this.show(out);
        this.draw(s.lines);
      },
      end: (_, off) => {
        if (off) return this.pick(was);
        if (moved) return this.commit(settle(out, ids), ids);
        if (!had) return;
        if (e.shiftKey) this.pick(new Set([...was].filter((id) => !unit.has(id))));
        else if (was.size > unit.size || !was.has(hit.id)) this.pick(unit);
      },
    };
  }

  private brushing(p: Pt, add: ReadonlySet<string>): Grab {
    let moved = false;
    return {
      move: (at) => {
        if (!moved && !this.far(p, at)) return;
        moved = true;
        const box = { x: Math.min(p[0], at.x), y: Math.min(p[1], at.y), w: Math.abs(at.x - p[0]), h: Math.abs(at.y - p[1]) };
        const q = this.board.toScreen(box.x, box.y);
        this.brush.style.cssText = `left:${q.x}px;top:${q.y}px;width:${box.w * q.z}px;height:${box.h * q.z}px`;
        this.brush.hidden = false;
        this.sel = withGroups(this.items, [...add, ...touched(this.items, box)]);
        this.overlay();
      },
      end: (_, off) => this.pick(moved && !off ? this.sel : add),
    };
  }

  private sizing(h: Handle, p: Pt): Grab {
    const f = this.frame(this.items);
    const ids = this.free();
    if (!f || !ids.size) return { move() {}, end() {} };
    const { box, deg, one } = f;
    const c: Pt = [box.x + box.w / 2, box.y + box.h / 2];
    const start = turn(p, c, -deg);
    let out = this.items;
    return {
      move: (at, e) => {
        const q = turn([at.x, at.y], c, -deg);
        let [dx, dy] = [q[0] - start[0], q[1] - start[1]];
        const [e1, w1, s1, n1] = [h.includes("e"), h.includes("w"), h.includes("s"), h.includes("n")];
        if (e.altKey) [dx, dy] = [dx * 2, dy * 2];
        let w = Math.max(8, box.w + (e1 ? dx : w1 ? -dx : 0));
        let k = Math.max(8, box.h + (s1 ? dy : n1 ? -dy : 0));
        const corner = h.length === 2;
        // Pictures and words keep their proportions at a corner; anything else with shift.
        if (corner && (e.shiftKey || one?.type === "image" || one?.type === "text")) {
          const r = Math.max(w / box.w, k / box.h);
          [w, k] = [box.w * r, box.h * r];
        }
        const to = { x: e.altKey ? c[0] - w / 2 : w1 ? box.x + box.w - w : box.x, y: e.altKey ? c[1] - k / 2 : n1 ? box.y + box.h - k : box.y, w, h: k };
        out = resize(this.items, ids, box, to, corner || h === "n" || h === "s");
        if (deg) {
          const [ax, ay] = unturned(box, to, deg);
          out = move(out, ids, ax, ay);
        }
        this.show(out);
      },
      end: (_, off) => { if (!off) this.commit(out); },
    };
  }

  private turning(p: Pt): Grab {
    const f = this.frame(this.items);
    if (!f) return { move() {}, end() {} };
    const b = f.box;
    const c: Pt = [b.x + b.w / 2, b.y + b.h / 2];
    const ids = withHeld(this.items, this.free());
    const a0 = Math.atan2(p[1] - c[1], p[0] - c[0]);
    let out = this.items;
    return {
      move: (at, e) => {
        let d = ((Math.atan2(at.y - c[1], at.x - c[0]) - a0) * 180) / Math.PI;
        const total = f.deg + d;
        // Every 15° with shift; upright is easy to find again without it.
        if (e.shiftKey) d = Math.round(total / 15) * 15 - f.deg;
        else if (f.one && Math.abs(total - Math.round(total / 90) * 90) < 2) d = Math.round(total / 90) * 90 - f.deg;
        out = rotate(this.items, ids, c, Math.round(d * 10) / 10);
        this.show(out);
      },
      end: (_, off) => { if (!off) this.commit(out); },
    };
  }

  /** The item an arrow's end takes hold of. */
  private holds(p: Pt, not: string | null): PItem | null {
    return itemAt(this.items, p, 4 / this.z, (it) => it.type === "connector" || it.type === "stroke" || it.id === not);
  }

  private ending(which: "from" | "to"): Grab {
    const it = this.items.find((q) => this.sel.has(q.id));
    let out = this.items;
    if (!it || it.locked || (it.type !== "connector" && it.type !== "stroke")) return { move() {}, end() {} };
    return {
      move: (at, e) => {
        let p: Pt = [at.x, at.y];
        const first = it.points[0]!;
        const last = it.points[it.points.length - 1]!;
        if (e.shiftKey) p = steady(which === "from" ? last : first, p);
        let next: PItem;
        let hold: PItem | null = null;
        if (it.type === "stroke") {
          const points: Pt[] = which === "from" ? [p, last] : [first, p];
          next = { ...it, points, ...strokeBox(points, it.width) };
        } else {
          hold = e.metaKey || e.ctrlKey ? null : this.holds(p, which === "from" ? it.to : it.from);
          const all = byId(this.items);
          next = which === "from" ? connect(it, hold?.id ?? null, p, it.to, last, all) : connect(it, it.from, first, hold?.id ?? null, p, all);
        }
        out = this.items.map((q) => (q === it ? next : q));
        this.show(out);
        this.draw([], hold);
      },
      end: (_, off) => { if (!off) this.commit(out); },
    };
  }

  // ---------------------------------------------------------------- drawing new things

  /** An item with the current style, new. */
  private make(p: { type: PItem["type"] } & Record<string, unknown>): PItem {
    return { id: newId(), ...p } as unknown as PItem;
  }

  private add(it: PItem, write = false) {
    const before = this.items;
    const next = settle([...this.items, it], new Set([it.id]));
    if (!this.keep) this.tool = "select";
    if (write) {
      this.items = next;
      this.sel = new Set([it.id]);
      this.write(it.id, null, before);
    } else this.commit(next, new Set([it.id]));
  }

  private inking(p: Pt): Grab {
    const points: Pt[] = [p];
    const mark = this.tool === "highlight";
    const base = styled(this.make({ type: "stroke", points, color: this.style.color, width: 4, x: 0, y: 0, w: 1, h: 1, ...(mark ? { highlight: true } : {}) }), { ...this.style, ...(mark && this.style.color === "ink" ? { color: "yellow" } : {}) });
    const show = (pts: Pt[]) => {
      const line = pts.length > 1 ? pts : [pts[0]!, [pts[0]![0] + 0.1, pts[0]![1]] as Pt];
      return { ...base, points: line, ...strokeBox(line, (base as { width: number }).width) } as PItem;
    };
    // A highlighter goes under what is there already, so the words stay clear.
    const put = (it: PItem): Items => (mark ? [it, ...this.items] : [...this.items, it]);
    this.show(put(show(points)));
    return {
      move: (_, e) => {
        const more = e.getCoalescedEvents?.() ?? [];
        for (const ev of more.length ? more : [e]) {
          const q = this.board.pz.pointAt(ev);
          const last = points[points.length - 1]!;
          if (Math.hypot(q.x - last[0], q.y - last[1]) * this.z >= 1.5 && points.length < 20000) points.push([q.x, q.y]);
        }
        this.show(put(show(points)));
      },
      end: (_, off) => {
        if (off) return;
        const it = show(thin(points, 0.5 / this.z));
        this.commit(settle(put(it), new Set([it.id])), NONE);
      },
    };
  }

  private erasing(p: Pt): Grab {
    let last = p;
    const gone = new Set<string>();
    const rub = (to: Pt) => {
      for (const id of crossed(this.items.filter((q) => !gone.has(q.id)), last, to, 5 / this.z)) for (const g of withGroups(this.items, [id])) gone.add(g);
      last = to;
      const all = withHeld(this.items, gone);
      this.show(this.items.map((q) => (all.has(q.id) ? styled(q, { opacity: 25 }) : q)));
    };
    rub(p);
    return {
      move: (at) => rub([at.x, at.y]),
      end: (_, off) => {
        if (!off) this.commit(gone.size ? remove(this.items, gone) : this.items, NONE);
      },
    };
  }

  /** The laser: a trail that fades, on nobody's board. */
  private pointing(p: Pt): Grab {
    const trail: { p: Pt; t: number }[] = [{ p, t: performance.now() }];
    let on = true;
    const tick = () => {
      const now = performance.now();
      while (trail.length && now - trail[0]!.t > 900) trail.shift();
      this.guides.innerHTML = trail.slice(1).map((q, i) => {
        const [a, b] = [this.board.toScreen(...trail[i]!.p), this.board.toScreen(...q.p)];
        const f = 1 - (now - q.t) / 900;
        return `<path d="M${a.x} ${a.y}L${b.x} ${b.y}" class="wb-laser" style="stroke-width:${1 + 5 * f};opacity:${f}"/>`;
      }).join("");
      if (on || trail.length) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return {
      move: (at) => void trail.push({ p: [at.x, at.y], t: performance.now() }),
      end: () => { on = false; },
    };
  }

  private lining(p: Pt): Grab {
    const arrow = this.tool === "arrow";
    const from = arrow ? this.holds(p, null) : null;
    const id = newId();
    let made: PItem | null = null;
    if (from) this.draw([], from);
    return {
      move: (at, e) => {
        if (!made && !this.far(p, at)) return;
        let q: Pt = [at.x, at.y];
        if (e.shiftKey) q = steady(p, q);
        let to: PItem | null = null;
        if (arrow) {
          to = e.metaKey || e.ctrlKey ? null : this.holds(q, from?.id ?? null);
          const c = styled({ id, type: "connector", x: 0, y: 0, w: 1, h: 1, points: [p, q], label: "", labelAt: p, labelLines: [], from: null, to: null, arrow: "end", dashed: false, color: "ink", px: 16, route: "straight" }, this.style);
          made = connect(c as PConnector, from?.id ?? null, p, to?.id ?? null, q, byId(this.items));
        } else {
          const s = styled({ id, type: "stroke", x: 0, y: 0, w: 1, h: 1, points: [p, q], color: "ink", width: LINES.m, straight: true }, this.style) as PItem & { width: number };
          made = { ...s, ...strokeBox([p, q], s.width) } as PItem;
        }
        this.show([...this.items, made]);
        this.draw([], to ?? from);
      },
      end: (_, off) => { if (!off && made) this.add(made); },
    };
  }

  private boxing(p: Pt): Grab {
    const frame = this.tool === "frame";
    const id = newId();
    const make = (b: Box): PItem =>
      frame
        ? { id, type: "frame", title: "", count: 0, heading: "above", clip: true, ...b }
        : styled({ id, type: "shape", shape: this.shape, text: "", lines: [], px: 22, ...b }, this.style);
    let it: PItem | null = null;
    return {
      move: (at, e) => {
        if (!it && !this.far(p, at)) return;
        let [w, h] = [at.x - p[0], at.y - p[1]];
        if (e.shiftKey) {
          const m = Math.max(Math.abs(w), Math.abs(h));
          [w, h] = [Math.sign(w || 1) * m, Math.sign(h || 1) * m];
        }
        it = make({ x: Math.round(Math.min(p[0], p[0] + w)), y: Math.round(Math.min(p[1], p[1] + h)), w: Math.max(4, Math.round(Math.abs(w))), h: Math.max(4, Math.round(Math.abs(h))) });
        this.show(frame ? [it, ...this.items] : [...this.items, it]);
      },
      end: (_, off) => {
        if (off) return;
        const [w, h] = frame ? [640, 400] : ["rect", "rounded", "pill", "rhombus", "rhombus-left"].includes(this.shape) ? [200, 100] : [160, 160];
        const made = it ?? make({ x: Math.round(p[0] - w / 2), y: Math.round(p[1] - h / 2), w, h });
        if (!frame) return this.add(made);
        // A frame takes in what already lies in it.
        const inside = new Set(this.items.filter((q) => !q.frame && inBox([q.x, q.y], made) && inBox([q.x + q.w, q.y + q.h], made)).map((q) => q.id));
        if (!this.keep) this.tool = "select";
        this.commit(settle([made, ...this.items], inside), new Set([id]));
      },
    };
  }

  // ---------------------------------------------------------------- words

  /** Write on an item, or (at a point) on a new text. `before`: what undo goes back to, for an item made just now. */
  write(id: string | null, at: Pt | null = null, before: Items = this.items) {
    this.finish();
    if (id === null) {
      const t = styled({ id: newId(), type: "text", text: "", lines: [""], color: "ink", px: 24, align: "left", bold: false, x: at![0], y: at![1] - 16, w: 10, h: 32 }, this.style);
      this.items = settle([...this.items, t], new Set([t.id]));
      if (!this.keep) this.tool = "select";
      id = t.id;
    }
    const it = this.items.find((p) => p.id === id);
    if (!it || it.locked || it.type === "image" || it.type === "stroke") return;
    this.sel = new Set([id]);
    const ta = node("textarea", `wb-write wb-write-${it.type}`);
    ta.value = wordsIn(it);
    ta.maxLength = it.type === "shape" ? 2000 : it.type === "connector" || it.type === "frame" ? 200 : 4000;
    ta.rows = 1;
    ta.setAttribute("aria-label", this.t("write"));
    const place = () => {
      const now = this.items.find((p) => p.id === id);
      if (!now) return;
      const text = ta.value;
      const z = this.z;
      const px = now.type === "frame" ? (now.heading === "above" ? 16 : 20) : (now as { px: number }).px;
      let box: Box = now;
      let align = "center";
      if (now.type === "text") {
        const wrapped = now.lines.length > now.text.split("\n").length;
        const m = rewrap({ ...now, text }, wrapped);
        box = { x: m.x, y: m.y, w: m.w + (wrapped ? 0 : px), h: m.h };
        align = now.align;
      } else if (now.type === "note") {
        box = { x: now.x + NOTE.pad, y: now.y + NOTE.pad, w: now.w - NOTE.pad * 2, h: now.h - NOTE.pad * 2 };
        if (!now.center) align = "left";
      } else if (now.type === "connector") box = { x: now.labelAt[0] - 110, y: now.labelAt[1] - px, w: 220, h: px * 2 };
      else if (now.type === "frame") {
        box = now.heading === "above" ? { x: now.x, y: now.y - 30, w: Math.max(160, now.w), h: 26 } : { x: now.x + 32, y: now.y + 20, w: now.w - 64, h: 30 };
        align = "left";
      } else box = { x: now.x + 6, y: now.y, w: now.w - 12, h: now.h };
      const p = this.board.toScreen(box.x, box.y);
      const col = now.type === "note" ? "var(--wb-on)" : now.type === "text" || now.type === "connector" ? inkVar(now.color) : now.type === "shape" ? (now.fill === "solid" ? "var(--wb-shape)" : now.fill ? inkVar(now.stroke ?? "ink") : now.color ? "var(--wb-on)" : "var(--wb-i-ink)") : "var(--wb-i-ink)";
      ta.style.cssText = `left:${p.x}px;top:${p.y}px;width:${box.w * z}px;font-size:${px * z}px;line-height:${LINE};text-align:${align};color:${col}${now.type === "text" && now.bold ? ";font-weight:600" : ""}${now.type === "text" && !(now.lines.length > now.text.split("\n").length) ? ";white-space:pre" : ""}`;
      ta.style.height = "0";
      const tall = ta.scrollHeight;
      ta.style.height = `${tall}px`;
      const middle = now.type === "shape" || now.type === "connector" || (now.type === "note" && now.center);
      if (middle) ta.style.top = `${p.y + Math.max(now.type === "connector" ? -1e6 : 0, (box.h * z - tall) / 2)}px`;
      const turned = now.rotation ? this.board.toScreen(now.x + now.w / 2, now.y + now.h / 2) : null;
      if (turned) {
        ta.style.transformOrigin = `${turned.x - p.x}px ${turned.y - Number.parseFloat(ta.style.top)}px`;
        ta.style.transform = `rotate(${now.rotation}deg)`;
      }
    };
    ta.addEventListener("input", place);
    ta.addEventListener("keydown", (e) => {
      e.stopPropagation();
      const line = it.type === "frame" || it.type === "connector";
      if (!imeKey(e) && (e.key === "Escape" || (e.key === "Enter" && (line || e.metaKey || e.ctrlKey)))) {
        e.preventDefault();
        this.finish();
      }
    });
    ta.addEventListener("wheel", (e) => { if (!e.ctrlKey && !e.metaKey) e.stopPropagation(); }, { passive: true });
    ta.addEventListener("blur", () => { if (this.writing?.ta === ta) this.finish(); });
    this.over.append(ta);
    this.writing = { id, before, ta, place };
    // The item's own words step aside while they are being written.
    const blank = this.items.map((p) => (p.id !== id ? p : p.type === "connector" ? { ...p, labelLines: [] } : p.type === "frame" ? { ...p, title: "" } : ({ ...p, lines: [] } as PItem)));
    this.board.show(this.items, this.title, blank);
    this.overlay();
    this.restyle();
    ta.focus();
    ta.select();
  }

  /** Ends writing (kept) and cropping. */
  finish() {
    this.endWriting();
    if (this.cropping) this.endCrop();
  }

  private endWriting() {
    const w = this.writing;
    if (w) {
      this.writing = null;
      const text = w.ta.value.replace(/\s+$/, "");
      w.ta.remove();
      const it = this.items.find((p) => p.id === w.id);
      const was = it ? wordsIn(it) : "";
      if (it?.type === "text" && !text) {
        const fresh = !w.before.some((p) => p.id === w.id);
        const next = remove(this.items, new Set([w.id]));
        // A new text nobody wrote in was never there.
        if (fresh) {
          this.items = w.before;
          this.pick(NONE);
        } else this.commit(next, NONE, w.before);
      } else if (it && (text !== was || this.items !== w.before)) this.commit(text !== was ? setText(this.items, w.id, text) : this.items, this.sel, w.before);
      else this.pick(this.sel);
    }
  }

  private onDouble = (e: MouseEvent) => {
    if (this.commenting || (e.target as Element).closest(".pz-ui, textarea") || (this.tool !== "select" && this.tool !== "hand")) return;
    const q = this.board.pz.pointAt(e);
    const hit = itemAt(this.items, [q.x, q.y], 6 / this.z);
    if (!hit) {
      if (this.tool === "select") this.write(null, [q.x, q.y]);
    } else if (hit.type === "image") this.crop(hit.id);
    else this.write(hit.id);
  };

  // ---------------------------------------------------------------- pictures

  crop(id: string) {
    const it = this.items.find((p) => p.id === id);
    if (it?.type !== "image" || it.locked) return;
    this.cropping = id;
    this.ghost.src = this.src(it.file);
    this.pick(new Set([id]));
  }

  private endCrop() {
    this.cropping = null;
    this.overlay();
  }

  private trimming(h: Handle, p: Pt): Grab {
    const it = this.items.find((q) => q.id === this.cropping) as PImage;
    const full = whole(it);
    const deg = it.rotation ?? 0;
    const c: Pt = [it.x + it.w / 2, it.y + it.h / 2];
    const s = turn(p, c, -deg);
    let out = this.items;
    return {
      move: (at) => {
        const q = turn([at.x, at.y], c, -deg);
        let [l, t, r, b] = [it.x, it.y, it.x + it.w, it.y + it.h];
        if (h.includes("w")) l = Math.max(full.x, Math.min(r - 8, l + q[0] - s[0]));
        if (h.includes("e")) r = Math.min(full.x + full.w, Math.max(l + 8, r + q[0] - s[0]));
        if (h.includes("n")) t = Math.max(full.y, Math.min(b - 8, t + q[1] - s[1]));
        if (h.includes("s")) b = Math.min(full.y + full.h, Math.max(t + 8, b + q[1] - s[1]));
        const f = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 1e4) / 1e4;
        let crop: [number, number, number, number] = [f((l - full.x) / full.w), f((t - full.y) / full.h), f((r - full.x) / full.w), f((b - full.y) / full.h)];
        // Mirrored: its left is the picture's right.
        if (it.flipX) crop = [f(1 - crop[2]), crop[1], f(1 - crop[0]), crop[3]];
        if (it.flipY) crop = [crop[0], f(1 - crop[3]), crop[2], f(1 - crop[1])];
        const to = { x: l, y: t, w: r - l, h: b - t };
        const [ax, ay] = deg ? unturned(it, to, deg) : [0, 0];
        const { crop: _, ...rest } = it;
        const next = { ...rest, ...to, x: to.x + ax, y: to.y + ay, ...(crop.some((v, i) => v !== FULL[i]) ? { crop } : {}) } as PItem;
        out = reroute(this.items.map((o) => (o === it ? next : o)), new Set([it.id]));
        this.show(out);
      },
      end: (_, off) => { if (!off) this.commit(out); },
    };
  }

  /** Puts pictures on the board, at a point or in the middle of the view. */
  async addPictures(files: File[], at: Pt = this.middle()) {
    const made: PItem[] = [];
    let x = at[0];
    const y = at[1];
    for (const f of files) {
      const ext = ({ "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg", "image/avif": "avif" } as Record<string, string>)[f.type];
      if (!ext) continue;
      const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", await f.arrayBuffer()));
      const file = `images/${Array.from(sum.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("")}.${ext}`;
      if (!this.pictures.has(file)) this.pictures.set(file, { blob: f, url: URL.createObjectURL(f), sent: false });
      const { w, h } = await sizeOf(this.src(file));
      const k = Math.min(1, 640 / w, 640 / h);
      made.push({ id: newId(), type: "image", file, alt: f.name.replace(/\.[a-z0-9]+$/i, "").slice(0, 300), x: Math.round(x - (w * k) / 2), y: Math.round(y - (h * k) / 2), w: Math.round(w * k), h: Math.round(h * k) });
      x += w * k + 24;
    }
    if (!made.length) return;
    const ids = new Set(made.map((p) => p.id));
    this.tool = "select";
    this.commit(settle([...this.items, ...made], ids), ids);
  }

  choosePictures() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.multiple = true;
    input.addEventListener("change", () => void this.addPictures([...(input.files ?? [])]));
    input.click();
  }

  private middle(): Pt {
    const { w, h } = this.board.pz.size;
    const v = this.board.view;
    return [(w / 2 - v.x) / v.z, (h / 2 - v.y) / v.z];
  }

  private onDragOver = (e: DragEvent) => {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
  };

  private onDrop = (e: DragEvent) => {
    const files = [...(e.dataTransfer?.files ?? [])];
    if (!files.length || this.commenting) return;
    e.preventDefault();
    const q = this.board.pz.pointAt(e);
    void this.addPictures(files, [q.x, q.y]);
  };

  // ---------------------------------------------------------------- the clipboard

  private get active() {
    return !this.commenting && this.board.pz.el.isConnected && this.board.pz.el.offsetParent !== null && !document.querySelector("dialog[open]");
  }

  private picked(): Clip | null {
    const ids = withHeld(this.items, this.sel);
    // As copies: an arrow to something that is not copied lets go of it.
    const items = copies(this.items.filter((p) => ids.has(p.id)), 0, 0, newId);
    if (!items.length) return null;
    const files = Object.fromEntries(items.flatMap((p) => (p.type === "image" ? [[p.file, new URL(this.pictures.get(p.file)?.sent ? this.ctx.previewUrl(p.file) : this.src(p.file), location.href).href]] : [])));
    return { board: JSON.stringify(toBoard("", items)), files };
  }

  private onCopy = (e: ClipboardEvent) => {
    if (!this.active || typing(e.target) || String(getSelection() ?? "")) return;
    const c = this.picked();
    if (!c || !e.clipboardData) return;
    e.preventDefault();
    clip = c;
    e.clipboardData.setData(CLIP, JSON.stringify(c));
    e.clipboardData.setData("text/plain", this.items.filter((p) => this.sel.has(p.id)).map(wordsIn).filter(Boolean).join("\n"));
    if (e.type === "cut") this.act("delete");
  };

  private onPaste = (e: ClipboardEvent) => {
    if (!this.active || typing(e.target) || !e.clipboardData) return;
    const own = e.clipboardData.getData(CLIP);
    const files = [...e.clipboardData.files];
    const text = e.clipboardData.getData("text/plain");
    e.preventDefault();
    if (own) {
      const c = readClip(own);
      if (c) return void this.paste(c);
    }
    if (files.length) return void this.addPictures(files, this.at ?? this.middle());
    if (text.trim()) {
      const p = this.at ?? this.middle();
      const t = styled({ id: newId(), type: "text", text: text.replace(/\r/g, "").slice(0, 4000), lines: [], color: "ink", px: 24, align: "left", bold: false, x: p[0], y: p[1], w: 10, h: 32 }, this.style) as PItem & { type: "text" };
      const free = rewrap(t, false);
      this.add(free.w > 640 ? rewrap({ ...free, w: 640 }) : free);
    }
  };

  /** Pastes at the pointer when it is over the board, a step aside of the originals otherwise. */
  private async paste(c: Clip) {
    const missing = new Set<string>();
    for (const [file, url] of Object.entries(c.files)) {
      if (this.pictures.has(file) || this.items.some((p) => p.type === "image" && p.file === file)) continue;
      try {
        // Only a picture of this Space's pages: what was copied says where from.
        if (new URL(url).origin !== location.origin && !url.startsWith(`blob:${location.origin}/`)) throw new Error("elsewhere");
        const blob = await (await fetch(url)).blob();
        this.pictures.set(file, { blob, url: URL.createObjectURL(blob), sent: false });
      } catch {
        missing.add(file);
      }
    }
    const items = clipItems(c).filter((p) => p.type !== "image" || !missing.has(p.file));
    const b = boundsOf(items);
    if (!b) return;
    const [dx, dy] = this.at ? [Math.round(this.at[0] - b.x - b.w / 2), Math.round(this.at[1] - b.y - b.h / 2)] : [24, 24];
    const made = copies(items, dx, dy, newId);
    // What held them is not copied with them.
    const ids = new Set(made.map((p) => p.id));
    const top = new Set(made.filter((p) => !p.frame || !ids.has(p.frame)).map((p) => p.id));
    this.commit(settle(tidy([...this.items, ...made]), top), top);
  }

  // ---------------------------------------------------------------- actions and keys

  use(tool: Tool, shape?: ShapeKind) {
    this.finish();
    this.tool = tool;
    if (shape) this.shape = shape;
    if (tool !== "select" && tool !== "hand" && this.sel.size) this.pick(NONE);
    this.restyle();
  }

  setStyle(s: Partial<Style>) {
    this.finish();
    this.style = { ...this.style, ...s };
    const ids = withHeld(this.items, this.free());
    if (ids.size) this.commit(style(this.items, ids, s));
    else this.restyle();
  }

  /** What the style panel shows as chosen: the picked items' style, or the one new things get. */
  shownStyle(): Partial<Style> {
    return this.sel.size ? styleOf(this.items, this.sel) : this.style;
  }

  toggleKeep() {
    this.keep = !this.keep;
    this.restyle();
  }

  act(a: Action) {
    this.finish();
    const ids = this.free();
    const { items } = this;
    switch (a) {
      case "undo": return this.step(this.undos, this.redos);
      case "redo": return this.step(this.redos, this.undos);
      case "all": {
        this.tool = "select";
        return this.pick(new Set(items.filter((p) => !p.locked && !p.frame).map((p) => p.id)));
      }
      case "copy": case "cut": return void document.execCommand(a);
      case "paste": return void (clip && this.paste(clip));
      case "lock": return this.commit(lock(items, this.sel, !items.some((p) => this.sel.has(p.id) && p.locked)));
      case "crop": return void (ids.size === 1 && this.crop([...ids][0]!));
    }
    if (!ids.size) return;
    switch (a) {
      case "delete": return this.commit(remove(items, ids), NONE);
      case "duplicate": {
        const made = copies(items.filter((p) => withHeld(items, ids).has(p.id)), 24, 24, newId);
        const all = new Set(made.map((p) => p.id));
        const top = new Set(made.filter((p) => !p.frame || !all.has(p.frame)).map((p) => p.id));
        return this.commit(settle(tidy([...items, ...made]), top), top);
      }
      case "group": return ids.size > 1 ? this.commit(group(items, ids, `g-${newId()}`)) : undefined;
      case "ungroup": return this.commit(group(items, ids, null));
      case "front": case "back": case "forward": case "backward": return this.commit(order(items, ids, a));
      case "flipX": case "flipY": return this.commit(flip(items, ids, a === "flipX" ? "x" : "y"));
      case "spreadX": case "spreadY": return this.commit(distribute(items, ids, a === "spreadX" ? "x" : "y"));
      default: return this.commit(align(items, ids, a as Edge));
    }
  }

  private onMenu = (e: MouseEvent) => {
    if (this.commenting || (e.target as Element).closest(".pz-ui, textarea")) return;
    e.preventDefault();
    this.finish();
    const q = this.board.pz.pointAt(e);
    this.at = [q.x, q.y];
    // A locked item is picked here only, to unlock it.
    const hit = itemAt(this.items, [q.x, q.y], 6 / this.z, () => false);
    if (!hit) this.pick(NONE);
    else if (!this.sel.has(hit.id)) this.pick(hit.locked ? new Set([hit.id]) : withGroups(this.items, [hit.id]));
    const r = this.board.pz.el.getBoundingClientRect();
    this.chrome.menu(e.clientX - r.left, e.clientY - r.top);
  };

  get canPaste() {
    return !!clip;
  }

  private onMove = (e: PointerEvent) => {
    if (e.pointerType !== "mouse" || (e.target as Element).closest?.(".pz-ui")) return;
    const q = this.board.pz.pointAt(e);
    this.at = [q.x, q.y];
  };

  private onKeyUp = (e: KeyboardEvent) => {
    if (e.key === " " && this.space) {
      this.space = false;
      this.restyle();
    }
  };

  private onKey = (e: KeyboardEvent) => {
    if (!this.active || typing(e.target) || imeKey(e) || pressesControl(e)) return;
    const cmd = e.metaKey || e.ctrlKey;
    const { shiftKey: shift, altKey: alt, code } = e;
    const letter = /^Key([A-Z])$/.exec(code)?.[1] ?? "";
    let run: (() => void) | undefined;
    if (this.dragging && e.key !== "Shift" && e.key !== "Alt") return;
    if (cmd && !alt) {
      run = ({
        Z: () => this.act(shift ? "redo" : "undo"), Y: () => this.act("redo"), D: () => this.act("duplicate"), A: () => this.act("all"),
        G: () => this.act(shift ? "ungroup" : "group"), U: () => this.choosePictures(),
      } as Record<string, () => void>)[letter];
    } else if (alt && !cmd) {
      const a = shift ? ({ H: "spreadX", V: "spreadY" } as Record<string, Action>)[letter] : (({ A: "left", H: "center", D: "right", W: "top", V: "middle", S: "bottom" } as Record<string, Action>)[letter] ?? ({ BracketRight: "forward", BracketLeft: "backward" } as Record<string, Action>)[code]);
      if (a) run = () => this.act(a);
    } else if (!cmd && !alt && shift) {
      run = ({ H: () => this.act("flipX"), V: () => this.act("flipY"), L: () => this.act("lock"), D: () => this.use("highlight") } as Record<string, () => void>)[letter];
      if (code === "Digit2") run = () => this.zoomToPicked();
    } else if (!cmd && !alt) {
      const tool = ({ V: "select", H: "hand", L: "line", A: "arrow", D: "pen", B: "pen", X: "pen", T: "text", N: "note", E: "eraser", K: "laser", F: "frame", G: "shape" } as Record<string, Tool>)[letter];
      if (tool) run = () => this.use(tool);
      else if (letter === "R") run = () => this.use("shape", "rounded");
      else if (letter === "O") run = () => this.use("shape", "ellipse");
      else if (letter === "Q") run = () => this.toggleKeep();
      else if (code === "BracketRight") run = () => this.act("front");
      else if (code === "BracketLeft") run = () => this.act("back");
      else if (e.key === "Delete" || e.key === "Backspace") run = () => this.act("delete");
      else if (e.key === "Enter") {
        if (this.cropping) run = () => this.endCrop();
        else if (this.sel.size === 1) run = () => (this.items.some((p) => this.sel.has(p.id) && p.type === "image") ? this.act("crop") : this.write([...this.sel][0]!));
      } else if (e.key === "Escape") {
        if (this.cropping) run = () => this.endCrop();
        else if (this.sel.size || (this.tool !== "select" && this.tool !== "hand")) run = () => { this.use(this.tool === "hand" ? "hand" : "select"); this.pick(NONE); };
      } else if (e.key === " " && !this.space) run = () => { this.space = true; this.restyle(); };
    }
    if (!run && e.key.startsWith("Arrow") && !cmd && !alt && this.sel.size) {
      const d = shift ? 10 : 1;
      const [dx, dy] = ({ ArrowLeft: [-d, 0], ArrowRight: [d, 0], ArrowUp: [0, -d], ArrowDown: [0, d] } as Record<string, [number, number]>)[e.key] ?? [0, 0];
      run = () => this.commit(move(this.items, this.free(), dx, dy));
    }
    if (!run) return;
    e.preventDefault();
    this.chrome.closeMenus();
    run();
  };

  zoomToPicked() {
    const b = boundsOf(this.items.filter((p) => this.sel.has(p.id)));
    if (b) this.board.pz.fitBox({ x: b.x - 40, y: b.y - 40, w: b.w + 80, h: b.h + 80 }, 2);
  }

  private onHide = () => {
    if (document.visibilityState === "hidden") void this.saver.flush();
  };

  private onLeave = (e: BeforeUnloadEvent) => {
    if (!this.saver.dirty && !this.writing) return;
    this.finish();
    void this.saver.flush();
    e.preventDefault();
  };
}

function wordsIn(p: PItem): string {
  switch (p.type) {
    case "connector": return p.label;
    case "note": case "text": case "shape": return p.text;
    case "image": case "stroke": return "";
    default: return p.title;
  }
}

/** What another page put on the clipboard as a board: read like any board.json, so nothing in it is trusted. */
function readClip(text: string): Clip | null {
  try {
    const c = decode(text, object({ board: string, files: record(string) }), "clipboard");
    return clipItems(c).length ? c : null;
  } catch {
    return null;
  }
}
const clipItems = (c: Clip): Items => fromPlaced(place(parseBoard(c.board, () => true)));

const inkVar = (c: string) => (c.startsWith("#") ? c : `var(--wb-i-${c})`);

/** `p` turned about `from` to the nearest 15°. */
function steady(from: Pt, p: Pt): Pt {
  const [dx, dy] = [p[0] - from[0], p[1] - from[1]];
  const a = (Math.round(Math.atan2(dy, dx) / (Math.PI / 12)) * Math.PI) / 12;
  const d = Math.hypot(dx, dy);
  return [from[0] + Math.cos(a) * d, from[1] + Math.sin(a) * d];
}

/** Where the whole of a cropped picture would be. */
function whole(it: PImage): Box {
  let [l, t, r, b] = it.crop ?? FULL;
  if (it.flipX) [l, r] = [1 - r, 1 - l];
  if (it.flipY) [t, b] = [1 - b, 1 - t];
  const [w, h] = [it.w / (r - l), it.h / (b - t)];
  return { x: it.x - l * w, y: it.y - t * h, w, h };
}

function sizeOf(url: string): Promise<{ w: number; h: number }> {
  return new Promise((ok) => {
    const img = new Image();
    img.onload = () => ok({ w: img.naturalWidth || 400, h: img.naturalHeight || 300 });
    img.onerror = () => ok({ w: 400, h: 300 });
    img.src = url;
  });
}
