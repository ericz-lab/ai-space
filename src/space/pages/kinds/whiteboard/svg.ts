/**
 * A laid-out whiteboard as SVG: the one drawing both viewers show (vector, so crisp at any zoom)
 * and the server exports at `_k/board.svg`. Colours come from one palette, light and dark; in the
 * viewers they are CSS variables (`paletteCss`) so the board follows the page's theme, in an
 * export they are written out.
 */
import { FILLS, INKS } from "./format.ts";
import { FRAME, LINE, NOTE, type PConnector, type PItem, type Placed, type Pt, textWidth } from "./layout.ts";

type Theme = "light" | "dark";
const F = (bg: string, edge: string) => [bg, edge] as const;
const FILL: Record<Theme, Record<(typeof FILLS)[number], readonly [string, string]>> = {
  light: {
    yellow: F("#ffe58f", "#e6c34a"), orange: F("#ffcb94", "#eba15a"), pink: F("#ffc2d4", "#ec8eac"), green: F("#bdebb4", "#7cc96f"),
    blue: F("#bbdcff", "#78afec"), purple: F("#dccbff", "#aa8cef"), gray: F("#e6e6e2", "#bcbcb6"), white: F("#ffffff", "#d4d4ce"),
  },
  dark: {
    yellow: F("#e9cf6e", "#c3a743"), orange: F("#e8ae73", "#c48a4c"), pink: F("#e6a2b7", "#c27a91"), green: F("#9fcf95", "#77ad6c"),
    blue: F("#98bee6", "#6e9acb"), purple: F("#b9a6e6", "#927ccb"), gray: F("#a9a9a4", "#878782"), white: F("#d9d9d5", "#b0b0ab"),
  },
};
const INK: Record<Theme, Record<(typeof INKS)[number], string>> = {
  light: { ink: "#1b1b1b", gray: "#6b6b67", red: "#d64545", orange: "#d9730d", green: "#2f9e44", blue: "#2f6feb", purple: "#7c5cff" },
  dark: { ink: "#ececea", gray: "#a0a09b", red: "#ff7b72", orange: "#ffa657", green: "#7ee787", blue: "#79c0ff", purple: "#b9a4ff" },
};
const MISC: Record<Theme, Record<string, string>> = {
  light: { bg: "#efefed", on: "#1b1b1b", shape: "#ffffff", "shape-e": "#4a4a46", frame: "#ffffff", "frame-e": "rgba(0,0,0,.10)", "frame-op": ".6", "tint-op": ".38", shadow: "rgba(0,0,0,.10)" },
  dark: { bg: "#1c1c1d", on: "#1b1b1b", shape: "#2a2a2c", "shape-e": "#b9b9b4", frame: "#2a2a2c", "frame-e": "rgba(255,255,255,.10)", "frame-op": ".7", "tint-op": ".16", shadow: "rgba(0,0,0,.35)" },
};

/** Every colour of a theme by key: `f-<fill>`, `e-<fill>`, `i-<ink>` and the misc ones. */
function table(t: Theme): Record<string, string> {
  const out: Record<string, string> = { ...MISC[t] };
  for (const [k, [bg, edge]] of Object.entries(FILL[t])) {
    out[`f-${k}`] = bg;
    out[`e-${k}`] = edge;
  }
  for (const [k, v] of Object.entries(INK[t])) out[`i-${k}`] = v;
  return out;
}
const TABLES = { light: table("light"), dark: table("dark") };

/** The palette as CSS variables on `sel`, light, and dark when the page is dark (system or the app's theme switch). */
export function paletteCss(sel: string): string {
  const vars = (t: Theme) => Object.entries(TABLES[t]).map(([k, v]) => `--wb-${k}:${v}`).join(";");
  return `${sel}{${vars("light")}}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) ${sel}{${vars("dark")}}}
:root[data-theme="dark"] ${sel}{${vars("dark")}}`;
}

export type Paint = Theme | "vars";
export type RenderOptions = {
  paint: Paint;
  /** The URL of an image file of the page (a relative path, a data URI). */
  src(file: string): string;
  /** For the viewers: each item a `<g data-id>` with a wide invisible stroke on connectors to hit. */
  hit?: boolean;
  /** A file of its own: xmlns, the board's background and a margin. */
  standalone?: boolean;
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const n = (v: number) => String(Math.round(v * 10) / 10);
export const FONT_STACK = `-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif`;

export function renderSvg(p: Placed, o: RenderOptions): string {
  const c = (key: string) => (o.paint === "vars" ? `var(--wb-${key})` : TABLES[o.paint][key]!);
  const fill = (v: string | undefined, role: "f" | "e") => (!v ? undefined : v.startsWith("#") ? (role === "f" ? v : "rgba(0,0,0,.18)") : c(`${role}-${v}`));
  const ink = (v: string) => (v.startsWith("#") ? v : c(`i-${v}`));
  const out: string[] = [];
  const open = (it: PItem) => (o.hit ? `<g data-id="${esc(it.id)}" class="wb-i wb-${it.type}">` : `<g>`);

  /** Lines of text in a box: top-left at (x, y), each line `px` high times LINE, aligned in width `w`. */
  const text = (lines: string[], x: number, y: number, w: number, px: number, color: string, align: "left" | "center" | "right", bold = false) => {
    if (!lines.length) return "";
    const lh = px * LINE;
    const ax = align === "left" ? x : align === "center" ? x + w / 2 : x + w;
    const anchor = align === "left" ? "start" : align === "center" ? "middle" : "end";
    const first = y + (lh - px) / 2 + px * 0.8;
    const spans = lines.map((l, i) => `<tspan x="${n(ax)}" y="${n(first + i * lh)}">${esc(l) || " "}</tspan>`).join("");
    return `<text font-size="${px}"${bold ? ' font-weight="600"' : ""} text-anchor="${anchor}" style="fill:${color}" xml:space="preserve">${spans}</text>`;
  };

  const labels: PConnector[] = [];
  for (const it of p.items) {
    switch (it.type) {
      case "group":
        break;
      case "frame": {
        const tinted = it.color;
        const f = tinted ? fill(it.color, "f")! : c("frame");
        const op = tinted ? c("tint-op") : c("frame-op");
        const e = tinted ? fill(it.color, "e")! : c("frame-e");
        out.push(open(it),
          `<rect x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" rx="18" style="fill:${f};fill-opacity:${op};stroke:${e};stroke-width:1.5"/>`,
          it.title ? text([it.title], it.x + FRAME.pad, it.y + 22, it.w - FRAME.pad * 2, 20, ink("ink"), "left", true) : "",
          "</g>");
        break;
      }
      case "note": {
        const f = fill(it.color, "f")!;
        out.push(open(it),
          `<rect x="${it.x + 1}" y="${it.y + 4}" width="${it.w}" height="${it.h}" rx="6" style="fill:${c("shadow")}"/>`,
          `<rect x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" rx="6" style="fill:${f}"/>`,
          text(it.lines, it.x + NOTE.pad, it.y + NOTE.pad, it.w - NOTE.pad * 2, it.px, c("on"), "left"),
          "</g>");
        break;
      }
      case "text": {
        out.push(open(it),
          o.hit ? `<rect x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" fill="none" pointer-events="all"/>` : "",
          text(it.lines, it.x, it.y, it.w, it.px, ink(it.color), it.align, it.bold),
          "</g>");
        break;
      }
      case "shape": {
        const f = it.color ? fill(it.color, "f")! : c("shape");
        const e = it.stroke ? ink(it.stroke) : it.color ? fill(it.color, "e")! : c("shape-e");
        const st = `style="fill:${f};stroke:${e};stroke-width:2"`;
        const { x, y, w, h } = it;
        let body: string;
        if (it.shape === "ellipse") body = `<ellipse cx="${n(x + w / 2)}" cy="${n(y + h / 2)}" rx="${n(w / 2)}" ry="${n(h / 2)}" ${st}/>`;
        else if (it.shape === "diamond") body = `<polygon points="${n(x + w / 2)},${y} ${x + w},${n(y + h / 2)} ${n(x + w / 2)},${y + h} ${x},${n(y + h / 2)}" ${st} stroke-linejoin="round"/>`;
        else body = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${it.shape === "rect" ? 2 : it.shape === "pill" ? n(h / 2) : 14}" ${st}/>`;
        const lh = it.px * LINE;
        const top = y + h / 2 - (it.lines.length * lh) / 2;
        out.push(open(it), body, text(it.lines, x + 12, top, w - 24, it.px, it.color ? c("on") : ink("ink"), "center"), "</g>");
        break;
      }
      case "image":
        out.push(open(it),
          `<image href="${esc(o.src(it.file))}" x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" preserveAspectRatio="xMidYMid meet"${it.alt ? ` aria-label="${esc(it.alt)}"` : ""}/>`,
          o.hit ? `<rect x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" fill="none" pointer-events="all"/>` : "",
          "</g>");
        break;
      case "stroke":
        out.push(open(it), `<path d="${smooth(it.points)}" style="fill:none;stroke:${ink(it.color)};stroke-width:${it.width}" stroke-linecap="round" stroke-linejoin="round"/>`,
          o.hit ? `<path d="${smooth(it.points)}" fill="none" stroke="transparent" stroke-width="${Math.max(16, it.width + 10)}" class="wb-hit"/>` : "", "</g>");
        break;
      case "connector": {
        const col = ink(it.color);
        const pts = it.points;
        const head = 12;
        const ends = { start: it.arrow === "start" || it.arrow === "both", end: it.arrow === "end" || it.arrow === "both" };
        // The line stops short of a head so it does not poke through its tip.
        const line = pts.map((q) => [...q] as Pt);
        if (ends.end) trim(line, line.length - 1, line.length - 2, head * 0.7);
        if (ends.start) trim(line, 0, 1, head * 0.7);
        const d = rounded(line, 12);
        out.push(open(it),
          o.hit ? `<path d="${rounded(pts, 12)}" fill="none" stroke="transparent" stroke-width="16" class="wb-hit"/>` : "",
          `<path d="${d}" style="fill:none;stroke:${col};stroke-width:2"${it.dashed ? ' stroke-dasharray="8 6"' : ""} stroke-linecap="round" stroke-linejoin="round"/>`,
          ends.end ? arrowhead(pts[pts.length - 1]!, pts[pts.length - 2]!, head, col) : "",
          ends.start ? arrowhead(pts[0]!, pts[1]!, head, col) : "",
          "</g>");
        if (it.labelLines.length) labels.push(it);
        break;
      }
    }
  }
  // Labels last, over everything they cross.
  for (const it of labels) {
    const px = 14;
    const w = Math.max(...it.labelLines.map((l) => textWidth(l, px))) + 16;
    const h = it.labelLines.length * px * LINE + 8;
    const [lx, ly] = it.labelAt;
    out.push(o.hit ? `<g data-id="${esc(it.id)}" class="wb-i wb-label">` : "<g>",
      `<rect x="${n(lx - w / 2)}" y="${n(ly - h / 2)}" width="${n(w)}" height="${n(h)}" rx="7" style="fill:${c("bg")};stroke:${c("frame-e")}"/>`,
      text(it.labelLines, lx - w / 2, ly - h / 2 + 4, w, px, ink(it.color === "gray" ? "ink" : it.color), "center"),
      "</g>");
  }
  const m = o.standalone ? 48 : 0;
  const b = p.bounds;
  const vb = `${b.x - m} ${b.y - m} ${b.w + m * 2} ${b.h + m * 2}`;
  const head = o.standalone
    ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${b.w + m * 2}" height="${b.h + m * 2}" font-family='${FONT_STACK}'>` +
      (p.title ? `<title>${esc(p.title)}</title>` : "") +
      `<rect x="${b.x - m}" y="${b.y - m}" width="${b.w + m * 2}" height="${b.h + m * 2}" style="fill:${c("bg")}"/>`
    : `<svg class="wb-svg" viewBox="${vb}" width="${b.w}" height="${b.h}" style="left:${b.x}px;top:${b.y}px">`;
  return `${head}${out.join("")}</svg>`;
}

/** Moves point i toward point j by d (no further than j). */
function trim(pts: Pt[], i: number, j: number, d: number) {
  const p = pts[i]!;
  const q = pts[j]!;
  const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
  if (!len) return;
  const f = Math.min(d, len) / len;
  pts[i] = [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f];
}

function arrowhead(tip: Pt, from: Pt, size: number, color: string): string {
  const a = Math.atan2(tip[1] - from[1], tip[0] - from[0]);
  const side = (s: number): Pt => [tip[0] - size * Math.cos(a) + s * size * 0.5 * Math.sin(a), tip[1] - size * Math.sin(a) - s * size * 0.5 * Math.cos(a)];
  const [l, r] = [side(1), side(-1)];
  return `<polygon points="${n(tip[0])},${n(tip[1])} ${n(l[0])},${n(l[1])} ${n(r[0])},${n(r[1])}" style="fill:${color};stroke:${color};stroke-width:1.5" stroke-linejoin="round"/>`;
}

/** A polyline with its corners rounded by up to r. */
function rounded(pts: Pt[], r: number): string {
  if (pts.length < 3) return `M${pts.map((p) => `${n(p[0])} ${n(p[1])}`).join("L")}`;
  let d = `M${n(pts[0]![0])} ${n(pts[0]![1])}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [p, q, s] = [pts[i - 1]!, pts[i]!, pts[i + 1]!];
    const l1 = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const l2 = Math.hypot(s[0] - q[0], s[1] - q[1]);
    const k = Math.min(r, l1 / 2, l2 / 2);
    const a: Pt = [q[0] - ((q[0] - p[0]) / (l1 || 1)) * k, q[1] - ((q[1] - p[1]) / (l1 || 1)) * k];
    const b: Pt = [q[0] + ((s[0] - q[0]) / (l2 || 1)) * k, q[1] + ((s[1] - q[1]) / (l2 || 1)) * k];
    d += `L${n(a[0])} ${n(a[1])}Q${n(q[0])} ${n(q[1])} ${n(b[0])} ${n(b[1])}`;
  }
  const last = pts[pts.length - 1]!;
  return `${d}L${n(last[0])} ${n(last[1])}`;
}

/** A pen line through its points, smoothed with curves through the midpoints. */
function smooth(pts: Pt[]): string {
  if (pts.length < 3) return `M${pts.map((p) => `${n(p[0])} ${n(p[1])}`).join("L")}`;
  let d = `M${n(pts[0]![0])} ${n(pts[0]![1])}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const q = pts[i]!;
    const s = pts[i + 1]!;
    d += `Q${n(q[0])} ${n(q[1])} ${n((q[0] + s[0]) / 2)} ${n((q[1] + s[1]) / 2)}`;
  }
  const last = pts[pts.length - 1]!;
  return `${d}L${n(last[0])} ${n(last[1])}`;
}
