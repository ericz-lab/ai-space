/**
 * Whiteboard pages: a page whose root has `board.json` shows an infinite board of sticky notes,
 * text, shapes, frames, connectors, images and pen strokes instead of an index.html.
 *
 * ```json
 * {
 *   "title": "Onboarding retro",
 *   "items": [
 *     { "id": "t", "type": "text", "text": "Onboarding retro", "size": "title" },
 *     { "id": "good", "type": "frame", "title": "Went well", "layout": "grid", "columns": 3, "items": [
 *       { "id": "n1", "type": "note", "text": "Setup took 10 minutes", "color": "green" }
 *     ] },
 *     { "id": "a", "type": "shape", "shape": "rounded", "text": "Sign up", "x": 0, "y": 600 },
 *     { "id": "b", "type": "shape", "shape": "diamond", "text": "Invited?", "x": 300, "y": 600 },
 *     { "id": "c1", "type": "connector", "from": "a", "to": "b", "label": "next" }
 *   ]
 * }
 * ```
 *
 * Only `items` is required, and of each item `id` and `type`. Positions (`x`, `y`) and sizes
 * (`w`, `h`) are optional: frames and groups lay out what they hold (`layout`: grid, row, column,
 * or flow: a layered graph by the connectors between their items), and the board itself is a
 * container laid out the same way (top to bottom by default). Inside a frame or group, `x`/`y` are
 * relative to its top left corner.
 *
 * `"canvas": true` is a board placed by hand, as the editor writes it: items are drawn in the order
 * of the list, at exactly the sizes given (nothing grows to fit its words), and it may be empty. Pure: the server validates with it, layout.ts places with it.
 */
import { PageError } from "../../errors.ts";

export const BOARD_FILE = "board.json";
export const MAX_ITEMS = 20_000;
export const MAX_DEPTH = 4;
export const ID = /^[A-Za-z0-9_-]{1,40}$/;

/** Fill colours of notes, shapes and frames. */
export const FILLS = ["yellow", "orange", "pink", "green", "blue", "purple", "gray", "white"] as const;
/** Ink colours of text, connectors, pen strokes and shape outlines. */
export const INKS = [
  "ink", "gray", "red", "orange", "green", "blue", "purple",
  "yellow", "violet", "light-violet", "light-blue", "light-green", "light-red", "white",
] as const;
export type Fill = (typeof FILLS)[number] | `#${string}`;
export type Ink = (typeof INKS)[number] | `#${string}`;

export const SIZES = { small: 14, body: 18, large: 28, title: 44 } as const;
export type Size = keyof typeof SIZES;
export const SHAPES = [
  "rect", "rounded", "pill", "ellipse", "diamond",
  "triangle", "pentagon", "hexagon", "octagon", "star", "rhombus", "rhombus-left", "trapezoid",
  "arrow-right", "arrow-left", "arrow-up", "arrow-down", "x-box", "check-box", "cloud", "heart",
] as const;
export type ShapeKind = (typeof SHAPES)[number];
export const LAYOUTS = ["grid", "row", "column", "flow"] as const;
export type Layout = (typeof LAYOUTS)[number];
export type Direction = "right" | "down";
export type Align = "left" | "center" | "right";

/** How a line is drawn; `draw` is by hand, with a slight wobble. */
export const DASHES = ["solid", "dashed", "dotted", "draw"] as const;
export type Dash = (typeof DASHES)[number];
/** A shape filled from its `stroke` colour instead of a `color` of its own; `paper` hides what is behind. */
export const SHAPE_FILLS = ["none", "paper", "tint", "hatch", "solid"] as const;
export type ShapeFill = (typeof SHAPE_FILLS)[number];

/** What any item can carry: all optional, absent when it is the default. */
export type Look = {
  /** Percent, 10 to 99 (absent: 100). */
  opacity?: number;
  /** Cannot be picked in the editor. */
  locked?: true;
  /** Items with the same name are picked and moved together. */
  group?: string;
  /** The font size in px, over `size`. */
  px?: number;
};
type Geo = Look & {
  id: string; x?: number; y?: number; w?: number; h?: number;
  /** Degrees clockwise about the middle. */
  rotation?: number;
  flipX?: true;
  flipY?: true;
};
export type Note = Geo & { type: "note"; text: string; color: Fill; size: Size; /** Words in the middle of the note. */ center?: true };
export type TextItem = Geo & { type: "text"; text: string; size: Size; color: Ink; align: Align; bold: boolean };
export type Shape = Geo & { type: "shape"; shape: ShapeKind; text: string; color?: Fill; stroke?: Ink; size: Size; fill?: ShapeFill; line?: number; dash?: Dash };
export type Container = Geo & {
  type: "frame" | "group";
  title: string;
  color?: Fill;
  layout?: Layout;
  columns?: number;
  direction: Direction;
  gap?: number;
  /** Where a frame's title stands: in it (the default) or over its top edge. */
  heading?: "above";
  /** What a frame holds is cut at its edges, and the frame keeps its size. */
  clip?: true;
  items: Item[];
};
export type End = { id: string } | { x: number; y: number };
export type Connector = Look & {
  id: string;
  type: "connector";
  from: End;
  to: End;
  route: "straight" | "elbow";
  label: string;
  arrow: "end" | "start" | "both" | "none";
  dashed: boolean;
  color: Ink;
  line?: number;
  dash?: Dash;
};
export type ImageItem = Geo & { type: "image"; file: string; alt: string; /** The part shown, as fractions of the picture: left, top, right, bottom. */ crop?: [number, number, number, number] };
export type Stroke = Geo & { type: "stroke"; points: [number, number][]; color: Ink; width: number; dash?: Dash; /** Straight lines through the points, not a curve. */ straight?: true; /** A highlighter: wide and see-through. */ highlight?: true };
export type Item = Note | TextItem | Shape | Container | Connector | ImageItem | Stroke;
export type Board = { title: string; layout: Layout; columns?: number; direction: Direction; gap?: number; canvas?: true; items: Item[] };

const bad = (detail: string) => new PageError("whiteboard_invalid", 400, detail);
const str = (v: unknown, n: number): string => (typeof v === "string" ? v.slice(0, n) : typeof v === "number" ? String(v) : "");
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e6;
const HEX = /^#[0-9a-fA-F]{6}$/;

function oneOf<T extends string>(v: unknown, list: readonly T[], def: T, what: string): T {
  if (v === undefined || v === null || v === "") return def;
  if (typeof v === "string" && (list as readonly string[]).includes(v)) return v as T;
  throw bad(`${what}: ${JSON.stringify(v)} is not one of ${list.join(", ")}`);
}

function colour<T extends string>(v: unknown, list: readonly T[], what: string): T | `#${string}` | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "string" && HEX.test(v)) return v.toLowerCase() as `#${string}`;
  return oneOf(v, list, list[0]!, `${what} (or #rrggbb)`);
}

/** An image's file as a clean path inside the page: no leading `/`, no `..`. */
function imageFile(v: unknown, id: string): string {
  if (typeof v !== "string" || !v.trim()) throw bad(`image ${id}: file`);
  const parts = v.trim().replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter((s) => s !== "" && s !== ".");
  if (!parts.length || parts.some((s) => s === "..")) throw bad(`image ${id}: file ${v}`);
  const path = parts.join("/");
  if (!/\.(png|jpe?g|gif|webp|svg|avif)$/i.test(path)) throw bad(`image ${id}: ${path} is not an image (png, jpg, gif, webp, svg, avif)`);
  return path;
}

function end(v: unknown, id: string, which: string): End {
  if (typeof v === "string" && ID.test(v)) return { id: v };
  if (Array.isArray(v) && v.length === 2 && num(v[0]) && num(v[1])) return { x: v[0] as number, y: v[1] as number };
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  if (num(o.x) && num(o.y)) return { x: o.x as number, y: o.y as number };
  throw bad(`connector ${id}: ${which} is an item id or a point [x, y]`);
}

/** Reads and checks `board.json`; `has` says whether the page has a file. Throws a `whiteboard_*` PageError. */
export function parseBoard(text: string, has: (path: string) => boolean): Board {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad(`not JSON: ${(e as Error).message}`.slice(0, 200));
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("not an object");
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.items) || (!r.items.length && r.canvas !== true)) throw bad("items: a list of at least one item");
  const ids = new Set<string>();
  const connectors: Connector[] = [];
  let count = 0;

  const between = (v: unknown, min: number, max: number, what: string): number | undefined => {
    if (v === undefined || v === null) return undefined;
    if (!num(v) || (v as number) < min || (v as number) > max) throw bad(`${what} must be a number from ${min} to ${max}`);
    return v as number;
  };
  const look = (o: Record<string, unknown>, id: string, g: Look) => {
    const opacity = between(o.opacity, 10, 100, `${id}: opacity`);
    if (opacity !== undefined && opacity < 100) g.opacity = opacity;
    const px = between(o.px, 6, 400, `${id}: px`);
    if (px !== undefined) g.px = px;
    if (o.locked === true) g.locked = true;
    if (o.group !== undefined && o.group !== null) {
      if (typeof o.group !== "string" || !ID.test(o.group)) throw bad(`${id}: group is a name (letters, digits, - and _, up to 40)`);
      g.group = o.group;
    }
  };
  const lined = (o: Record<string, unknown>, id: string, g: { line?: number; dash?: Dash }) => {
    const line = between(o.line, 0.5, 40, `${id}: line`);
    if (line !== undefined) g.line = line;
    if (o.dash !== undefined) g.dash = oneOf(o.dash, DASHES, "solid", `${id}: dash`);
  };
  const geo = (o: Record<string, unknown>, id: string, g: Geo) => {
    const hasX = o.x !== undefined && o.x !== null;
    const hasY = o.y !== undefined && o.y !== null;
    if (hasX || hasY) {
      if (!num(o.x) || !num(o.y)) throw bad(`${id}: x and y go together, as numbers`);
      g.x = Math.round(o.x as number);
      g.y = Math.round(o.y as number);
    }
    for (const k of ["w", "h"] as const) {
      if (o[k] === undefined || o[k] === null) continue;
      if (!num(o[k]) || (o[k] as number) < 1 || (o[k] as number) > 100000) throw bad(`${id}: ${k} must be a number from 1 to 100000`);
      g[k] = Math.max(1, Math.round(o[k] as number));
    }
    const turned = between(o.rotation, -360, 360, `${id}: rotation`);
    if (turned) g.rotation = Math.round(turned * 100) / 100;
    if (o.flipX === true) g.flipX = true;
    if (o.flipY === true) g.flipY = true;
    look(o, id, g);
  };
  const containerOpts = (o: Record<string, unknown>, id: string) => {
    const out: { layout?: Layout; columns?: number; direction: Direction; gap?: number } = {
      direction: oneOf(o.direction, ["right", "down"] as const, "right", `${id}: direction`),
    };
    if (o.layout !== undefined) out.layout = oneOf(o.layout, LAYOUTS, "grid", `${id}: layout`);
    if (o.columns !== undefined) {
      if (!Number.isInteger(o.columns) || (o.columns as number) < 1 || (o.columns as number) > 50) throw bad(`${id}: columns must be a whole number from 1 to 50`);
      out.columns = o.columns as number;
    }
    if (o.gap !== undefined) {
      if (!num(o.gap) || (o.gap as number) < 0 || (o.gap as number) > 2000) throw bad(`${id}: gap must be a number from 0 to 2000`);
      out.gap = Math.round(o.gap as number);
    }
    return out;
  };

  const list = (items: unknown[], depth: number, where: string): Item[] => {
    const out: Item[] = [];
    for (const [i, it] of items.entries()) {
      if (++count > MAX_ITEMS) throw bad(`at most ${MAX_ITEMS} items`);
      const o = (it && typeof it === "object" && !Array.isArray(it) ? it : null) as Record<string, unknown> | null;
      if (!o) throw bad(`${where} item ${i + 1}: not an object`);
      const id = typeof o.id === "string" ? o.id : "";
      if (!ID.test(id)) throw bad(`${where} item ${i + 1}: id ${JSON.stringify(o.id ?? null)} (letters, digits, - and _, up to 40)`);
      if (ids.has(id)) throw new PageError("whiteboard_duplicate_id", 400, id);
      ids.add(id);
      const type = o.type;
      const size = oneOf(o.size, Object.keys(SIZES) as Size[], "body", `${id}: size`);
      switch (type) {
        case "note": {
          const n: Note = { id, type, text: str(o.text, 4000), color: colour(o.color, FILLS, `${id}: color`) ?? "yellow", size };
          if (o.center === true) n.center = true;
          geo(o, id, n);
          out.push(n);
          break;
        }
        case "text": {
          const t: TextItem = {
            id, type, text: str(o.text, 4000), size, color: colour(o.color, INKS, `${id}: color`) ?? "ink",
            align: oneOf(o.align, ["left", "center", "right"] as const, "left", `${id}: align`), bold: o.bold === true,
          };
          geo(o, id, t);
          out.push(t);
          break;
        }
        case "shape": {
          const s: Shape = { id, type, shape: oneOf(o.shape, SHAPES, "rounded", `${id}: shape`), text: str(o.text, 2000), size };
          const c = colour(o.color, FILLS, `${id}: color`);
          if (c) s.color = c;
          const k = colour(o.stroke, INKS, `${id}: stroke`);
          if (k) s.stroke = k;
          if (o.fill !== undefined) s.fill = oneOf(o.fill, SHAPE_FILLS, "none", `${id}: fill`);
          lined(o, id, s);
          geo(o, id, s);
          out.push(s);
          break;
        }
        case "frame":
        case "group": {
          if (depth >= MAX_DEPTH) throw bad(`${id}: frames and groups nest at most ${MAX_DEPTH} deep`);
          if (o.items !== undefined && !Array.isArray(o.items)) throw bad(`${id}: items is a list`);
          const f: Container = { id, type, title: type === "frame" ? str(o.title, 200) : "", ...containerOpts(o, id), items: [] };
          const c = colour(o.color, FILLS, `${id}: color`);
          if (c) f.color = c;
          if (o.heading === "above") f.heading = "above";
          if (o.clip === true) f.clip = true;
          geo(o, id, f);
          f.items = list((o.items as unknown[] | undefined) ?? [], depth + 1, id);
          out.push(f);
          break;
        }
        case "connector": {
          const c: Connector = {
            id, type,
            from: end(o.from, id, "from"),
            to: end(o.to, id, "to"),
            route: oneOf(o.route, ["straight", "elbow"] as const, "straight", `${id}: route`),
            label: str(o.label, 200),
            arrow: oneOf(o.arrow, ["end", "start", "both", "none"] as const, "end", `${id}: arrow`),
            dashed: o.dashed === true,
            color: colour(o.color, INKS, `${id}: color`) ?? "gray",
          };
          lined(o, id, c);
          look(o, id, c);
          connectors.push(c);
          out.push(c);
          break;
        }
        case "image": {
          const file = imageFile(o.file, id);
          if (!has(file)) throw new PageError("whiteboard_file_missing", 400, `${id}: ${file}`);
          const m: ImageItem = { id, type, file, alt: str(o.alt, 300) };
          if (o.crop !== undefined) {
            const c = o.crop as [number, number, number, number];
            if (!Array.isArray(c) || c.length !== 4 || !c.every((v) => num(v) && v >= 0 && v <= 1) || c[2] - c[0] < 1e-3 || c[3] - c[1] < 1e-3) throw bad(`${id}: crop is [left, top, right, bottom], each from 0 to 1`);
            m.crop = [...c];
          }
          geo(o, id, m);
          out.push(m);
          break;
        }
        case "stroke": {
          if (!Array.isArray(o.points) || o.points.length < 2 || o.points.length > 20000) throw bad(`${id}: points is a list of 2 to 20000 [x, y] pairs`);
          const points = (o.points as unknown[]).map((p) => {
            if (!Array.isArray(p) || p.length !== 2 || !num(p[0]) || !num(p[1])) throw bad(`${id}: points are [x, y] pairs`);
            return [Math.round((p[0] as number) * 10) / 10, Math.round((p[1] as number) * 10) / 10] as [number, number];
          });
          const width = o.width === undefined ? 4 : num(o.width) && (o.width as number) >= 1 && (o.width as number) <= 60 ? (o.width as number) : NaN;
          if (Number.isNaN(width)) throw bad(`${id}: width must be a number from 1 to 60`);
          const s: Stroke = { id, type, points, color: colour(o.color, INKS, `${id}: color`) ?? "ink", width };
          if (o.dash !== undefined) s.dash = oneOf(o.dash, DASHES, "solid", `${id}: dash`);
          if (o.straight === true) s.straight = true;
          if (o.highlight === true) s.highlight = true;
          geo(o, id, s);
          delete s.w;
          delete s.h;
          out.push(s);
          break;
        }
        default:
          throw bad(`${id}: type ${JSON.stringify(type ?? null)} is not one of note, text, shape, frame, group, connector, image, stroke`);
      }
    }
    return out;
  };

  const top = containerOpts(r, "board");
  const items = list(r.items as unknown[], 0, "board");
  const lines = new Set(connectors.map((c) => c.id));
  for (const c of connectors) {
    for (const e of [c.from, c.to]) {
      if ("id" in e && (!ids.has(e.id) || lines.has(e.id))) throw new PageError("whiteboard_unknown_item", 400, `${c.id}: ${e.id}`);
    }
  }
  const board: Board = { title: str(r.title, 200).trim(), layout: top.layout ?? "column", direction: top.direction, items };
  if (top.columns) board.columns = top.columns;
  if (top.gap !== undefined) board.gap = top.gap;
  if (r.canvas === true) board.canvas = true;
  return board;
}

/** Every item of a board, depth first, frames before what they hold. */
export function* walk(items: Item[]): Generator<Item> {
  for (const it of items) {
    yield it;
    if (it.type === "frame" || it.type === "group") yield* walk(it.items);
  }
}

/** The image files a board names. */
export function imageFiles(b: Board): string[] {
  return [...new Set([...walk(b.items)].flatMap((it) => (it.type === "image" ? [it.file] : [])))];
}

/** Width and height of a PNG, GIF, JPEG, WebP or SVG from its bytes; null when unknown. */
export function imageSize(bytes: Uint8Array): { w: number; h: number } | null {
  const b = bytes;
  const u32 = (i: number) => ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0;
  const u16be = (i: number) => (b[i]! << 8) | b[i + 1]!;
  const u16le = (i: number) => b[i]! | (b[i + 1]! << 8);
  const ok = (w: number, h: number) => (w > 0 && h > 0 && w < 100000 && h < 100000 ? { w, h } : null);
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return ok(u32(16), u32(20));
  if (b.length > 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return ok(u16le(6), u16le(8));
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1]!;
      const len = u16be(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return ok(u16be(i + 7), u16be(i + 5));
      i += 2 + len;
    }
    return null;
  }
  if (b.length > 30 && String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP") {
    const kind = String.fromCharCode(...b.slice(12, 16));
    if (kind === "VP8X") return ok(1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)));
    if (kind === "VP8 ") return ok(u16le(26) & 0x3fff, u16le(28) & 0x3fff);
    if (kind === "VP8L") {
      const v = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
      return ok((v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1);
    }
    return null;
  }
  const head = new TextDecoder().decode(b.slice(0, 2000));
  const svg = /<svg\b[^>]*>/i.exec(head)?.[0];
  if (svg) {
    const attr = (n: string) => Number.parseFloat(new RegExp(`\\s${n}\\s*=\\s*["']([\\d.]+)(px)?["']`, "i").exec(svg)?.[1] ?? "");
    const w = attr("width");
    const h = attr("height");
    if (w > 0 && h > 0) return ok(Math.round(w), Math.round(h));
    const vb = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(svg);
    if (vb) return ok(Math.round(Number(vb[1])), Math.round(Number(vb[2])));
  }
  return null;
}
