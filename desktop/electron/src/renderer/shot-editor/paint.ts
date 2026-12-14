/**
 * The screenshot editor's one paint function (src/renderer/shot-editor/index.tsx): the picture and
 * its marks on a canvas-2D context, used for the view on the page (scaled to the canvas, with the
 * selection, the crop being dragged) and for the flattened picture at its natural size (scale 1,
 * nothing but the marks), so what is sent is what was shown. Coordinates are the picture's pixels
 * (src/shared/shot-editor.ts).
 */
import type { Rect } from "../../shared/quick-order.ts";
import { arrowHead, darkOn, MARKER_ALPHA, mosaicGrid, type Pt, type Shape, type Size, shapeBounds, stepNumbers, TEXT_LINE, textFont } from "../../shared/shot-editor.ts";

export type PaintInput = {
  picture: CanvasImageSource;
  size: Size;
  shapes: readonly Shape[];
  /** The part of the picture drawn (the crop, or all of it). */
  view: Rect;
  /** Canvas pixels per picture pixel. */
  scale: number;
  /** A shape being dragged out, drawn last (not yet in the history). */
  draft?: Shape | null;
  /** Words being typed over this shape: not drawn under the field. */
  hide?: number | null;
  /** On the page only: the selected shape's outline, a crop being dragged. */
  selected?: number | null;
  crop?: Rect | null;
};

/** Paints the whole canvas. */
export function paint(ctx: CanvasRenderingContext2D, o: PaintInput): void {
  const { canvas } = ctx;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(o.scale, 0, 0, o.scale, -o.view.x * o.scale, -o.view.y * o.scale);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(o.picture, 0, 0, o.size.width, o.size.height);
  const all = o.draft ? [...o.shapes, o.draft] : o.shapes;
  const numbers = stepNumbers(all);
  for (const s of all) if (s.id !== o.hide) drawShape(ctx, s, o, numbers.get(s.id) ?? 0);
  const sel = o.selected != null ? o.shapes.find((s) => s.id === o.selected) : undefined;
  if (sel) outline(ctx, shapeBounds(sel), o.scale);
  if (o.crop) cropShade(ctx, o.crop, o.view, o.scale);
  ctx.restore();
}

function drawShape(ctx: CanvasRenderingContext2D, s: Shape, o: PaintInput, n: number): void {
  ctx.save();
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  switch (s.kind) {
    case "rect": {
      ctx.lineWidth = s.width;
      const x = Math.min(s.a.x, s.b.x);
      const y = Math.min(s.a.y, s.b.y);
      ctx.strokeRect(x, y, Math.abs(s.b.x - s.a.x), Math.abs(s.b.y - s.a.y));
      break;
    }
    case "ellipse": {
      ctx.lineWidth = s.width;
      ctx.beginPath();
      ctx.ellipse((s.a.x + s.b.x) / 2, (s.a.y + s.b.y) / 2, Math.abs(s.b.x - s.a.x) / 2, Math.abs(s.b.y - s.a.y) / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }
    case "line":
      ctx.lineWidth = s.width;
      ctx.beginPath();
      ctx.moveTo(s.a.x, s.a.y);
      ctx.lineTo(s.b.x, s.b.y);
      ctx.stroke();
      break;
    case "arrow": {
      const h = arrowHead(s.a, s.b, s.width);
      ctx.lineWidth = s.width;
      ctx.beginPath();
      ctx.moveTo(s.a.x, s.a.y);
      ctx.lineTo(h.neck.x, h.neck.y);
      ctx.stroke();
      ctx.lineWidth = Math.max(1, s.width / 2);
      ctx.beginPath();
      ctx.moveTo(h.tip.x, h.tip.y);
      ctx.lineTo(h.left.x, h.left.y);
      ctx.lineTo(h.right.x, h.right.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      break;
    }
    case "pen":
    case "marker":
      ctx.lineWidth = s.width;
      if (s.kind === "marker") ctx.globalAlpha = MARKER_ALPHA;
      strokePath(ctx, s.points);
      break;
    case "text": {
      ctx.font = textFont(s.size);
      ctx.textBaseline = "alphabetic";
      // The baseline where a CSS line box of this height puts it (the field the words were typed in).
      const m = ctx.measureText("Hg");
      const ascent = m.fontBoundingBoxAscent;
      const descent = m.fontBoundingBoxDescent;
      const line = s.size * TEXT_LINE;
      s.text.split("\n").forEach((l, i) => ctx.fillText(l, s.at.x, s.at.y + i * line + (line - ascent - descent) / 2 + ascent));
      break;
    }
    case "mosaic":
      mosaic(ctx, s.a, s.b, s.block, o);
      break;
    case "step": {
      const r = s.radius;
      ctx.beginPath();
      ctx.arc(s.at.x, s.at.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = Math.max(1, r * 0.14);
      ctx.strokeStyle = darkOn(s.color) ? "rgba(0,0,0,0.35)" : "#ffffff";
      ctx.stroke();
      ctx.fillStyle = darkOn(s.color) ? "#111111" : "#ffffff";
      ctx.font = `700 ${Math.round(r * (n > 9 ? 0.95 : 1.15))}px ${"-apple-system, BlinkMacSystemFont, \"Segoe UI\", system-ui, sans-serif"}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(n), s.at.x, s.at.y + r * 0.05);
      break;
    }
  }
  ctx.restore();
}

/** A freehand stroke, smoothed through the midpoints of its points. */
function strokePath(ctx: CanvasRenderingContext2D, pts: readonly Pt[]): void {
  const [first, ...rest] = pts;
  if (!first) return;
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  if (!rest.length) ctx.lineTo(first.x + 0.01, first.y);
  let prev = first;
  for (const p of rest) {
    ctx.quadraticCurveTo(prev.x, prev.y, (prev.x + p.x) / 2, (prev.y + p.y) / 2);
    prev = p;
  }
  ctx.lineTo(prev.x, prev.y);
  ctx.stroke();
}

let tiny: HTMLCanvasElement | null = null;

/** The picture under a rectangle in blocks: shrunk to one pixel a block (averaged), drawn back unsmoothed. */
function mosaic(ctx: CanvasRenderingContext2D, a: Pt, b: Pt, block: number, o: PaintInput): void {
  const g = mosaicGrid(a, b, block, o.size);
  if (!g) return;
  tiny ??= document.createElement("canvas");
  tiny.width = g.cols;
  tiny.height = g.rows;
  const t = tiny.getContext("2d");
  if (!t) return;
  t.imageSmoothingEnabled = true;
  t.imageSmoothingQuality = "high";
  t.drawImage(o.picture, g.x, g.y, g.width, g.height, 0, 0, g.cols, g.rows);
  const bk = Math.max(2, Math.round(block));
  ctx.beginPath();
  ctx.rect(g.x, g.y, g.width, g.height);
  ctx.clip();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(tiny, 0, 0, g.cols, g.rows, g.x, g.y, g.cols * bk, g.rows * bk);
}

/** The selection: a dashed frame a little outside the shape, white under the accent so it shows on any picture. */
function outline(ctx: CanvasRenderingContext2D, r: Rect, scale: number): void {
  const px = 1 / scale;
  const pad = 4 * px;
  ctx.save();
  ctx.lineWidth = 1.5 * px;
  ctx.setLineDash([]);
  ctx.strokeStyle = "rgba(255,255,255,0.9)";
  ctx.strokeRect(r.x - pad, r.y - pad, r.width + pad * 2, r.height + pad * 2);
  ctx.setLineDash([5 * px, 4 * px]);
  ctx.strokeStyle = "#0a84ff";
  ctx.strokeRect(r.x - pad, r.y - pad, r.width + pad * 2, r.height + pad * 2);
  ctx.restore();
}

/** A crop being dragged: everything outside it dimmed, its edge marked. */
function cropShade(ctx: CanvasRenderingContext2D, r: Rect, view: Rect, scale: number): void {
  const px = 1 / scale;
  ctx.save();
  ctx.beginPath();
  ctx.rect(view.x, view.y, view.width, view.height);
  ctx.rect(r.x, r.y, r.width, r.height);
  ctx.fillStyle = "rgba(0,0,0,0.5)";
  ctx.fill("evenodd");
  ctx.lineWidth = 1.5 * px;
  ctx.strokeStyle = "#ffffff";
  ctx.setLineDash([6 * px, 4 * px]);
  ctx.strokeRect(r.x, r.y, r.width, r.height);
  ctx.restore();
}
