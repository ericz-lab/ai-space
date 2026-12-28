/**
 * Where everything on a whiteboard goes: sizes (text wrapped by an estimate of its width, so the
 * server and the browser agree without a DOM), the layout of frames, groups and the board itself
 * (grid, row, column, or flow: a layered graph by the connectors between their items), and the
 * route of every connector. Pure: the server's SVG export and both viewers draw from its result.
 */
import {
  type Align, type Board, type Connector, type Dash, type Direction, type End, type Fill, type Ink, type Item, type Layout, type Look, type ShapeFill, type ShapeKind, SIZES, walk,
} from "./format.ts";
import { mirror, outline, rayOut, turn } from "./outline.ts";

export type Box = { x: number; y: number; w: number; h: number };
export type Pt = [number, number];

type Base = Omit<Look, "px"> & {
  id: string; x: number; y: number; w: number; h: number;
  /** The nearest frame around it. */
  frame?: string;
  rotation?: number; flipX?: true; flipY?: true;
};
export type PNote = Base & { type: "note"; text: string; lines: string[]; color: Fill; px: number; center?: true };
export type PText = Base & { type: "text"; text: string; lines: string[]; color: Ink; px: number; align: Align; bold: boolean };
export type PShape = Base & { type: "shape"; shape: ShapeKind; text: string; lines: string[]; color?: Fill; stroke?: Ink; px: number; fill?: ShapeFill; line?: number; dash?: Dash };
export type PFrame = Base & { type: "frame" | "group"; title: string; color?: Fill; count: number; heading?: "above"; clip?: true };
export type PImage = Base & { type: "image"; file: string; alt: string; crop?: [number, number, number, number] };
export type PStroke = Base & { type: "stroke"; points: Pt[]; color: Ink; width: number; dash?: Dash; straight?: true; highlight?: true };
export type PConnector = Base & {
  type: "connector"; points: Pt[]; label: string; labelAt: Pt; labelLines: string[]; from: string | null; to: string | null;
  arrow: Connector["arrow"]; dashed: boolean; color: Ink; px: number; line?: number; dash?: Dash; route: Connector["route"];
};
export type PItem = PNote | PText | PShape | PFrame | PImage | PStroke | PConnector;
/** A laid-out board: every item with its box on the board, in drawing order (back to front). `canvas`: placed by hand (format.ts). */
export type Placed = { title: string; items: PItem[]; bounds: Box; canvas?: true };

export const LINE = 1.35;
export const NOTE = { w: 200, h: 200, pad: 18 };
export const FRAME = { pad: 32, title: 64, gap: 24 };
export const GROUP_GAP = 48;
export const BOARD_GAP = 80;
export const ROW_WRAP = 3600;
export const FLOW = { layer: 96, label: 64, node: 40 };
const BOX_SIZE: [number, number] = [200, 96];
const SHAPE_SIZE: Partial<Record<ShapeKind, [number, number]>> = { rect: [200, 96], rounded: [200, 96], pill: [200, 80], ellipse: [200, 110], diamond: [200, 130], triangle: [200, 170], pentagon: [180, 170], hexagon: [200, 130], octagon: [170, 170], star: [200, 190], cloud: [220, 140], heart: [190, 170], "x-box": [120, 120], "check-box": [120, 120] };
/** How much of a shape's width and height holds its words. */
const SHAPE_INNER: Partial<Record<ShapeKind, [number, number]>> = { rect: [1, 1], rounded: [1, 1], pill: [0.86, 1], ellipse: [0.74, 0.72], diamond: [0.56, 0.56], triangle: [0.5, 0.5], pentagon: [0.76, 0.7], hexagon: [0.8, 1], octagon: [0.86, 0.86], star: [0.46, 0.42], rhombus: [0.7, 1], "rhombus-left": [0.7, 1], trapezoid: [0.7, 1], cloud: [0.74, 0.68], heart: [0.7, 0.55] };
const LABEL_PX = 14;

// ---------------------------------------------------------------- measuring text without a DOM

const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/;

/** A character's advance in em, for a system sans-serif (a little generous, so words fit). */
function em(c: string): number {
  if (WIDE.test(c)) return 1;
  const code = c.codePointAt(0)!;
  if (code > 0xffff) return 1.2;
  if (c === " ") return 0.28;
  if ("iljI.,:;!|'`".includes(c)) return 0.28;
  if ("frt()[]{}-\"/".includes(c)) return 0.38;
  if ("mwMW@%".includes(c)) return 0.88;
  if (c >= "A" && c <= "Z") return 0.68;
  if (c >= "0" && c <= "9") return 0.58;
  return 0.55;
}

export function textWidth(s: string, px: number, bold = false): number {
  let w = 0;
  for (const c of s) w += em(c);
  return w * px * (bold ? 1.06 : 1);
}

const TOKEN = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]|\s+|[^\sᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]+/gu;

/** Lines of `text` wrapped at `max` px: by words, by character in Chinese, Japanese and Korean, and inside a word too long for a line. */
export function wrap(text: string, px: number, max: number, bold = false): string[] {
  const out: string[] = [];
  const fits = (s: string) => textWidth(s, px, bold) <= max;
  for (const para of text.replace(/\r/g, "").split("\n")) {
    let line = "";
    for (const tok of para.match(TOKEN) ?? []) {
      if (/^\s+$/.test(tok)) {
        if (line) line += " ";
        continue;
      }
      if (fits(line + tok)) {
        line += tok;
        continue;
      }
      if (line.trim()) out.push(line.trimEnd());
      line = "";
      if (fits(tok)) {
        line = tok;
        continue;
      }
      for (const c of tok) {
        if (line && !fits(line + c)) {
          out.push(line);
          line = "";
        }
        line += c;
      }
    }
    out.push(line.trimEnd());
  }
  return out;
}

// ---------------------------------------------------------------- sizes, then containers bottom up

type Sized = { item: Item; w: number; h: number; rx?: number; ry?: number; kids?: Sized[]; lines?: string[] };

/** An item's font size: its own `px`, else its named size. */
const fontPx = (it: { px?: number; size: keyof typeof SIZES }) => it.px ?? SIZES[it.size];
/** A size given on a board placed by hand is kept; elsewhere an item grows to fit its words. */
const tall = (given: number | undefined, need: number, exact: boolean) => (exact && given ? given : Math.max(given ?? 0, need));

function shapeSize(it: Item & { type: "shape" }, exact: boolean): { w: number; h: number; lines: string[] } {
  const [dw, dh] = SHAPE_SIZE[it.shape] ?? BOX_SIZE;
  const [fw, fh] = SHAPE_INNER[it.shape] ?? [1, 1];
  const px = fontPx(it);
  // Without a width: wide enough for its longest word and for its words in about three lines.
  const words = it.text.split(/\s+/).map((x) => textWidth(x, px));
  const w = it.w ?? Math.round(Math.max(dw, Math.min(440, Math.max(...words, 0, textWidth(it.text, px) / 3) + 34) / fw));
  const lines = it.text ? wrap(it.text, px, Math.max(px, w * fw - (exact ? 12 : 28))) : [];
  const need = (lines.length * px * LINE) / fh + 24;
  return { w, h: exact && it.h ? it.h : Math.max(it.h ?? dh, Math.ceil(need)), lines };
}

function leafSize(it: Item, imageSize: (file: string) => { w: number; h: number } | null, exact: boolean): Sized {
  switch (it.type) {
    case "note": {
      const px = fontPx(it);
      const w = it.w ?? NOTE.w;
      const lines = wrap(it.text, px, Math.max(px, w - NOTE.pad * 2));
      return { item: it, w, h: tall(it.h ?? (exact ? undefined : NOTE.h), Math.max(it.h ? 0 : NOTE.h, Math.ceil(lines.length * px * LINE + NOTE.pad * 2)), exact), lines };
    }
    case "text": {
      const px = fontPx(it);
      const lines = it.w ? wrap(it.text, px, it.w, it.bold) : wrap(it.text, px, Math.max(560, px * 22), it.bold);
      const w = it.w ?? Math.ceil(Math.max(8, ...lines.map((l) => textWidth(l, px, it.bold))) + 2);
      return { item: it, w, h: tall(it.h, Math.ceil(lines.length * px * LINE), exact), lines };
    }
    case "shape":
      return { item: it, ...shapeSize(it, exact) };
    case "image": {
      const nat = imageSize(it.file);
      let w = it.w;
      let h = it.h;
      if (w && !h) h = nat ? Math.round((w * nat.h) / nat.w) : Math.round(w * 0.75);
      else if (h && !w) w = nat ? Math.round((h * nat.w) / nat.h) : Math.round(h / 0.75);
      else if (!w || !h) {
        const s = nat ? Math.min(1, 480 / nat.w, 480 / nat.h) : 1;
        w = nat ? Math.round(nat.w * s) : 320;
        h = nat ? Math.round(nat.h * s) : 240;
      }
      return { item: it, w: w!, h: h! };
    }
    case "stroke": {
      const xs = it.points.map((p) => p[0]);
      const ys = it.points.map((p) => p[1]);
      const pad = it.width / 2;
      return { item: it, w: Math.max(...xs) - Math.min(...xs) + pad * 2, h: Math.max(...ys) - Math.min(...ys) + pad * 2 };
    }
    default:
      return { item: it, w: 0, h: 0 };
  }
}

type Ctx = { imageSize: (file: string) => { w: number; h: number } | null; connectors: Connector[]; parent: Map<string, string>; exact: boolean };
type Opts = { layout: Layout; columns?: number; direction: Direction; gap: number; origin: Pt; width?: number };

function sizeItem(it: Item, ctx: Ctx): Sized {
  if (it.type !== "frame" && it.type !== "group") return leafSize(it, ctx.imageSize, ctx.exact);
  const frame = it.type === "frame";
  const kids = it.items.filter((k) => k.type !== "connector").map((k) => sizeItem(k, ctx));
  const pad = frame ? FRAME.pad : 0;
  const top = frame ? FRAME.title : 0;
  const box = arrange(kids, it.id, {
    layout: it.layout ?? (kids.some((k) => k.item.type === "frame" || k.item.type === "group") ? "row" : "grid"),
    ...(it.columns ? { columns: it.columns } : {}),
    direction: it.direction,
    gap: it.gap ?? (frame ? FRAME.gap : GROUP_GAP),
    origin: [pad, top],
    ...(it.w ? { width: it.w - pad * 2 } : {}),
  }, ctx);
  if (it.w && it.h && (it.clip || ctx.exact)) return { item: it, w: it.w, h: it.h, kids };
  const titleW = frame && it.title ? textWidth(it.title, 20, true) + pad * 2 : 0;
  const w = Math.max(it.w ?? 0, box ? box.x + box.w + pad : 0, titleW, frame ? 160 : 8);
  const h = Math.max(it.h ?? 0, box ? box.y + box.h + pad : 0, frame ? top + 80 : 8);
  return { item: it, w: Math.ceil(w), h: Math.ceil(h), kids };
}

/** Places a container's children (relative to its top left); returns the box around them, or null. */
function arrange(kids: Sized[], container: string, o: Opts, ctx: Ctx): Box | null {
  const fixed = kids.filter((k) => k.item.type !== "connector" && "x" in k.item && k.item.x !== undefined);
  for (const k of fixed) {
    const g = k.item as { x: number; y: number };
    k.rx = g.x;
    k.ry = g.y;
    // A pen stroke's box starts where its points do.
    if (k.item.type === "stroke") {
      const pad = k.item.width / 2;
      k.rx += Math.min(...k.item.points.map((p) => p[0])) - pad;
      k.ry += Math.min(...k.item.points.map((p) => p[1])) - pad;
    }
  }
  const auto = kids.filter((k) => k.rx === undefined);
  // Placed items lie where they say; the layout does not move around them (annotations, a circle drawn over a note).
  const [x0, y0] = o.origin;
  const gap = o.gap;
  if (o.layout === "column") {
    let y = y0;
    for (const k of auto) {
      k.rx = x0;
      k.ry = y;
      y += k.h + gap;
    }
  } else if (o.layout === "row") {
    const limit = o.width ?? (container === "" ? ROW_WRAP : Infinity);
    let x = x0;
    let y = y0;
    let rowH = 0;
    for (const k of auto) {
      if (x > x0 && x - x0 + k.w > limit) {
        x = x0;
        y += rowH + gap;
        rowH = 0;
      }
      k.rx = x;
      k.ry = y;
      x += k.w + gap;
      rowH = Math.max(rowH, k.h);
    }
  } else if (o.layout === "grid") {
    const cell = Math.max(0, ...auto.map((k) => k.w));
    const cols = Math.max(1, Math.min(auto.length || 1, o.columns ?? (o.width ? Math.floor((o.width + gap) / (cell + gap)) : Math.ceil(Math.sqrt(auto.length)))));
    const colW: number[] = [];
    const rowH: number[] = [];
    auto.forEach((k, i) => {
      colW[i % cols] = Math.max(colW[i % cols] ?? 0, k.w);
      rowH[Math.floor(i / cols)] = Math.max(rowH[Math.floor(i / cols)] ?? 0, k.h);
    });
    auto.forEach((k, i) => {
      const c = i % cols;
      const r = Math.floor(i / cols);
      k.rx = x0 + colW.slice(0, c).reduce((a, b) => a + b + gap, 0);
      k.ry = y0 + rowH.slice(0, r).reduce((a, b) => a + b + gap, 0);
    });
  }
  // A loop back to the left in a flow runs underneath its items: keep room for it.
  const loopRoom = o.layout === "flow" && flow(auto, container, o, x0, y0, ctx) && o.direction === "right" ? 48 : 0;
  const placed = kids.filter((k) => k.rx !== undefined && k.item.type !== "connector");
  if (!placed.length) return null;
  const x = Math.min(...placed.map((k) => k.rx!));
  const y = Math.min(...placed.map((k) => k.ry!));
  return { x, y, w: Math.max(...placed.map((k) => k.rx! + k.w)) - x, h: Math.max(...placed.map((k) => k.ry! + k.h)) - y + loopRoom };
}

/**
 * A layered layout of a container's unplaced items by the connectors between them (or between
 * what they hold): each item one layer after the furthest item pointing to it, layers left to
 * right (or top to bottom), an item lined up with the items pointing to it, cycles broken.
 */
function flow(nodes: Sized[], container: string, o: Opts, x0: number, y0: number, ctx: Ctx): boolean {
  if (!nodes.length) return false;
  const index = new Map(nodes.map((n, i) => [n.item.id, i]));
  // An end inside one of the nodes counts as that node.
  const lift = (id: string): number | undefined => {
    let cur: string | undefined = id;
    while (cur !== undefined) {
      if ((ctx.parent.get(cur) ?? "") === container) return index.get(cur);
      cur = ctx.parent.get(cur);
    }
    return undefined;
  };
  const succ: number[][] = nodes.map(() => []);
  const pred: number[][] = nodes.map(() => []);
  const labelled = new Set<string>();
  for (const c of ctx.connectors) {
    if (!("id" in c.from) || !("id" in c.to)) continue;
    const a = lift(c.from.id);
    const b = lift(c.to.id);
    if (a === undefined || b === undefined || a === b) continue;
    succ[a]!.push(b);
    pred[b]!.push(a);
    if (c.label) labelled.add(`${a}>${b}`);
  }
  // Break cycles: drop edges that go back to a node still on the depth-first path.
  const state = nodes.map(() => 0);
  const back = new Set<string>();
  const visit = (v: number) => {
    state[v] = 1;
    for (const w of succ[v]!) {
      if (state[w] === 1) back.add(`${v}>${w}`);
      else if (state[w] === 0) visit(w);
    }
    state[v] = 2;
  };
  nodes.forEach((_, v) => {
    if (state[v] === 0 && !pred[v]!.length) visit(v);
  });
  nodes.forEach((_, v) => {
    if (state[v] === 0) visit(v);
  });
  const fwd = (v: number) => succ[v]!.filter((w) => !back.has(`${v}>${w}`));
  const bwd = (v: number) => pred[v]!.filter((u) => !back.has(`${u}>${v}`));
  // Longest path from the sources.
  const layer = nodes.map(() => -1);
  const depth = (v: number): number => {
    if (layer[v]! >= 0) return layer[v]!;
    layer[v] = 0;
    const ps = bwd(v);
    layer[v] = ps.length ? Math.max(...ps.map(depth)) + 1 : 0;
    return layer[v]!;
  };
  nodes.forEach((_, v) => depth(v));
  const count = Math.max(...layer) + 1;
  const layers: number[][] = Array.from({ length: count }, () => []);
  nodes.forEach((_, v) => layers[layer[v]!]!.push(v));
  // Order inside layers: a few sweeps of the barycentre of neighbours.
  const pos = new Map<number, number>();
  const setPos = () => layers.forEach((l) => l.forEach((v, i) => pos.set(v, i)));
  setPos();
  const bary = (_v: number, ns: number[], fallback: number) => (ns.length ? ns.reduce((s, u) => s + pos.get(u)!, 0) / ns.length : fallback);
  for (let s = 0; s < 4; s++) {
    const down = s % 2 === 0;
    const order = down ? layers.slice(1) : layers.slice(0, -1).reverse();
    for (const l of order) {
      const keyed = l.map((v, i) => ({ v, k: bary(v, down ? bwd(v) : fwd(v), i) }));
      keyed.sort((a, b) => a.k - b.k);
      l.splice(0, l.length, ...keyed.map((x) => x.v));
      l.forEach((v, i) => pos.set(v, i));
    }
  }
  const right = o.direction === "right";
  const main = (n: Sized) => (right ? n.w : n.h);
  const cross = (n: Sized) => (right ? n.h : n.w);
  // Main axis: layer after layer, more room where a connector between them has a label.
  const at: number[] = [];
  let m = 0;
  for (let i = 0; i < count; i++) {
    at[i] = m;
    const size = Math.max(...layers[i]!.map((v) => main(nodes[v]!)));
    const hasLabel = layers[i]!.some((v) => fwd(v).some((w) => labelled.has(`${v}>${w}`)));
    m += size + FLOW.layer + (hasLabel ? FLOW.label : 0);
  }
  // Cross axis: each node near the middle of the nodes pointing to it, pushed apart to not overlap.
  const mid = new Map<number, number>();
  for (let i = 0; i < count; i++) {
    const l = layers[i]!;
    const want = l.map((v) => {
      const ps = bwd(v).filter((u) => mid.has(u));
      return ps.length ? ps.reduce((s, u) => s + mid.get(u)!, 0) / ps.length : NaN;
    });
    const sizes = l.map((v) => cross(nodes[v]!));
    // Unanchored nodes stack after the anchored ones before them.
    const start: number[] = [];
    let edge = -Infinity;
    l.forEach((_, j) => {
      const w = Number.isNaN(want[j]!) ? (edge === -Infinity ? 0 : edge) + sizes[j]! / 2 : want[j]!;
      const c = Math.max(w - sizes[j]! / 2, edge === -Infinity ? -Infinity : edge);
      start[j] = c;
      edge = c + sizes[j]! + FLOW.node;
    });
    // Keep the layer's mean shift at zero where it was anchored.
    const anchored = l.map((_, j) => j).filter((j) => !Number.isNaN(want[j]!));
    if (anchored.length) {
      const shift = anchored.reduce((s, j) => s + (want[j]! - (start[j]! + sizes[j]! / 2)), 0) / anchored.length;
      for (let j = 0; j < l.length; j++) start[j] = start[j]! + shift;
    }
    l.forEach((v, j) => mid.set(v, start[j]! + sizes[j]! / 2));
  }
  const lo = Math.min(...nodes.map((n, v) => mid.get(v)! - cross(n) / 2));
  nodes.forEach((n, v) => {
    const c = mid.get(v)! - cross(n) / 2 - lo;
    // Centred in its layer's band on the main axis.
    const band = Math.max(...layers[layer[v]!]!.map((u) => main(nodes[u]!)));
    const mm = at[layer[v]!]! + (band - main(n)) / 2;
    n.rx = Math.round(x0 + (right ? mm : c));
    n.ry = Math.round(y0 + (right ? c : mm));
  });
  return back.size > 0;
}

// ---------------------------------------------------------------- absolute places and connectors

/** The named fields that are set. */
function given<T extends object, K extends keyof T>(o: T, keys: readonly K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
}
const looks = (it: Look) => given(it, ["opacity", "locked", "group"]);

function emit(s: Sized, x: number, y: number, frame: string | undefined, out: PItem[], boxes: Map<string, PItem>) {
  const it = s.item;
  if (it.type === "connector") return;
  const base = { id: it.id, x, y, w: s.w, h: s.h, ...(frame ? { frame } : {}), ...looks(it), ...given(it, ["rotation", "flipX", "flipY"]) };
  let p: PItem;
  switch (it.type) {
    case "note":
      p = { ...base, type: "note", text: it.text, lines: s.lines!, color: it.color, px: fontPx(it), ...given(it, ["center"]) };
      break;
    case "text":
      p = { ...base, type: "text", text: it.text, lines: s.lines!, color: it.color, px: fontPx(it), align: it.align, bold: it.bold };
      break;
    case "shape":
      p = { ...base, type: "shape", shape: it.shape, text: it.text, lines: s.lines!, px: fontPx(it), ...given(it, ["color", "stroke", "fill", "line", "dash"]) };
      break;
    case "image":
      p = { ...base, type: "image", file: it.file, alt: it.alt, ...given(it, ["crop"]) };
      break;
    case "stroke": {
      const pad = it.width / 2;
      const mx = Math.min(...it.points.map((q) => q[0]));
      const my = Math.min(...it.points.map((q) => q[1]));
      p = { ...base, type: "stroke", color: it.color, width: it.width, ...given(it, ["dash", "straight", "highlight"]), points: it.points.map(([a, b]) => [x + a - mx + pad, y + b - my + pad] as Pt) };
      break;
    }
    case "frame":
    case "group":
      p = { ...base, type: it.type, title: it.title, count: [...walk(it.items)].filter((k) => k.type !== "group" && k.type !== "connector").length, ...given(it, ["color", "heading", "clip"]) };
      break;
  }
  out.push(p);
  boxes.set(it.id, p);
  const inner = it.type === "frame" ? it.id : frame;
  for (const k of s.kids ?? []) emit(k, x + k.rx!, y + k.ry!, inner, out, boxes);
}

const center = (b: Box): Pt => [b.x + b.w / 2, b.y + b.h / 2];

/** A placed item's outline as drawn: its shape's, else its box, with its flips and rotation. */
export function outlineOf(p: PItem): Pt[] {
  const pts = mirror(outline(p.type === "shape" ? p.shape : "rect", p), p, p.flipX, p.flipY);
  return p.rotation ? pts.map((q) => turn(q, center(p), p.rotation!)) : pts;
}

/** Where a ray from the middle of `b` in direction (ux, uy) leaves it, for its shape. */
function clip(b: PItem, ux: number, uy: number, gap: number): Pt {
  const shape = b.type === "shape" ? b.shape : "rect";
  const [cx, cy] = center(b);
  const a = b.w / 2;
  const h = b.h / 2;
  const len = Math.hypot(ux, uy) || 1;
  const dx = ux / len;
  const dy = uy / len;
  let t: number;
  if (b.rotation || !["rect", "rounded", "pill", "ellipse", "diamond"].includes(shape)) t = rayOut(outlineOf(b), [cx, cy], dx, dy);
  else if (shape === "ellipse") t = 1 / Math.sqrt((dx / a) ** 2 + (dy / h) ** 2);
  else if (shape === "diamond") t = 1 / (Math.abs(dx) / a + Math.abs(dy) / h);
  else t = Math.min(Math.abs(dx) > 1e-9 ? a / Math.abs(dx) : Infinity, Math.abs(dy) > 1e-9 ? h / Math.abs(dy) : Infinity);
  return [cx + dx * (t + gap), cy + dy * (t + gap)];
}

export function route(c: Pick<Connector, "from" | "to" | "route">, boxes: ReadonlyMap<string, PItem>): Pt[] {
  const endBox = (e: End): { box: PItem } | Pt => ("x" in e ? [e.x, e.y] : { box: boxes.get(e.id)! });
  const A = endBox(c.from);
  const B = endBox(c.to);
  const boxOf = (e: typeof A): Box => (Array.isArray(e) ? { x: e[0], y: e[1], w: 0, h: 0 } : e.box);
  const a = boxOf(A);
  const b = boxOf(B);
  const GAP = 5;
  if (c.route === "elbow") {
    const gx = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w));
    const gy = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h));
    const [acx, acy] = center(a);
    const [bcx, bcy] = center(b);
    // Running back to the left between two boxes (a loop in a flow): around underneath both.
    if (a.w && b.w && bcx < acx && gx >= 24 && gy < 24) {
      const low = Math.max(a.y + a.h, b.y + b.h) + 40;
      return [[acx, a.y + a.h + GAP], [acx, low], [bcx, low], [bcx, b.y + b.h + GAP]];
    }
    if (gx >= 24 && gx >= gy) {
      const dir = bcx > acx ? 1 : -1;
      const sx = (dir > 0 ? a.x + a.w : a.x) + (a.w ? GAP * dir : 0);
      const ex = (dir > 0 ? b.x : b.x + b.w) - (b.w ? GAP * dir : 0);
      const mx = Math.round((sx + ex) / 2);
      return Math.abs(acy - bcy) < 1 ? [[sx, acy], [ex, acy]] : [[sx, acy], [mx, acy], [mx, bcy], [ex, bcy]];
    }
    if (gy >= 24) {
      const dir = bcy > acy ? 1 : -1;
      const sy = (dir > 0 ? a.y + a.h : a.y) + (a.h ? GAP * dir : 0);
      const ey = (dir > 0 ? b.y : b.y + b.h) - (b.h ? GAP * dir : 0);
      const my = Math.round((sy + ey) / 2);
      return Math.abs(acx - bcx) < 1 ? [[acx, sy], [acx, ey]] : [[acx, sy], [acx, my], [bcx, my], [bcx, ey]];
    }
  }
  const [ax, ay] = center(a);
  const [bx, by] = center(b);
  const s: Pt = Array.isArray(A) ? A : clip(A.box, bx - ax, by - ay, GAP);
  const e: Pt = Array.isArray(B) ? B : clip(B.box, ax - bx, ay - by, GAP);
  return [s, e];
}

/** The point halfway along a polyline. */
export function midpoint(pts: Pt[]): Pt {
  const seg = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i]![0], p[1] - pts[i]![1]));
  let half = seg.reduce((a, b) => a + b, 0) / 2;
  for (let i = 0; i < seg.length; i++) {
    if (half <= seg[i]! || i === seg.length - 1) {
      const f = seg[i]! ? Math.min(1, half / seg[i]!) : 0;
      const p = pts[i]!;
      const q = pts[i + 1]!;
      return [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f];
    }
    half -= seg[i]!;
  }
  return pts[0]!;
}

/** Lays a parsed board out. `imageSize` gives an image file's own size, when known. */
export function place(board: Board, imageSize: (file: string) => { w: number; h: number } | null = () => null): Placed {
  const connectors: Connector[] = [];
  const parent = new Map<string, string>();
  const index = (items: Item[], p: string) => {
    for (const it of items) {
      parent.set(it.id, p);
      if (it.type === "connector") connectors.push(it);
      if (it.type === "frame" || it.type === "group") index(it.items, it.id);
    }
  };
  index(board.items, "");
  const ctx: Ctx = { imageSize, connectors, parent, exact: board.canvas === true };
  const kids = board.items.filter((k) => k.type !== "connector").map((k) => sizeItem(k, ctx));
  arrange(kids, "", { layout: board.layout, ...(board.columns ? { columns: board.columns } : {}), direction: board.direction, gap: board.gap ?? BOARD_GAP, origin: [0, 0] }, ctx);
  const raw: PItem[] = [];
  const boxes = new Map<string, PItem>();
  for (const k of kids) emit(k, k.rx!, k.ry!, undefined, raw, boxes);
  const lines = connectors.map((c) => placeConnector(c, boxes));
  // Back to front: frames and groups (outer first), pictures and pen strokes, connectors, then notes, shapes and text.
  const rank = (p: PItem) => (p.type === "frame" || p.type === "group" ? 0 : p.type === "image" || p.type === "stroke" ? 1 : 3);
  let items = [...raw.filter((p) => rank(p) === 0), ...raw.filter((p) => rank(p) === 1), ...lines, ...raw.filter((p) => rank(p) === 3)];
  if (board.canvas) {
    // Placed by hand: the order of the list is the order of drawing.
    const byId = new Map(items.map((p) => [p.id, p]));
    items = [...walk(board.items)].map((it) => byId.get(it.id)!);
    // A connector belongs to the frame it is written in, not to the one its first end is in.
    for (const l of lines) {
      let up = parent.get(l.id);
      while (up && boxes.get(up)?.type !== "frame") up = parent.get(up);
      if (up) l.frame = up;
      else delete l.frame;
    }
  }
  return { title: board.title, items, bounds: boundsOf(items) ?? { x: 0, y: 0, w: 1, h: 1 }, ...(board.canvas ? { canvas: true as const } : {}) };
}

/**
 * An item placed by hand, its words wrapped again after they, their size or its width changed. A
 * text is as wide as its longest line unless `keepWidth`, and always as high as its lines.
 */
export function rewrap<T extends PItem>(p: T, keepWidth = true): T {
  if (p.type === "text") {
    const lines = keepWidth ? wrap(p.text, p.px, p.w, p.bold) : p.text.split("\n");
    const w = keepWidth ? p.w : Math.ceil(Math.max(8, ...lines.map((l) => textWidth(l, p.px, p.bold))) + 2);
    return { ...p, lines, w, h: Math.ceil(lines.length * p.px * LINE) };
  }
  if (p.type === "note") return { ...p, lines: wrap(p.text, p.px, Math.max(p.px, p.w - NOTE.pad * 2)) };
  if (p.type === "shape") return { ...p, lines: p.text ? wrap(p.text, p.px, Math.max(p.px, p.w * (SHAPE_INNER[p.shape] ?? [1, 1])[0] - 12)) : [] };
  return p;
}

/** The box around an item as drawn: a turned one takes more room than its own box. */
export function drawnBox(p: PItem): Box {
  if (!p.rotation) return p;
  const c = center(p);
  const pts = ([[p.x, p.y], [p.x + p.w, p.y], [p.x + p.w, p.y + p.h], [p.x, p.y + p.h]] as Pt[]).map((q) => turn(q, c, p.rotation!));
  const x = Math.min(...pts.map((q) => q[0]));
  const y = Math.min(...pts.map((q) => q[1]));
  return { x, y, w: Math.max(...pts.map((q) => q[0])) - x, h: Math.max(...pts.map((q) => q[1])) - y };
}

/** The box around several items as drawn; null for none. */
export function boundsOf(items: Iterable<PItem>): Box | null {
  let [x, y, x2, y2] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of items) {
    const b = drawnBox(p);
    x = Math.min(x, b.x);
    y = Math.min(y, b.y);
    x2 = Math.max(x2, b.x + b.w);
    y2 = Math.max(y2, b.y + b.h);
  }
  return x === Infinity ? null : { x, y, w: x2 - x, h: y2 - y };
}

/** A connector between placed items: its route, its label's place and the box around both. */
export function placeConnector(c: Omit<Connector, "type" | "dashed"> & { dashed?: boolean }, boxes: ReadonlyMap<string, PItem>): PConnector {
  const px = c.px ?? LABEL_PX;
  const points = route(c, boxes).map(([x, y]) => [Math.round(x), Math.round(y)] as Pt);
  const labelLines = c.label ? wrap(c.label, px, Math.max(180, px * 13)) : [];
  const labelAt = midpoint(points);
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const lw = Math.max(0, ...labelLines.map((l) => textWidth(l, px))) / 2 + 8;
  const lh = (labelLines.length * px * LINE) / 2 + 4;
  const x = Math.min(...xs, labelLines.length ? labelAt[0] - lw : Infinity);
  const y = Math.min(...ys, labelLines.length ? labelAt[1] - lh : Infinity);
  const x2 = Math.max(...xs, labelLines.length ? labelAt[0] + lw : -Infinity);
  const y2 = Math.max(...ys, labelLines.length ? labelAt[1] + lh : -Infinity);
  const fromId = "id" in c.from ? c.from.id : null;
  const frame = fromId ? boxes.get(fromId)?.frame : undefined;
  return {
    id: c.id, type: "connector", x, y, w: Math.max(1, x2 - x), h: Math.max(1, y2 - y), ...(frame ? { frame } : {}),
    points, label: c.label, labelAt: [Math.round(labelAt[0]), Math.round(labelAt[1])], labelLines, px, route: c.route,
    from: fromId, to: "id" in c.to ? c.to.id : null, arrow: c.arrow, dashed: c.dashed ?? false, color: c.color, ...looks(c), ...given(c, ["line", "dash"]),
  };
}
