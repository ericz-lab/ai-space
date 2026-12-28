/**
 * Outlines of the shapes that are more than a box: closed polygons in board units, the marks some
 * carry inside (a cross, a tick), and the wobble of a hand-drawn line. The drawing (svg.ts), the
 * place where a connector meets a shape (layout.ts) and the editor's hit tests use the same ones.
 * Ported from the Rust whiteboard app (`board-core`: outline.rs, sketch.rs).
 */
import type { ShapeKind } from "./format.ts";
import type { Box, Pt } from "./layout.ts";

const CURVY: ReadonlySet<ShapeKind> = new Set(["ellipse", "pill", "cloud", "heart"]);
/** The outline is a curve: it wobbles smoothly and its corners are never rounded. */
export const curvy = (s: ShapeKind) => CURVY.has(s);

const ellipse = (b: Box, n: number): Pt[] =>
  Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2;
    return [b.x + b.w / 2 + (Math.cos(a) * b.w) / 2, b.y + b.h / 2 + (Math.sin(a) * b.h) / 2];
  });

/** Scales points so the box around them is exactly `b`. */
function fit(raw: Pt[], b: Box): Pt[] {
  const xs = raw.map((p) => p[0]);
  const ys = raw.map((p) => p[1]);
  const [lx, ly] = [Math.min(...xs), Math.min(...ys)];
  const sw = Math.max(Math.max(...xs) - lx, 1e-6);
  const sh = Math.max(Math.max(...ys) - ly, 1e-6);
  return raw.map(([x, y]) => [b.x + ((x - lx) / sw) * b.w, b.y + ((y - ly) / sh) * b.h]);
}

function regular(b: Box, n: number, start: number): Pt[] {
  return fit(Array.from({ length: n }, (_, i): Pt => [Math.cos(start + (i * Math.PI * 2) / n), Math.sin(start + (i * Math.PI * 2) / n)]), b);
}

function stadium(b: Box): Pt[] {
  const r = Math.min(b.w, b.h) / 2;
  const wide = b.w >= b.h;
  const c1: Pt = wide ? [b.x + b.w - r, b.y + r] : [b.x + r, b.y + r];
  const c2: Pt = wide ? [b.x + r, b.y + r] : [b.x + r, b.y + b.h - r];
  const from = wide ? -Math.PI / 2 : Math.PI;
  const arc = (c: Pt, a0: number): Pt[] => Array.from({ length: 17 }, (_, i) => [c[0] + r * Math.cos(a0 + (Math.PI * i) / 16), c[1] + r * Math.sin(a0 + (Math.PI * i) / 16)]);
  return [...arc(c1, from), ...arc(c2, from + Math.PI)];
}

function cloud(b: Box): Pt[] {
  const inset: Box = { x: b.x + b.w * 0.12, y: b.y + b.h * 0.16, w: b.w * 0.76, h: b.h * 0.68 };
  const bumps = Math.max(6, Math.min(16, Math.round((Math.PI * (inset.w + inset.h)) / 2 / 70)));
  const base = ellipse(inset, bumps);
  const [cx, cy] = [inset.x + inset.w / 2, inset.y + inset.h / 2];
  const raw: Pt[] = [];
  base.forEach((p, i) => {
    const q = base[(i + 1) % bumps]!;
    const m: Pt = [(p[0] + q[0]) / 2 - cx, (p[1] + q[1]) / 2 - cy];
    const len = Math.hypot(...m) || 1;
    const half = Math.hypot(q[0] - p[0], q[1] - p[1]) / 2;
    for (let s = 0; s < 10; s++) {
      const t = s / 10;
      const out = Math.sin(t * Math.PI) * half * 0.9;
      raw.push([p[0] + (q[0] - p[0]) * t + (m[0] / len) * out, p[1] + (q[1] - p[1]) * t + (m[1] / len) * out]);
    }
  });
  return fit(raw, b);
}

function heart(b: Box): Pt[] {
  // Half a step off, so neither cusp is a vertex: its near-zero angle would draw a spike.
  return fit(Array.from({ length: 72 }, (_, i): Pt => {
    const t = ((i + 0.5) / 72) * Math.PI * 2;
    return [16 * Math.sin(t) ** 3, -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t))];
  }), b);
}

function blockArrow(s: ShapeKind, b: Box): Pt[] {
  const upright = s === "arrow-up" || s === "arrow-down";
  const [len, thick] = upright ? [b.h, b.w] : [b.w, b.h];
  const head = Math.min(Math.min(len, thick) * 0.38, len) / Math.max(len, 1e-3);
  const unit: Pt[] = [[0, 0.16], [1 - head, 0.16], [1 - head, 0], [1, 0.5], [1 - head, 1], [1 - head, 0.84], [0, 0.84]];
  return unit.map(([u, v]) => {
    const [x, y] = s === "arrow-left" ? [1 - u, v] : s === "arrow-down" ? [v, u] : s === "arrow-up" ? [v, 1 - u] : [u, v];
    return [b.x + x * b.w, b.y + y * b.h];
  });
}

/** A shape's closed outline in its box, before flips and rotation. */
export function outline(s: ShapeKind, b: Box): Pt[] {
  const at = (...uv: Pt[]): Pt[] => uv.map(([u, v]) => [b.x + u * b.w, b.y + v * b.h]);
  const lean = Math.min(Math.min(b.w, b.h) * 0.38, b.w / 2) / Math.max(b.w, 1e-3);
  switch (s) {
    case "ellipse": return ellipse(b, 64);
    case "pill": return stadium(b);
    case "triangle": return at([0.5, 0], [1, 1], [0, 1]);
    case "diamond": return at([0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]);
    case "pentagon": return regular(b, 5, -Math.PI / 2);
    case "hexagon": return at([0, 0.5], [0.25, 0], [0.75, 0], [1, 0.5], [0.75, 1], [0.25, 1]);
    case "octagon": return regular(b, 8, -Math.PI / 2 + Math.PI / 8);
    case "star": {
      // The five tips touch the box: a regular star is 1 + cos 36° high.
      const k = 2 / (1 + Math.cos(Math.PI / 5));
      const [rx, ry] = [b.w / 2, (b.h / 2) * k];
      return Array.from({ length: 10 }, (_, i) => {
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const r = i % 2 ? 0.42 : 1;
        return [b.x + b.w / 2 + rx * r * Math.cos(a), b.y + ry + ry * r * Math.sin(a)];
      });
    }
    case "rhombus": return at([lean, 0], [1, 0], [1 - lean, 1], [0, 1]);
    case "rhombus-left": return at([0, 0], [1 - lean, 0], [1, 1], [lean, 1]);
    case "trapezoid": return at([lean, 0], [1 - lean, 0], [1, 1], [0, 1]);
    case "arrow-right": case "arrow-left": case "arrow-up": case "arrow-down": return blockArrow(s, b);
    case "cloud": return cloud(b);
    case "heart": return heart(b);
    default: return at([0, 0], [1, 0], [1, 1], [0, 1]);
  }
}

/** Open lines drawn inside the outline: the cross of an x-box, the tick of a check-box. */
export function marks(s: ShapeKind, b: Box): Pt[][] {
  if (s === "x-box") return [[[b.x, b.y], [b.x + b.w, b.y + b.h]], [[b.x + b.w, b.y], [b.x, b.y + b.h]]];
  if (s !== "check-box") return [];
  const k = Math.min(b.w, b.h) * 0.82;
  const p = (u: number, v: number): Pt => [b.x + b.w / 2 + (u - 0.5) * k, b.y + b.h / 2 + (v - 0.5) * k];
  return [[p(0.25, 0.52), p(0.45, 0.82), p(0.82, 0.22)]];
}

/** Points mirrored inside a box. */
export function mirror(pts: Pt[], b: Box, x?: boolean, y?: boolean): Pt[] {
  return x || y ? pts.map(([a, c]) => [x ? 2 * b.x + b.w - a : a, y ? 2 * b.y + b.h - c : c]) : pts;
}

/** A point turned by `deg` about another. */
export function turn(p: Pt, about: Pt, deg: number): Pt {
  const a = (deg * Math.PI) / 180;
  const [x, y] = [p[0] - about[0], p[1] - about[1]];
  return [about[0] + x * Math.cos(a) - y * Math.sin(a), about[1] + x * Math.sin(a) + y * Math.cos(a)];
}

export function inside(p: Pt, poly: Pt[]): boolean {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [a, b] = [poly[i]!, poly[j]!];
    if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) hit = !hit;
  }
  return hit;
}

/** How far from `c` along the unit direction (dx, dy) a ray leaves a polygon around it; 0 when it never does. */
export function rayOut(poly: Pt[], c: Pt, dx: number, dy: number): number {
  let far = 0;
  for (let i = 0; i < poly.length; i++) {
    const [a, b] = [poly[i]!, poly[(i + 1) % poly.length]!];
    const [ex, ey] = [b[0] - a[0], b[1] - a[1]];
    const det = ex * dy - ey * dx;
    if (Math.abs(det) < 1e-9) continue;
    const [ax, ay] = [a[0] - c[0], a[1] - c[1]];
    const t = (ex * ay - ey * ax) / det;
    const u = (dx * ay - dy * ax) / det;
    if (t > far && u >= -1e-6 && u <= 1 + 1e-6) far = t;
  }
  return far;
}

// ---------------------------------------------------------------- the hand-drawn line

/** Numbers in [-1, 1) that are the same each time for one seed (an item's id). */
function random(seed: string): () => number {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.codePointAt(0)!, 16777619);
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}

const shift = (r: number, amount: number) => Math.SQRT1_2 * Math.sqrt(Math.abs(r)) * amount * Math.sign(r);

/** One pass of a hand-drawn line: every corner a little off, less on short edges. Drawn twice with two seeds. */
export function wobble(pts: Pt[], closed: boolean, curve: boolean, seed: string, width: number): Pt[] {
  const n = pts.length;
  if (n < 2) return pts;
  const next = random(seed);
  if (curve && closed) {
    const count = Math.max(4, Math.min(12, n));
    const off = Array.from({ length: count }, () => shift(next(), width / 3));
    return pts.map(([x, y], i) => {
      const f = (i / n) * count;
      const k = Math.floor(f) % count;
      const e = (1 - Math.cos((f - Math.floor(f)) * Math.PI)) / 2;
      const d = off[k]! * (1 - e) + off[(k + 1) % count]! * e;
      return [x + d, y + d];
    });
  }
  const edge = (i: number, j: number) => Math.hypot(pts[i]![0] - pts[j]![0], pts[i]![1] - pts[j]![1]);
  return pts.map(([x, y], i) => {
    const before = closed || i > 0 ? edge((i + n - 1) % n, i) : Infinity;
    const after = closed || i < n - 1 ? edge(i, (i + 1) % n) : Infinity;
    const d = shift(next(), Math.min(width / 3, Math.max(0, (Math.min(before, after) - width * 4) / 4)));
    return [x + d, y + d];
  });
}
