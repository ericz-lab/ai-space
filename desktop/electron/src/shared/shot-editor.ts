/**
 * Quick Order's screenshot editor (docs/electron-desktop.md#quick-order): the rules of the window a
 * screenshot opens in before it becomes an order, where it can be marked up (shapes, arrows, words,
 * a mosaic, numbered steps, a crop) and then sent to the box (Send to Orders), copied or saved.
 *
 * The shapes, the edit history (undo, redo), which shape a point hits, moving one, an arrow's head,
 * a mosaic's blocks, the crop, where the window goes and how the picture fits it, the numbered
 * markers' numbers, and what the page may hand the main process. Every coordinate is in the
 * picture's own pixels, so the flattened picture is always at its natural size. Pure (no DOM, no
 * Electron); the window is src/main/shot-editor.ts, its page src/renderer/shot-editor/.
 */
import type { Platform } from "./platform.ts";
import type { Rect } from "./quick-order.ts";

export type Pt = { x: number; y: number };
export type Size = { width: number; height: number };

// ---------------------------------------------------------------- tools and styles

/** The tools, in the toolbar's order, each with its single-key shortcut (no modifier, not while typing). */
export const TOOLS = [
  { id: "select", key: "v" },
  { id: "rect", key: "r" },
  { id: "ellipse", key: "o" },
  { id: "arrow", key: "a" },
  { id: "line", key: "l" },
  { id: "pen", key: "p" },
  { id: "marker", key: "m" },
  { id: "text", key: "t" },
  { id: "mosaic", key: "b" },
  { id: "step", key: "n" },
  { id: "crop", key: "c" },
] as const;
export type Tool = (typeof TOOLS)[number]["id"];
export const DEFAULT_TOOL: Tool = "rect";

/** The tool a key picks (case-insensitive); undefined for any other key. */
export const toolForKey = (key: string): Tool | undefined => TOOLS.find((t) => t.key === key.toLowerCase())?.id;

/** The colours: red (the default), orange, yellow, green, blue, purple, black, white. */
export const COLORS = ["#ff3b30", "#ff9500", "#ffcc00", "#34c759", "#0a84ff", "#af52de", "#111111", "#ffffff"] as const;
export const DEFAULT_COLOR = COLORS[0];

/**
 * The three sizes, in CSS pixels as the picture shows at its natural size: a stroke, a marker's
 * width, words, a numbered marker's radius, a mosaic's block. Multiplied by the picture's scale
 * (its pixels per CSS pixel, 2 on a Retina display) when a shape is made.
 */
export const SIZES = {
  s: { stroke: 2, marker: 10, text: 16, step: 11, block: 8 },
  m: { stroke: 4, marker: 18, text: 22, step: 14, block: 12 },
  l: { stroke: 7, marker: 30, text: 32, step: 18, block: 18 },
} as const;
export type SizeId = keyof typeof SIZES;
export const SIZE_IDS = ["s", "m", "l"] as const satisfies readonly SizeId[];
export const DEFAULT_SIZE: SizeId = "m";

/** The marker's opacity (a highlighter: the picture shows through). */
export const MARKER_ALPHA = 0.38;

/** Words as drawn on the page and in the flattened picture: one family, one weight, this line height. */
export const TEXT_FONT_FAMILY = `-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Segoe UI", system-ui, sans-serif`;
export const TEXT_WEIGHT = 600;
export const TEXT_LINE = 1.25;
export const textFont = (px: number) => `${TEXT_WEIGHT} ${px}px ${TEXT_FONT_FAMILY}`;

// ---------------------------------------------------------------- shapes

type Base = { id: number; color: string };
export type Shape =
  | (Base & { kind: "rect" | "ellipse" | "arrow" | "line"; a: Pt; b: Pt; width: number })
  | (Base & { kind: "pen" | "marker"; points: Pt[]; width: number })
  | (Base & { kind: "text"; at: Pt; text: string; size: number; box: Size })
  | (Base & { kind: "mosaic"; a: Pt; b: Pt; block: number })
  | (Base & { kind: "step"; at: Pt; radius: number });
/** A shape before the history gave it an id. */
export type NewShape = Shape extends infer S ? (S extends Shape ? Omit<S, "id"> : never) : never;

/** The two corners as a rectangle (any drag direction). */
export function normRect(a: Pt, b: Pt): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
}

/** With Shift held: a square for a rectangle, an ellipse, a mosaic or a crop; a line or an arrow at a multiple of 45°. */
export function constrain(tool: Tool, a: Pt, b: Pt): Pt {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (tool === "line" || tool === "arrow") {
    const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    const len = Math.hypot(dx, dy);
    return { x: a.x + Math.round(Math.cos(angle) * len), y: a.y + Math.round(Math.sin(angle) * len) };
  }
  const side = Math.max(Math.abs(dx), Math.abs(dy));
  return { x: a.x + Math.sign(dx || 1) * side, y: a.y + Math.sign(dy || 1) * side };
}

/** A shape too small to keep (a click with a drawing tool): under 3 picture pixels each way, or one point. */
export function tiny(s: NewShape | Shape): boolean {
  switch (s.kind) {
    case "rect":
    case "ellipse":
    case "mosaic":
      return Math.abs(s.b.x - s.a.x) < 3 || Math.abs(s.b.y - s.a.y) < 3;
    case "arrow":
    case "line":
      return Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y) < 3;
    case "pen":
    case "marker":
      return s.points.length < 2;
    case "text":
      return !s.text.trim();
    case "step":
      return false;
  }
}

/** The rectangle a shape covers, its stroke included. */
export function shapeBounds(s: Shape): Rect {
  switch (s.kind) {
    case "rect":
    case "ellipse":
    case "arrow":
    case "line":
      return grow(normRect(s.a, s.b), s.kind === "arrow" ? s.width * 3 + 6 : s.width / 2);
    case "mosaic":
      return normRect(s.a, s.b);
    case "pen":
    case "marker": {
      const xs = s.points.map((p) => p.x);
      const ys = s.points.map((p) => p.y);
      return grow({ x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) }, s.width / 2);
    }
    case "text":
      return { x: s.at.x, y: s.at.y, width: s.box.width, height: s.box.height };
    case "step":
      return { x: s.at.x - s.radius, y: s.at.y - s.radius, width: s.radius * 2, height: s.radius * 2 };
  }
}

const grow = (r: Rect, by: number): Rect => ({ x: r.x - by, y: r.y - by, width: r.width + by * 2, height: r.height + by * 2 });
const inside = (p: Pt, r: Rect) => p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;

/** The distance from a point to a segment. */
export function segmentDistance(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/**
 * Whether a point hits a shape, within `tolerance` picture pixels: an outline (a rectangle, an
 * ellipse) only near its stroke, a line or a stroke near its path, words, a mosaic and a numbered
 * marker anywhere inside.
 */
export function hits(s: Shape, p: Pt, tolerance: number): boolean {
  switch (s.kind) {
    case "rect": {
      const r = normRect(s.a, s.b);
      const reach = s.width / 2 + tolerance;
      if (!inside(p, grow(r, reach))) return false;
      return !inside(p, grow(r, -reach)) || r.width <= reach * 2 || r.height <= reach * 2;
    }
    case "ellipse": {
      const r = normRect(s.a, s.b);
      const rx = r.width / 2;
      const ry = r.height / 2;
      const reach = s.width / 2 + tolerance;
      if (rx < 1 || ry < 1) return segmentDistance(p, s.a, s.b) <= reach;
      const nx = (p.x - (r.x + rx)) / rx;
      const ny = (p.y - (r.y + ry)) / ry;
      return Math.abs(Math.hypot(nx, ny) - 1) * Math.min(rx, ry) <= reach;
    }
    case "arrow":
    case "line":
      return segmentDistance(p, s.a, s.b) <= s.width / 2 + tolerance + (s.kind === "arrow" ? s.width : 0);
    case "pen":
    case "marker": {
      const reach = s.width / 2 + tolerance;
      const [first, ...rest] = s.points;
      if (!first) return false;
      let prev = first;
      if (!rest.length) return Math.hypot(p.x - first.x, p.y - first.y) <= reach;
      for (const q of rest) {
        if (segmentDistance(p, prev, q) <= reach) return true;
        prev = q;
      }
      return false;
    }
    case "text":
    case "mosaic":
      return inside(p, grow(shapeBounds(s), tolerance));
    case "step":
      return Math.hypot(p.x - s.at.x, p.y - s.at.y) <= s.radius + tolerance;
  }
}

/** The topmost shape a point hits (the last drawn), if any. */
export function hitTest(shapes: readonly Shape[], p: Pt, tolerance: number): Shape | undefined {
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = shapes[i];
    if (s && hits(s, p, tolerance)) return s;
  }
  return undefined;
}

/** A shape moved by (dx, dy). */
export function moveShape<S extends Shape | NewShape>(s: S, dx: number, dy: number): S {
  const m = (p: Pt) => ({ x: p.x + dx, y: p.y + dy });
  switch (s.kind) {
    case "rect":
    case "ellipse":
    case "arrow":
    case "line":
    case "mosaic":
      return { ...s, a: m(s.a), b: m(s.b) };
    case "pen":
    case "marker":
      return { ...s, points: s.points.map(m) };
    case "text":
    case "step":
      return { ...s, at: m(s.at) };
  }
}

/**
 * An arrow's head at `b`: a filled triangle about three strokes long (never more than 60 % of a short
 * arrow), 25° each side, and where the shaft stops inside it so its round cap does not show past the tip.
 */
export function arrowHead(a: Pt, b: Pt, width: number): { tip: Pt; left: Pt; right: Pt; neck: Pt } {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  const head = Math.min(width * 3 + 8, len * 0.6);
  const angle = Math.atan2(b.y - a.y, b.x - a.x);
  const spread = (25 * Math.PI) / 180;
  const at = (d: number, by: number) => ({ x: b.x - Math.cos(angle + by) * d, y: b.y - Math.sin(angle + by) * d });
  const side = head / Math.cos(spread);
  return { tip: b, left: at(side, spread), right: at(side, -spread), neck: at(head * 0.7, 0) };
}

/**
 * A mosaic's grid: the dragged rectangle widened to whole blocks on a grid that starts at the
 * picture's corner (so two mosaics side by side line up), kept on the picture; its columns and rows.
 * Null when nothing of it is on the picture.
 */
export function mosaicGrid(a: Pt, b: Pt, block: number, picture: Size): (Rect & { cols: number; rows: number }) | null {
  const r = normRect(a, b);
  const bk = Math.max(2, Math.round(block));
  const x0 = Math.max(0, Math.floor(r.x / bk) * bk);
  const y0 = Math.max(0, Math.floor(r.y / bk) * bk);
  const x1 = Math.min(picture.width, Math.ceil((r.x + r.width) / bk) * bk);
  const y1 = Math.min(picture.height, Math.ceil((r.y + r.height) / bk) * bk);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0, cols: Math.ceil((x1 - x0) / bk), rows: Math.ceil((y1 - y0) / bk) };
}

/** The numbered markers' numbers: 1, 2, 3… in the order they were placed; removing one renumbers the rest. */
export function stepNumbers(shapes: readonly Shape[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const s of shapes) if (s.kind === "step") out.set(s.id, out.size + 1);
  return out;
}

/** The number the next marker shows. */
export const nextStep = (shapes: readonly Shape[]) => stepNumbers(shapes).size + 1;

/** Whether a number on a marker of this colour is drawn dark (on yellow and white) rather than white. */
export const darkOn = (color: string) => color === "#ffcc00" || color === "#ffffff";

// ---------------------------------------------------------------- the crop

/** A crop dragged on the picture: within the picture and within the crop already made; null when under 8 px either way. */
export function cropOf(a: Pt, b: Pt, picture: Size, current: Rect | null): Rect | null {
  const r = normRect(a, b);
  const frame = current ?? { x: 0, y: 0, ...picture };
  const x0 = Math.round(Math.max(r.x, frame.x));
  const y0 = Math.round(Math.max(r.y, frame.y));
  const x1 = Math.round(Math.min(r.x + r.width, frame.x + frame.width));
  const y1 = Math.round(Math.min(r.y + r.height, frame.y + frame.height));
  if (x1 - x0 < 8 || y1 - y0 < 8) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** The part of the picture on show and in the output: the crop, or all of it. */
export const visibleRect = (picture: Size, crop: Rect | null): Rect => crop ?? { x: 0, y: 0, width: picture.width, height: picture.height };

// ---------------------------------------------------------------- the history

/** What is drawn: the shapes in order, the crop, and the next shape's id. */
export type Doc = { shapes: Shape[]; crop: Rect | null; next: number };
export type History = { past: Doc[]; doc: Doc; future: Doc[] };
export type Edit =
  | { type: "add"; shape: NewShape }
  | { type: "replace"; shape: Shape }
  | { type: "remove"; id: number }
  | { type: "move"; id: number; dx: number; dy: number }
  | { type: "crop"; rect: Rect | null }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "reset"; doc?: Doc };

/** How many steps Undo goes back. */
export const HISTORY_LIMIT = 200;

export const emptyDoc = (): Doc => ({ shapes: [], crop: null, next: 1 });
export const emptyHistory = (): History => ({ past: [], doc: emptyDoc(), future: [] });

const commit = (h: History, doc: Doc): History => ({ past: [...h.past, h.doc].slice(-HISTORY_LIMIT), doc, future: [] });

/**
 * The history after an edit. Each change is one step of Undo (a drag that moved a shape is one move);
 * a change that changes nothing (a move by 0, a missing id, the same crop) leaves the history as it was.
 */
export function edit(h: History, e: Edit): History {
  const { doc } = h;
  switch (e.type) {
    case "add":
      return commit(h, { ...doc, shapes: [...doc.shapes, { ...e.shape, id: doc.next } as Shape], next: doc.next + 1 });
    case "replace": {
      const i = doc.shapes.findIndex((s) => s.id === e.shape.id);
      if (i < 0) return h;
      return commit(h, { ...doc, shapes: doc.shapes.map((s) => (s.id === e.shape.id ? e.shape : s)) });
    }
    case "remove":
      if (!doc.shapes.some((s) => s.id === e.id)) return h;
      return commit(h, { ...doc, shapes: doc.shapes.filter((s) => s.id !== e.id) });
    case "move":
      if ((!e.dx && !e.dy) || !doc.shapes.some((s) => s.id === e.id)) return h;
      return commit(h, { ...doc, shapes: doc.shapes.map((s) => (s.id === e.id ? moveShape(s, e.dx, e.dy) : s)) });
    case "crop":
      if (JSON.stringify(e.rect) === JSON.stringify(doc.crop)) return h;
      return commit(h, { ...doc, crop: e.rect });
    case "undo": {
      const prev = h.past[h.past.length - 1];
      return prev ? { past: h.past.slice(0, -1), doc: prev, future: [doc, ...h.future] } : h;
    }
    case "redo": {
      const [next, ...rest] = h.future;
      return next ? { past: [...h.past, doc], doc: next, future: rest } : h;
    }
    case "reset":
      return { past: [], doc: e.doc ?? emptyDoc(), future: [] };
  }
}

// ---------------------------------------------------------------- the window

/** The window: at least 640 × 420 CSS px so the toolbar fits; at most 90 % of the work area; the toolbar's height; the margin around the picture. */
export const EDITOR = { minWidth: 640, minHeight: 420, share: 0.9, toolbar: 96, pad: 14 } as const;

/**
 * Where the editor opens (screen coordinates): the picture at its natural size (its pixels ÷ its
 * scale) with the toolbar and a margin, within 90 % of the work area under the pointer and at least
 * the minimum (never more than the work area itself), centred on it.
 */
export function placeEditor(o: { picture: Size; scale: number; work: Rect }): Rect {
  const { work } = o;
  const scale = o.scale > 0 && Number.isFinite(o.scale) ? o.scale : 1;
  const want = { width: o.picture.width / scale + EDITOR.pad * 2, height: o.picture.height / scale + EDITOR.pad * 2 + EDITOR.toolbar };
  const fit = (v: number, min: number, room: number) => Math.round(Math.min(Math.max(Math.min(v, room * EDITOR.share), min), room));
  const width = fit(want.width, EDITOR.minWidth, work.width);
  const height = fit(want.height, EDITOR.minHeight, work.height);
  return { x: Math.round(work.x + (work.width - width) / 2), y: Math.round(work.y + (work.height - height) / 2), width, height };
}

/**
 * The picture's on-screen size in its stage: CSS px per picture pixel, never larger than its
 * natural size (1 ÷ its scale), smaller when the stage is.
 */
export function fitScale(stage: Size, shown: Size, scale: number): number {
  if (shown.width <= 0 || shown.height <= 0) return 1;
  const natural = 1 / (scale > 0 && Number.isFinite(scale) ? scale : 1);
  return Math.max(0.01, Math.min(natural, stage.width / shown.width, stage.height / shown.height));
}

/** The default file name for Save: "Screenshot 2026-12-09 at 14.03.22.png" (截屏 2026-12-09 14.03.22.png), local time. */
export function shotFileName(d: Date, lang: "en" | "zh"): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const time = `${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`;
  return lang === "zh" ? `截屏 ${date} ${time}.png` : `Screenshot ${date} at ${time}.png`;
}

// ---------------------------------------------------------------- the page

/** The largest flattened picture the page may hand over (a PNG). */
export const MAX_FLAT = 40 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** What the page hands the main process for Send to Orders, Copy and Save: a PNG, at most `MAX_FLAT` bytes. */
export function isFlatPng(v: unknown): v is Uint8Array {
  if (!(v instanceof Uint8Array) || v.length <= PNG_SIGNATURE.length || v.length > MAX_FLAT) return false;
  return PNG_SIGNATURE.every((b, i) => v[i] === b);
}

/** The picture to edit (main → page), once per session: its bytes, their type, its pixels and its scale. */
export type EditorPicture = { session: number; data: Uint8Array; type: "image/png" | "image/jpeg"; width: number; height: number; scale: number };

/** What the page draws around the picture (main → page), sent again on a change of theme or language. */
export type ShotEditorView = {
  /** A new picture, a new history; the same number keeps the marks (Edit from the box). */
  session: number;
  /** Changes each time the window is shown: the page takes the keyboard and is ready for another action. */
  focus: number;
  lang: "en" | "zh";
  dark: boolean;
  platform: Platform;
  /** A developer screenshot: a few marks placed on the picture to show the look. */
  sample?: boolean;
};

/** `window.shotEditor`, the editor's bridge (src/preload/shot-editor.ts). */
export type ShotEditorBridge = {
  onView(fn: (v: ShotEditorView) => void): void;
  onPicture(fn: (p: EditorPicture | null) => void): void;
  /** Send to Orders: the flattened PNG becomes the box's picture. */
  send(png: Uint8Array): void;
  /** The flattened PNG to the clipboard; the editor closes as Cancel does. */
  copy(png: Uint8Array): void;
  /** The flattened PNG to a file the person picks; the editor closes unless the dialog was cancelled. */
  save(png: Uint8Array): void;
  /** Esc or ×: back to the box as it was, or nothing at all. */
  cancel(): void;
};

/** The editor's channels (ipcMain side: src/main/shot-editor.ts). */
export const SE = {
  view: "shot-editor:view",
  picture: "shot-editor:picture",
  send: "shot-editor:send",
  copy: "shot-editor:copy",
  save: "shot-editor:save",
  cancel: "shot-editor:cancel",
} as const;
