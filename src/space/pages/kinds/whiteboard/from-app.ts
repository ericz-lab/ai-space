/**
 * A board of the Whiteboard app (the Rust one, id `whiteboard`) as a `board.json` placed by hand
 * (format.ts, `canvas`). Its document is a flat list of shapes in drawing order, on absolute places;
 * here a frame holds its items and they are placed in it.
 */
import { array, boolean, decode, number, object, optional, string } from "../../../decode.ts";
import type { Ink, ShapeKind } from "./format.ts";
import { textWidth } from "./layout.ts";

const POINT = object({ x: number, y: number });
const RECT = object({ min: POINT, max: POINT });
const END = object({ point: POINT, bind: optional(string) });
const SHAPE = object({
  id: string, type: string,
  style: optional(object({ color: optional(string), fill: optional(string), size: optional(string), dash: optional(string), opacity: optional(number) })),
  rotation: optional(number), flip_x: optional(boolean), flip_y: optional(boolean), locked: optional(boolean), group: optional(string), frame: optional(string),
  geo: optional(string), rect: optional(RECT), label: optional(string), text: optional(string), name: optional(string),
  points: optional(array(POINT)), start: optional(END), end: optional(END), asset: optional(string),
  crop: optional(object({ x0: number, y0: number, x1: number, y1: number })),
});
const DOCUMENT = object({ format: number, shapes: array(SHAPE) });

const INK: Record<string, Ink> = {
  black: "ink", ink: "ink", grey: "gray", light_violet: "light-violet", violet: "violet", blue: "blue", light_blue: "light-blue", yellow: "yellow",
  orange: "orange", green: "green", light_green: "light-green", light_red: "light-red", red: "red", white: "white",
};
/** A sticky note's paper, the nearest of the board's own. */
const PAPER: Record<string, string> = {
  black: "yellow", ink: "yellow", grey: "gray", light_violet: "purple", violet: "purple", blue: "blue", light_blue: "blue", yellow: "yellow",
  orange: "orange", green: "green", light_green: "green", light_red: "pink", red: "pink", white: "white",
};
const FILL: Record<string, string> = { none: "none", semi: "paper", solid: "tint", pattern: "hatch", fill: "solid" };
const GEO: Record<string, ShapeKind> = { oval: "pill", rhombus2: "rhombus-left", x_box: "x-box", check_box: "check-box", arrow_right: "arrow-right", arrow_left: "arrow-left", arrow_up: "arrow-up", arrow_down: "arrow-down" };
/** Per named size: a line's width, a highlighter's, and the font of a text, a label and an arrow's words. */
const SIZE: Record<string, { line: number; marker: number; text: number; label: number; arrow: number }> = {
  s: { line: 2, marker: 20.16, text: 18, label: 18, arrow: 18 },
  m: { line: 3.5, marker: 26.88, text: 24, label: 22, arrow: 20 },
  l: { line: 5, marker: 40.32, text: 36, label: 26, arrow: 24 },
  xl: { line: 10, marker: 49.28, text: 44, label: 32, arrow: 28 },
};

type ArrowEnd = ReturnType<typeof END> | undefined;
type Out = Record<string, unknown> & { items?: Out[] };
const r1 = (v: number) => Math.round(v * 10) / 10;

/** `image` gives the page's file for a stored picture; null leaves the picture out. Returns what was left out too. */
export function fromApp(json: string, title: string, image: (asset: string) => string | null): { board: Out; left: string[] } {
  const doc = decode(json, DOCUMENT, "whiteboard document");
  if (doc.format !== 1) throw new Error(`document format ${doc.format}; this import reads 1`);
  const frames = new Map<string, { out: Out; x: number; y: number }>();
  const left: string[] = [];
  // A frame's place is needed before what it holds, whichever comes first in the list.
  for (const s of doc.shapes) {
    if (s.type !== "frame" || !s.rect) continue;
    frames.set(s.id, { out: { id: s.id, type: "frame", title: s.name ?? "", heading: "above", clip: true, items: [] }, x: Math.round(s.rect.min.x), y: Math.round(s.rect.min.y) });
  }
  const top: Out[] = [];
  const written = new Set<string>();
  const arrows: { out: Out; start: ArrowEnd; end: ArrowEnd }[] = [];
  for (const s of doc.shapes) {
    const st = s.style ?? {};
    const size = SIZE[st.size ?? "m"] ?? SIZE.m!;
    const color = INK[st.color ?? "black"] ?? "ink";
    const dash = st.dash ?? "draw";
    const home = s.frame && s.frame !== s.id ? frames.get(s.frame) : undefined;
    const [ox, oy] = home ? [home.x, home.y] : [0, 0];
    const look: Out = {
      ...(st.opacity !== undefined && st.opacity < 100 ? { opacity: Math.max(10, st.opacity) } : {}),
      ...(s.locked ? { locked: true } : {}),
      ...(s.group ? { group: s.group.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 40) } : {}),
    };
    const box: Out = s.rect
      ? {
          x: Math.round(s.rect.min.x - ox), y: Math.round(s.rect.min.y - oy),
          w: Math.max(1, Math.round(s.rect.max.x - s.rect.min.x)), h: Math.max(1, Math.round(s.rect.max.y - s.rect.min.y)),
          ...(s.rotation ? { rotation: Math.round(((((s.rotation * 180) / Math.PI) % 360) + Number.EPSILON) * 100) / 100 } : {}),
          ...(s.flip_x ? { flipX: true } : {}), ...(s.flip_y ? { flipY: true } : {}),
        }
      : {};
    let out: Out | null = null;
    switch (s.type) {
      case "geo":
        out = { id: s.id, type: "shape", shape: GEO[s.geo ?? "rect"] ?? s.geo ?? "rect", text: s.label ?? "", stroke: color, fill: FILL[st.fill ?? "none"] ?? "none", line: size.line, dash, px: size.label, ...box, ...look };
        break;
      case "note":
        out = { id: s.id, type: "note", text: s.text ?? "", color: PAPER[st.color ?? "black"] ?? "yellow", px: size.label, center: true, ...box, ...look };
        break;
      case "text": {
        // The app never wraps a text: its box is as wide as its longest line here too.
        const text = s.text ?? "";
        const w = Math.ceil(Math.max(...text.split("\n").map((l) => textWidth(l, size.text))) + 2);
        out = { id: s.id, type: "text", text, color, px: size.text, ...box, w: Math.max(Number(box.w), w), ...look };
        break;
      }
      case "line": case "pen": case "highlight": {
        const pts = s.points ?? [];
        if (!pts.length) break;
        const x = Math.round(Math.min(...pts.map((p) => p.x)));
        const y = Math.round(Math.min(...pts.map((p) => p.y)));
        const points = pts.map((p) => [r1(p.x - x), r1(p.y - y)]);
        // A dot: the format wants two points.
        if (points.length === 1) points.push([points[0]![0]! + 0.1, points[0]![1]!]);
        out = {
          id: s.id, type: "stroke", x: x - ox, y: y - oy, points, color,
          width: s.type === "highlight" ? size.marker : s.type === "pen" ? size.line + 1 : size.line,
          ...(s.type === "line" ? { straight: true, dash } : s.type === "highlight" ? { highlight: true } : dash === "draw" ? {} : { dash }), ...look,
        };
        if (s.type === "highlight" && color === "ink") out.color = "yellow";
        break;
      }
      case "arrow": {
        // Its ends are written after the loop.
        out = { id: s.id, type: "connector", from: [0, 0], to: [0, 0], label: s.label ?? "", color, line: size.line, dash, px: size.arrow, ...look };
        arrows.push({ out, start: s.start, end: s.end });
        break;
      }
      case "frame": {
        const f = frames.get(s.id);
        if (f) out = Object.assign(f.out, box, look);
        break;
      }
      case "image": {
        const file = s.asset ? image(s.asset) : null;
        if (file) out = { id: s.id, type: "image", file, ...(s.crop ? { crop: [s.crop.x0, s.crop.y0, s.crop.x1, s.crop.y1] } : {}), ...box, ...look };
        break;
      }
    }
    if (!out) left.push(`${s.type} ${s.id}`);
    else {
      written.add(s.id);
      (home ? home.out.items! : top).push(out);
    }
  }
  // An end on an item that was left out (a picture whose file is gone) stays at its point: a name no item has fails the whole board.
  const end = (e: ArrowEnd) => (e?.bind && written.has(e.bind) ? e.bind : [r1(e?.point.x ?? 0), r1(e?.point.y ?? 0)]);
  for (const a of arrows) Object.assign(a.out, { from: end(a.start), to: end(a.end) });
  return { board: { title, canvas: true, items: top }, left };
}
