/**
 * A laid-out whiteboard as SVG: the one drawing both viewers show (vector, so crisp at any zoom)
 * and the server exports at `_k/board.svg`. Colours come from one palette, light and dark; in the
 * viewers they are CSS variables (`paletteCss`) so the board follows the page's theme, in an
 * export they are written out.
 */
import { FILLS, INKS } from "./format.ts";
import type { Dash } from "./format.ts";
import { FRAME, LINE, NOTE, type PConnector, type PItem, type Placed, type PShape, type Pt, textWidth } from "./layout.ts";
import { curvy, marks, mirror, outline, wobble } from "./outline.ts";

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
  light: {
    ink: "#1b1b1b", gray: "#6b6b67", red: "#d64545", orange: "#d9730d", green: "#2f9e44", blue: "#2f6feb", purple: "#7c5cff",
    yellow: "#e0a021", violet: "#ae3ec9", "light-violet": "#e085f4", "light-blue": "#4ba1f1", "light-green": "#4cb05e", "light-red": "#f87777", white: "#ffffff",
  },
  dark: {
    ink: "#ececea", gray: "#a0a09b", red: "#ff7b72", orange: "#ffa657", green: "#7ee787", blue: "#79c0ff", purple: "#b9a4ff",
    yellow: "#ffc034", violet: "#d07be4", "light-violet": "#e599f7", "light-blue": "#4dabf7", "light-green": "#40c057", "light-red": "#ff8787", white: "#f3f3f3",
  },
};
const MISC: Record<Theme, Record<string, string>> = {
  light: { bg: "#efefed", on: "#1b1b1b", shape: "#ffffff", "shape-e": "#4a4a46", frame: "#ffffff", "frame-e": "rgba(0,0,0,.10)", "frame-op": ".6", "tint-op": ".38", shadow: "rgba(0,0,0,.10)", "ink-tint": ".15" },
  dark: { bg: "#1c1c1d", on: "#1b1b1b", shape: "#2a2a2c", "shape-e": "#b9b9b4", frame: "#2a2a2c", "frame-e": "rgba(255,255,255,.10)", "frame-op": ".7", "tint-op": ".16", shadow: "rgba(0,0,0,.35)", "ink-tint": ".2" },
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

const DASH: Record<Dash, (w: number) => string> = {
  solid: () => "", draw: () => "",
  dashed: (w) => ` stroke-dasharray="${n(w * 3)} ${n(w * 2.5)}"`,
  dotted: (w) => ` stroke-dasharray="0.1 ${n(w * 2)}"`,
};
const poly = (pts: Pt[], closed = false) => `M${pts.map((q) => `${n(q[0])} ${n(q[1])}`).join("L")}${closed ? "Z" : ""}`;

/** Draws items one by one with one set of colours. */
function drawer(o: RenderOptions) {
  const c = (key: string) => (o.paint === "vars" ? `var(--wb-${key})` : TABLES[o.paint][key]!);
  const fill = (v: string | undefined, role: "f" | "e") => (!v ? undefined : v.startsWith("#") ? (role === "f" ? v : "rgba(0,0,0,.18)") : c(`${role}-${v}`));
  const ink = (v: string) => (v.startsWith("#") ? v : c(`i-${v}`));
  const turned = (it: PItem) => (it.rotation ? ` transform="rotate(${it.rotation} ${n(it.x + it.w / 2)} ${n(it.y + it.h / 2)})"` : "");
  const faded = (it: PItem) => (it.opacity ? ` opacity="${it.opacity / 100}"` : "");
  const open = (it: PItem) => (o.hit ? `<g data-id="${esc(it.id)}" class="wb-i wb-${it.type}"${turned(it)}${faded(it)}>` : `<g${turned(it)}${faded(it)}>`);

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


  /** A shape that is more than a coloured box: any outline, filled from its own line colour, dashed or hand-drawn. */
  const shape = (it: PShape): string => {
    const w = it.line ?? 2;
    const line = ink(it.stroke ?? "ink");
    const pts = mirror(outline(it.shape, it), it, it.flipX, it.flipY);
    const box = it.shape === "rect" || it.shape === "rounded";
    const edge = (q: Pt[], closed: boolean, seed: string) => {
      const st = `style="fill:none;stroke:${it.stroke ? line : it.color ? fill(it.color, "e")! : c("shape-e")};stroke-width:${w}" stroke-linecap="round" stroke-linejoin="round"${DASH[it.dash ?? "solid"](w)}`;
      if (it.dash === "draw") return [0, 1].map((i) => `<path d="${rounded(wobble(q, closed, curvy(it.shape), `${seed}${i}`, w), w * 2, closed)}" ${st}/>`).join("");
      if (closed && it.shape === "rounded") return `<rect x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" rx="${Math.min(14, it.h / 2, it.w / 2)}" ${st}/>`;
      return `<path d="${poly(q, closed)}" ${st}/>`;
    };
    const area = (style: string) => (box
      ? `<rect x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" rx="${it.shape === "rounded" ? Math.min(14, it.h / 2, it.w / 2) : 2}" style="${style}"/>`
      : `<path d="${poly(pts, true)}" style="${style}"/>`);
    const f = it.fill;
    let body = "";
    if (f === undefined) body = area(`fill:${it.color ? fill(it.color, "f")! : c("shape")}`);
    else if (f === "none") body = o.hit ? area("fill:transparent") : "";
    else if (f === "solid") body = area(`fill:${line}`);
    else {
      body = area(`fill:${c("shape")}`);
      if (f === "tint" || f === "hatch") body += area(`fill:${line};fill-opacity:${c("ink-tint")}`);
      if (f === "hatch") body += `<path d="${hatch(pts)}" style="fill:none;stroke:${line};stroke-opacity:.55;stroke-width:1.25"/>`;
    }
    body += edge(pts, true, it.id);
    marks(it.shape, it).forEach((m, i) => (body += edge(mirror(m, it, it.flipX, it.flipY), false, `${it.id}m${i}`)));
    return body;
  };

  const item = (it: PItem): string => {
    const out: string[] = [];
    switch (it.type) {
      case "group":
        break;
      case "frame": {
        const tinted = it.color;
        const above = it.heading === "above";
        const f = tinted ? fill(it.color, "f")! : c("frame");
        const op = tinted ? c("tint-op") : c("frame-op");
        const e = tinted ? fill(it.color, "e")! : c("frame-e");
        out.push(open(it),
          `<rect x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" rx="${above ? 4 : 18}" style="fill:${f};fill-opacity:${op};stroke:${e};stroke-width:1.5"/>`,
          !it.title ? "" : above ? text([it.title], it.x, it.y - 28, it.w, 16, ink("gray"), "left") : text([it.title], it.x + FRAME.pad, it.y + 22, it.w - FRAME.pad * 2, 20, ink("ink"), "left", true),
          "</g>");
        break;
      }
      case "note": {
        const f = fill(it.color, "f")!;
        out.push(open(it),
          `<rect x="${it.x + 1}" y="${it.y + 4}" width="${it.w}" height="${it.h}" rx="6" style="fill:${c("shadow")}"/>`,
          `<rect x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" rx="6" style="fill:${f}"/>`,
          text(it.lines, it.x + NOTE.pad, it.center ? it.y + (it.h - it.lines.length * it.px * LINE) / 2 : it.y + NOTE.pad, it.w - NOTE.pad * 2, it.px, c("on"), it.center ? "center" : "left"),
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
        const plain = ["rect", "rounded", "pill", "ellipse", "diamond"].includes(it.shape) && !it.fill && !it.line && !it.dash;
        if (!plain) body = shape(it);
        else if (it.shape === "ellipse") body = `<ellipse cx="${n(x + w / 2)}" cy="${n(y + h / 2)}" rx="${n(w / 2)}" ry="${n(h / 2)}" ${st}/>`;
        else if (it.shape === "diamond") body = `<polygon points="${n(x + w / 2)},${y} ${x + w},${n(y + h / 2)} ${n(x + w / 2)},${y + h} ${x},${n(y + h / 2)}" ${st} stroke-linejoin="round"/>`;
        else body = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${it.shape === "rect" ? 2 : it.shape === "pill" ? n(h / 2) : 14}" ${st}/>`;
        const lh = it.px * LINE;
        const top = y + h / 2 - (it.lines.length * lh) / 2;
        out.push(open(it), body, text(it.lines, x + 12, top, w - 24, it.px, it.fill === "solid" ? c("shape") : it.fill ? ink(it.stroke ?? "ink") : it.color ? c("on") : ink("ink"), "center"), "</g>");
        break;
      }
      case "image":
        if (it.crop || it.flipX || it.flipY) {
          // The whole picture laid out so the part shown fills the box, cut by an SVG of its own.
          const [l, t, r, b] = it.crop ?? [0, 0, 1, 1];
          const [w, h] = [it.w / (r - l), it.h / (b - t)];
          const flip = it.flipX || it.flipY ? ` transform="translate(${it.flipX ? it.w : 0} ${it.flipY ? it.h : 0}) scale(${it.flipX ? -1 : 1} ${it.flipY ? -1 : 1})"` : "";
          out.push(open(it), `<svg x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}"><g${flip}><image href="${esc(o.src(it.file))}" x="${n(-l * w)}" y="${n(-t * h)}" width="${n(w)}" height="${n(h)}" preserveAspectRatio="none"/></g></svg>`,
            o.hit ? `<rect x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" fill="none" pointer-events="all"/>` : "", "</g>");
          break;
        }
        out.push(open(it),
          `<image href="${esc(o.src(it.file))}" x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" preserveAspectRatio="xMidYMid meet"${it.alt ? ` aria-label="${esc(it.alt)}"` : ""}/>`,
          o.hit ? `<rect x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" fill="none" pointer-events="all"/>` : "",
          "</g>");
        break;
      case "stroke": {
        const d = it.straight ? poly(it.points) : smooth(it.points);
        const lines = it.straight && it.dash === "draw" ? [0, 1].map((i) => rounded(wobble(it.points, false, false, `${it.id}${i}`, it.width), it.width * 2)) : [d];
        const st = `style="fill:none;stroke:${it.highlight && (it.color === "yellow" || it.color === "ink") ? "#fddd00" : ink(it.color)};stroke-width:${it.width}${it.highlight ? ";stroke-opacity:.5" : ""}" stroke-linecap="round" stroke-linejoin="round"${DASH[it.dash ?? "solid"](it.width)}`;
        out.push(open(it), ...lines.map((l) => `<path d="${l}" ${st}/>`),
          o.hit ? `<path d="${d}" fill="none" stroke="transparent" stroke-width="${Math.max(16, it.width + 10)}" class="wb-hit"/>` : "", "</g>");
        break;
      }
      case "connector": {
        const col = ink(it.color);
        const pts = it.points;
        const lw = it.line ?? 2;
        const head = it.line ? 8 + lw * 2.4 : 12;
        const dash = it.dash ? DASH[it.dash](lw) : it.dashed ? ' stroke-dasharray="8 6"' : "";
        const ends = { start: it.arrow === "start" || it.arrow === "both", end: it.arrow === "end" || it.arrow === "both" };
        // The line stops short of a head so it does not poke through its tip.
        const line = pts.map((q) => [...q] as Pt);
        if (ends.end) trim(line, line.length - 1, line.length - 2, head * 0.7);
        if (ends.start) trim(line, 0, 1, head * 0.7);
        const paths = it.dash === "draw" ? [0, 1].map((i) => rounded(wobble(line, false, false, `${it.id}${i}`, lw), 12)) : [rounded(line, 12)];
        out.push(open(it),
          o.hit ? `<path d="${rounded(pts, 12)}" fill="none" stroke="transparent" stroke-width="16" class="wb-hit"/>` : "",
          ...paths.map((d) => `<path d="${d}" style="fill:none;stroke:${col};stroke-width:${lw}"${dash} stroke-linecap="round" stroke-linejoin="round"/>`),
          ends.end ? arrowhead(pts[pts.length - 1]!, pts[pts.length - 2]!, head, col) : "",
          ends.start ? arrowhead(pts[0]!, pts[1]!, head, col) : "",
          "</g>");
        break;
      }
    }
    return out.join("");
  };

  /** A connector's words, drawn over everything it crosses. */
  const label = (it: PConnector): string => {
    if (!it.labelLines.length) return "";
    const out: string[] = [];
    const px = it.px;
    const w = Math.max(...it.labelLines.map((l) => textWidth(l, px))) + 16;
    const h = it.labelLines.length * px * LINE + 8;
    const [lx, ly] = it.labelAt;
    out.push(o.hit ? `<g data-id="${esc(it.id)}" class="wb-i wb-label"${faded(it)}>` : `<g${faded(it)}>`,
      `<rect x="${n(lx - w / 2)}" y="${n(ly - h / 2)}" width="${n(w)}" height="${n(h)}" rx="7" style="fill:${c("bg")};stroke:${c("frame-e")}"/>`,
      text(it.labelLines, lx - w / 2, ly - h / 2 + 4, w, px, ink(it.color === "gray" ? "ink" : it.color), "center"),
      "</g>");
    return out.join("");
  };
  return { c, item, label };
}

/** Items drawn on their own: each one's SVG, by id. The editor redraws only what changed with it. */
export function renderItems(items: PItem[], o: RenderOptions): Map<string, string> {
  const d = drawer(o);
  return new Map(items.map((it) => [it.id, d.item(it) + (it.type === "connector" ? d.label(it) : "")]));
}

export function renderSvg(p: Placed, o: RenderOptions): string {
  const d = drawer(o);
  const { c } = d;
  const inFrame = new Map<string, PItem[]>();
  const top: PItem[] = [];
  const clips = new Set(p.items.filter((i) => i.type === "frame" && i.clip).map((i) => i.id));
  for (const it of p.items) {
    if (it.frame && clips.has(it.frame)) inFrame.set(it.frame, [...(inFrame.get(it.frame) ?? []), it]);
    else top.push(it);
  }
  // A frame that cuts what it holds is an SVG of its own, so its edge clips them.
  const draw = (list: PItem[]): string => list.map((it) => {
    const own = d.item(it);
    const held = inFrame.get(it.id);
    if (!held) return own + (p.canvas && it.type === "connector" ? d.label(it) : "");
    return `${own}<svg x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" viewBox="${it.x} ${it.y} ${it.w} ${it.h}">${draw(held)}</svg>`;
  }).join("");
  const out = [draw(top)];
  // Labels last, over everything they cross; on a board placed by hand they keep their connector's place.
  if (!p.canvas) for (const it of p.items) if (it.type === "connector") out.push(d.label(it));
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

/** A polyline with its corners rounded by up to r; `closed` joins its ends, rounded as well. */
function rounded(pts: Pt[], r: number, closed = false): string {
  if (pts.length < 3) return poly(pts, closed);
  const len = pts.length;
  let d = "";
  if (!closed) d = `M${n(pts[0]![0])} ${n(pts[0]![1])}`;
  for (let i = closed ? 0 : 1; i < (closed ? len : len - 1); i++) {
    const [p, q, s] = [pts[(i + len - 1) % len]!, pts[i]!, pts[(i + 1) % len]!];
    const l1 = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const l2 = Math.hypot(s[0] - q[0], s[1] - q[1]);
    const k = Math.min(r, l1 / 2, l2 / 2);
    const a: Pt = [q[0] - ((q[0] - p[0]) / (l1 || 1)) * k, q[1] - ((q[1] - p[1]) / (l1 || 1)) * k];
    const b: Pt = [q[0] + ((s[0] - q[0]) / (l2 || 1)) * k, q[1] + ((s[1] - q[1]) / (l2 || 1)) * k];
    d += `${d ? "L" : "M"}${n(a[0])} ${n(a[1])}Q${n(q[0])} ${n(q[1])} ${n(b[0])} ${n(b[1])}`;
  }
  if (closed) return `${d}Z`;
  const last = pts[len - 1]!;
  return `${d}L${n(last[0])} ${n(last[1])}`;
}

/** Diagonal lines across a polygon, cut at its edges. */
function hatch(pts: Pt[], gap = 9): string {
  const sums = pts.map((q) => q[0] + q[1]);
  let d = "";
  for (let k = Math.min(...sums) + gap / 2; k < Math.max(...sums); k += gap) {
    const xs: number[] = [];
    pts.forEach((a, i) => {
      const b = pts[(i + 1) % pts.length]!;
      const [sa, sb] = [a[0] + a[1] - k, b[0] + b[1] - k];
      if (sa < 0 !== sb < 0) xs.push(a[0] + ((b[0] - a[0]) * sa) / (sa - sb));
    });
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) d += `M${n(xs[i]!)} ${n(k - xs[i]!)}L${n(xs[i + 1]!)} ${n(k - xs[i + 1]!)}`;
  }
  return d;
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
