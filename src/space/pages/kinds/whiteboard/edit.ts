/**
 * What a hand does to a whiteboard: every edit as a function from a list of placed items to the
 * next one, so undo keeps the lists and the viewer redraws only the items that are new objects.
 * Items are in drawing order, a frame right before what it holds, on absolute places; `toBoard`
 * writes them back as a `board.json` with `canvas: true`. Pure: the editor (src/web) decides what
 * the pointer means, this what the edit does.
 */
import { type Fill, type Ink, MAX_DEPTH } from "./format.ts";
import { type Box, boundsOf, LINE, midpoint, NOTE, outlineOf, type PConnector, type PFrame, type PItem, type Placed, placeConnector, type Pt, rewrap } from "./layout.ts";
import { inside, turn } from "./outline.ts";

export type Items = readonly PItem[];
const r1 = (v: number) => Math.round(v * 10) / 10;

/** A shown board as the editor holds it. Layout groups go: every item has its place now. */
export function fromPlaced(doc: Placed): Items {
  if (doc.canvas) return tidy(doc.items.filter((p) => p.type !== "group"));
  // Connectors were drawn over the frames whatever they are written in: on the board itself, last.
  const lines = doc.items.filter((p): p is PConnector => p.type === "connector").map(({ frame: _, ...c }) => c as PConnector);
  return tidy([...doc.items.filter((p) => p.type !== "group" && p.type !== "connector"), ...lines]);
}

/** Drawing order with each frame's items right after it; a frame that is gone holds nothing. */
export function tidy(items: Items): Items {
  const frames = new Set(items.filter((p) => p.type === "frame").map((p) => p.id));
  const held = new Map<string, PItem[]>();
  const top: PItem[] = [];
  for (const p of items) {
    if (p.frame && frames.has(p.frame) && p.frame !== p.id) held.set(p.frame, [...(held.get(p.frame) ?? []), p]);
    else if (p.frame) {
      const { frame: _, ...rest } = p;
      top.push(rest as PItem);
    } else top.push(p);
  }
  const out: PItem[] = [];
  const add = (list: PItem[]) => {
    for (const p of list) {
      out.push(p);
      const kids = held.get(p.id);
      if (kids) {
        held.delete(p.id);
        add(kids);
      }
    }
  };
  add(top);
  return out;
}

/** The board as its file: frames hold their items, places relative to the frame, defaults left out. */
export function toBoard(title: string, items: Items): Record<string, unknown> {
  type Out = Record<string, unknown>;
  const at = new Map<string, { x: number; y: number; list: Out[] }>();
  const top: Out[] = [];
  for (const p of tidy(items)) {
    const home = p.frame ? at.get(p.frame) : undefined;
    const [ox, oy] = [home?.x ?? 0, home?.y ?? 0];
    const look = { opacity: p.opacity, locked: p.locked, group: p.group };
    const box = { x: Math.round(p.x) - ox, y: Math.round(p.y) - oy, w: Math.max(1, Math.round(p.w)), h: Math.max(1, Math.round(p.h)), rotation: p.rotation || undefined, flipX: p.flipX, flipY: p.flipY };
    let out: Out;
    switch (p.type) {
      case "note": out = { text: p.text, color: p.color, px: p.px, center: p.center, ...box }; break;
      case "text": out = { text: p.text, color: p.color, px: p.px, align: p.align === "left" ? undefined : p.align, bold: p.bold || undefined, ...box }; break;
      case "shape": out = { shape: p.shape, text: p.text || undefined, color: p.color, stroke: p.stroke, fill: p.fill, line: p.line, dash: p.dash, px: p.px, ...box }; break;
      case "image": out = { file: p.file, alt: p.alt || undefined, crop: p.crop, ...box }; break;
      case "stroke": {
        const x = Math.round(Math.min(...p.points.map((q) => q[0])));
        const y = Math.round(Math.min(...p.points.map((q) => q[1])));
        out = { x: x - ox, y: y - oy, points: p.points.map((q) => [r1(q[0] - x), r1(q[1] - y)]), color: p.color, width: p.width, dash: p.dash, straight: p.straight, highlight: p.highlight };
        break;
      }
      case "connector": {
        const end = (id: string | null, q: Pt) => id ?? [r1(q[0]), r1(q[1])];
        out = {
          from: end(p.from, p.points[0]!), to: end(p.to, p.points[p.points.length - 1]!), route: p.route === "elbow" ? "elbow" : undefined,
          label: p.label || undefined, arrow: p.arrow === "end" ? undefined : p.arrow, dashed: p.dashed || undefined, color: p.color, line: p.line, dash: p.dash, px: p.px,
        };
        break;
      }
      default: {
        const list: Out[] = [];
        at.set(p.id, { x: Math.round(p.x), y: Math.round(p.y), list });
        out = { title: p.title, color: p.color, heading: p.heading, clip: p.clip, ...box, items: list };
      }
    }
    (home?.list ?? top).push(Object.fromEntries(Object.entries({ id: p.id, type: p.type, ...out, ...look }).filter(([, v]) => v !== undefined)));
  }
  return { title, canvas: true, items: top };
}

// ---------------------------------------------------------------- finding

export const byId = (items: Items) => new Map(items.map((p) => [p.id, p]));

/** The picked items and all their frames hold. */
export function withHeld(items: Items, ids: ReadonlySet<string>): Set<string> {
  const out = new Set(ids);
  // A frame comes before what it holds, so one pass is enough.
  for (const p of items) if (p.frame && out.has(p.frame)) out.add(p.id);
  return out;
}

/** Everything in the groups of the picked items. */
export function withGroups(items: Items, ids: Iterable<string>): Set<string> {
  const out = new Set(ids);
  const groups = new Set(items.filter((p) => p.group && out.has(p.id)).map((p) => p.group));
  if (groups.size) for (const p of items) if (p.group && groups.has(p.group) && !p.locked) out.add(p.id);
  return out;
}

const segment = (p: Pt, a: Pt, b: Pt) => {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len)) : 0;
  return Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t);
};
const near = (p: Pt, line: Pt[]) => (line.length === 1 ? Math.hypot(p[0] - line[0]![0], p[1] - line[0]![1]) : Math.min(...line.slice(1).map((q, i) => segment(p, line[i]!, q))));

/**
 * The topmost item at a point, `slack` board units around lines. A frame is picked by its edge or
 * title, not by its inside; an empty outline around other things gives way to what is under it.
 */
export function itemAt(items: Items, p: Pt, slack: number, skip: (it: PItem) => boolean = (it) => !!it.locked): PItem | null {
  const all = byId(items);
  let hollow: PItem | null = null;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (skip(it)) continue;
    const home = it.frame ? (all.get(it.frame) as PFrame | undefined) : undefined;
    if (home?.clip && !inBox(p, home)) continue;
    if (it.type === "connector") {
      if (near(p, it.points) <= slack + (it.line ?? 2) / 2) return it;
      if (it.labelLines.length && Math.abs(p[0] - it.labelAt[0]) < 60 && Math.abs(p[1] - it.labelAt[1]) < (it.labelLines.length * it.px * LINE) / 2) return it;
    } else if (it.type === "stroke") {
      if (inBox(p, it, slack) && near(p, it.points) <= slack + it.width / 2) return it;
    } else if (it.type === "frame") {
      const edge = outlineOf(it);
      const title = it.heading === "above" ? { x: it.x, y: it.y - 30, w: Math.min(it.w, 300), h: 30 } : { x: it.x, y: it.y, w: it.w, h: Math.min(it.h, 56) };
      if (near(p, [...edge, edge[0]!]) <= slack || (it.title && inBox(p, title))) return it;
    } else if (it.type === "shape" && it.fill === "none" && !it.text && inside(p, outlineOf(it))) {
      const edge = outlineOf(it);
      if (near(p, [...edge, edge[0]!]) <= slack) return it;
      hollow ??= it;
    } else if (inside(p, outlineOf(it)) || (it.type !== "shape" && it.type !== "text" && inBox(p, it, 0) && !it.rotation)) return it;
  }
  return hollow;
}

export const inBox = (p: Pt, b: Box, pad = 0) => p[0] >= b.x - pad && p[0] <= b.x + b.w + pad && p[1] >= b.y - pad && p[1] <= b.y + b.h + pad;

/** What a brush over `box` picks: items it touches; a frame only when all of it is inside. */
export function touched(items: Items, box: Box): string[] {
  const hits = (b: Box) => b.x < box.x + box.w && b.x + b.w > box.x && b.y < box.y + box.h && b.y + b.h > box.y;
  const whole = (b: Box) => b.x >= box.x && b.y >= box.y && b.x + b.w <= box.x + box.w && b.y + b.h <= box.y + box.h;
  const lineIn = (pts: Pt[]) => pts.some((q) => inBox(q, box)) || pts.slice(1).some((q, i) => crosses(pts[i]!, q, box));
  return items.filter((p) => {
    if (p.locked) return false;
    if (p.type === "frame") return whole(p);
    if (p.type === "connector" || p.type === "stroke") return lineIn(p.points);
    return hits(boundsOf([p])!);
  }).map((p) => p.id);
}

function crosses(a: Pt, b: Pt, box: Box): boolean {
  let [t0, t1] = [0, 1];
  for (const [p, d, lo, hi] of [[a[0], b[0] - a[0], box.x, box.x + box.w], [a[1], b[1] - a[1], box.y, box.y + box.h]] as const) {
    if (!d) {
      if (p < lo || p > hi) return false;
      continue;
    }
    const [u, v] = [(lo - p) / d, (hi - p) / d];
    t0 = Math.max(t0, Math.min(u, v));
    t1 = Math.min(t1, Math.max(u, v));
  }
  return t0 <= t1;
}

// ---------------------------------------------------------------- changing

/** Connectors with an end on something in `moved` find their way again. */
export function reroute(items: Items, moved: ReadonlySet<string>): Items {
  const all = byId(items);
  return items.map((p) => (p.type === "connector" && ((p.from && moved.has(p.from)) || (p.to && moved.has(p.to))) ? connect(p, p.from, p.points[0]!, p.to, p.points[p.points.length - 1]!, all) : p));
}

/** A connector between two ends, each an item or a point. */
export function connect(c: Omit<PConnector, "points" | "labelAt" | "labelLines" | "x" | "y" | "w" | "h">, from: string | null, a: Pt, to: string | null, b: Pt, all: ReadonlyMap<string, PItem>): PConnector {
  const end = (id: string | null, q: Pt) => (id && all.has(id) ? { id } : { x: q[0], y: q[1] });
  const out = placeConnector({ ...c, from: end(from, a), to: end(to, b) }, all);
  delete out.frame;
  return c.frame ? { ...out, frame: c.frame } : out;
}

/** Applies `f` to the picked items (with what their frames hold), then lets connectors follow. */
function change(items: Items, ids: ReadonlySet<string>, f: (p: PItem) => PItem): Items {
  return reroute(items.map((p) => (ids.has(p.id) ? f(p) : p)), ids);
}

const shifted = <T extends PItem>(p: T, dx: number, dy: number): T => {
  const out = { ...p, x: p.x + dx, y: p.y + dy };
  if (out.type === "stroke" || out.type === "connector") out.points = out.points.map((q) => [q[0] + dx, q[1] + dy]);
  if (out.type === "connector") out.labelAt = [out.labelAt[0] + dx, out.labelAt[1] + dy];
  return out;
};

export function move(items: Items, picked: ReadonlySet<string>, dx: number, dy: number): Items {
  const ids = withHeld(items, picked);
  return change(items, ids, (p) => {
    const q = shifted(p, dx, dy);
    // An end bound to something that stays lets go: the arrow was pulled off it.
    if (q.type === "connector") {
      if (q.from && !ids.has(q.from)) q.from = null;
      if (q.to && !ids.has(q.to)) q.to = null;
    }
    return q;
  });
}

/** Scales the picked items from one box to another. `scaleText`: words grow with their box (a corner), else they wrap in it (a side). */
export function resize(items: Items, picked: ReadonlySet<string>, from: Box, to: Box, scaleText: boolean): Items {
  const [sx, sy] = [to.w / (from.w || 1), to.h / (from.h || 1)];
  const X = (v: number) => to.x + (v - from.x) * sx;
  const Y = (v: number) => to.y + (v - from.y) * sy;
  return change(items, new Set(picked), (p) => {
    if (p.type === "connector") {
      if (p.from && p.to) return p;
      const points = p.points.map((q): Pt => [X(q[0]), Y(q[1])]);
      return { ...p, points, labelAt: midpoint(points), ...spanOf(points, 0) };
    }
    if (p.type === "stroke") {
      const points = p.points.map((q): Pt => [X(q[0]), Y(q[1])]);
      return { ...p, points, ...spanOf(points, p.width / 2) };
    }
    const q = { ...p, x: X(p.x), y: Y(p.y), w: Math.max(4, p.w * sx), h: Math.max(4, p.h * sy) };
    if (q.type === "text") {
      if (!scaleText) return rewrap(q);
      return rewrap({ ...q, px: Math.max(6, Math.min(400, r1(q.px * Math.max(sx, sy)))) });
    }
    return rewrap(q);
  });
}

const spanOf = (pts: Pt[], pad: number): Box => {
  const xs = pts.map((q) => q[0]);
  const ys = pts.map((q) => q[1]);
  const [x, y] = [Math.min(...xs) - pad, Math.min(...ys) - pad];
  return { x, y, w: Math.max(1, Math.max(...xs) + pad - x), h: Math.max(1, Math.max(...ys) + pad - y) };
};

/** A pen, highlighter or straight line through points. */
export const strokeBox = (points: Pt[], width: number): Box => spanOf(points, width / 2);

/** Turns the picked items about a point; frames stay upright and keep what they hold. */
export function rotate(items: Items, picked: ReadonlySet<string>, about: Pt, deg: number): Items {
  return change(items, new Set(picked), (p) => {
    if (p.type === "frame" || p.type === "group") return p;
    if (p.type === "stroke") {
      const points = p.points.map((q) => turn(q, about, deg));
      return { ...p, points, ...spanOf(points, p.width / 2) };
    }
    if (p.type === "connector") {
      const points = p.points.map((q) => turn(q, about, deg));
      return { ...p, points, labelAt: midpoint(points), ...spanOf(points, 0) };
    }
    const c = turn([p.x + p.w / 2, p.y + p.h / 2], about, deg);
    const total = ((((p.rotation ?? 0) + deg) % 360) + 360) % 360;
    const { rotation: _, ...rest } = p;
    return { ...rest, x: c[0] - p.w / 2, y: c[1] - p.h / 2, ...(r1(total) && r1(total) !== 360 ? { rotation: r1(total) } : {}) } as PItem;
  });
}

export function flip(items: Items, picked: ReadonlySet<string>, axis: "x" | "y"): Items {
  const b = boundsOf(items.filter((p) => picked.has(p.id)));
  if (!b) return items;
  const over = (q: Pt): Pt => (axis === "x" ? [2 * b.x + b.w - q[0], q[1]] : [q[0], 2 * b.y + b.h - q[1]]);
  return change(items, new Set(picked), (p) => {
    if (p.type === "stroke") return { ...p, points: p.points.map(over), ...spanOf(p.points.map(over), p.width / 2) };
    if (p.type === "connector") return p.from || p.to ? p : { ...p, points: p.points.map(over), labelAt: over(p.labelAt) };
    if (p.type === "frame" || p.type === "group") return p;
    const c = over([p.x + p.w / 2, p.y + p.h / 2]);
    const q = { ...p, x: c[0] - p.w / 2, y: c[1] - p.h / 2 };
    if (q.rotation) q.rotation = 360 - q.rotation;
    if (q.type === "shape" || q.type === "image") {
      const key = axis === "x" ? "flipX" : "flipY";
      if (q[key]) delete q[key];
      else q[key] = true;
    }
    return q;
  });
}

export function remove(items: Items, picked: ReadonlySet<string>): Items {
  const gone = withHeld(items, picked);
  // An arrow to something that goes keeps its end where it was.
  return tidy(items.filter((p) => !gone.has(p.id)).map((p) => (p.type === "connector" && ((p.from && gone.has(p.from)) || (p.to && gone.has(p.to)))
    ? { ...p, from: p.from && gone.has(p.from) ? null : p.from, to: p.to && gone.has(p.to) ? null : p.to }
    : p)));
}

/** Copies of items under new ids, moved; ends, frames and groups among them follow, others are let go. */
export function copies(src: Items, dx: number, dy: number, id: () => string): PItem[] {
  const ids = new Map(src.map((p) => [p.id, id()]));
  const groups = new Map<string, string>();
  return src.map((p) => {
    const q = { ...shifted(p, dx, dy), id: ids.get(p.id)! };
    if (q.frame) {
      if (ids.has(q.frame)) q.frame = ids.get(q.frame)!;
      else if (dx || dy) delete q.frame;
    }
    if (q.group) {
      if (!groups.has(q.group)) groups.set(q.group, `g-${id()}`);
      q.group = groups.get(q.group)!;
    }
    if (q.type === "connector") {
      q.from = q.from ? (ids.get(q.from) ?? null) : null;
      q.to = q.to ? (ids.get(q.to) ?? null) : null;
    }
    return q;
  });
}

export function order(items: Items, picked: ReadonlySet<string>, to: "front" | "back" | "forward" | "backward"): Items {
  const on = (p: PItem) => picked.has(p.id);
  if (to === "front") return tidy([...items.filter((p) => !on(p)), ...items.filter(on)]);
  if (to === "back") return tidy([...items.filter(on), ...items.filter((p) => !on(p))]);
  const out = [...items];
  const up = to === "forward";
  // One step past the nearest neighbour in the same frame that is not picked itself.
  for (let n = 0; n < out.length; n++) {
    const i = up ? out.length - 1 - n : n;
    const p = out[i]!;
    if (!on(p)) continue;
    let j = i + (up ? 1 : -1);
    while (out[j] && out[j]!.frame !== p.frame) j += up ? 1 : -1;
    if (!out[j] || on(out[j]!)) continue;
    out.splice(i, 1);
    out.splice(j, 0, p);
  }
  return tidy(out);
}

export type Edge = "left" | "center" | "right" | "top" | "middle" | "bottom";
/** The picked items as units: a group moves as one. */
function units(items: Items, picked: ReadonlySet<string>): { ids: Set<string>; box: Box }[] {
  const by = new Map<string, PItem[]>();
  for (const p of items) {
    if (!picked.has(p.id) || (p.type === "connector" && (p.from || p.to)) || (p.frame && picked.has(p.frame))) continue;
    const key = p.group ? `g:${p.group}` : p.id;
    by.set(key, [...(by.get(key) ?? []), p]);
  }
  return [...by.values()].map((l) => ({ ids: new Set(l.map((p) => p.id)), box: boundsOf(l)! }));
}

export function align(items: Items, picked: ReadonlySet<string>, edge: Edge): Items {
  const us = units(items, picked);
  const b = boundsOf(items.filter((p) => us.some((u) => u.ids.has(p.id))));
  if (!b || us.length < 2) return items;
  let out = items;
  for (const { ids, box: u } of us) {
    const dx = edge === "left" ? b.x - u.x : edge === "right" ? b.x + b.w - u.x - u.w : edge === "center" ? b.x + b.w / 2 - u.x - u.w / 2 : 0;
    const dy = edge === "top" ? b.y - u.y : edge === "bottom" ? b.y + b.h - u.y - u.h : edge === "middle" ? b.y + b.h / 2 - u.y - u.h / 2 : 0;
    out = move(out, ids, dx, dy);
  }
  return out;
}

/** The same gap between the picked items, the outer two staying. */
export function distribute(items: Items, picked: ReadonlySet<string>, axis: "x" | "y"): Items {
  const [pos, len] = axis === "x" ? (["x", "w"] as const) : (["y", "h"] as const);
  const us = units(items, picked).sort((a, b) => a.box[pos] + a.box[len] / 2 - b.box[pos] - b.box[len] / 2);
  if (us.length < 3) return items;
  const first = us[0]!.box;
  const last = us[us.length - 1]!.box;
  const gap = (last[pos] + last[len] - first[pos] - us.reduce((s, u) => s + u.box[len], 0)) / (us.length - 1);
  let at = first[pos];
  let out = items;
  for (const { ids, box } of us) {
    const d = at - box[pos];
    out = move(out, ids, axis === "x" ? d : 0, axis === "y" ? d : 0);
    at += box[len] + gap;
  }
  return out;
}

export function group(items: Items, picked: ReadonlySet<string>, name: string | null): Items {
  return items.map((p) => {
    if (!picked.has(p.id)) return p;
    const { group: _, ...rest } = p;
    return (name ? { ...rest, group: name } : rest) as PItem;
  });
}

export function lock(items: Items, picked: ReadonlySet<string>, on: boolean): Items {
  return items.map((p) => {
    if (!picked.has(p.id)) return p;
    const { locked: _, ...rest } = p;
    return (on ? { ...rest, locked: true } : rest) as PItem;
  });
}

/** After a drop: each picked item belongs to the topmost frame its middle is in, or to none. */
export function settle(items: Items, picked: ReadonlySet<string>): Items {
  const inside = withHeld(items, picked);
  const frames = items.filter((p): p is PFrame => p.type === "frame" && !inside.has(p.id));
  const all = byId(items);
  /** Frames around an item; frames in it, itself included. */
  const above = (p: PItem): number => (p.frame ? 1 + above(all.get(p.frame)!) : 0);
  const below = (p: PItem): number => (p.type === "frame" ? 1 + Math.max(0, ...items.filter((q) => q.frame === p.id).map(below)) : 0);
  let changed = false;
  const out = items.map((p) => {
    if (!picked.has(p.id) || (p.frame && picked.has(p.frame)) || (p.type === "connector" && (p.from || p.to))) return p;
    const b = boundsOf([p])!;
    const mid: Pt = [b.x + b.w / 2, b.y + b.h / 2];
    const home = frames.findLast((f) => inBox(mid, f) && (p.type !== "frame" || (f.w * f.h > p.w * p.h && above(f) + 1 + below(p) <= MAX_DEPTH)))?.id;
    if (home === p.frame) return p;
    changed = true;
    const { frame: _, ...rest } = p;
    return (home ? { ...rest, frame: home } : rest) as PItem;
  });
  return changed ? tidy(out) : items;
}

/** New words for an item: a text is measured again, a frame's are its title. */
export function setText(items: Items, id: string, text: string): Items {
  const all = byId(items);
  return items.map((p) => {
    if (p.id !== id) return p;
    if (p.type === "text") {
      // A text wrapped to a width keeps it; one as wide as its words grows with them.
      const wrapped = p.lines.length > p.text.split("\n").length;
      return rewrap({ ...p, text }, wrapped);
    }
    if (p.type === "note" || p.type === "shape") {
      // Its box grows when the words need more, and never shrinks.
      const q = rewrap({ ...p, text });
      return { ...q, h: Math.max(q.h, Math.ceil(q.lines.length * q.px * LINE + (q.type === "note" ? NOTE.pad * 2 : 16))) };
    }
    if (p.type === "connector") return connect({ ...p, label: text }, p.from, p.points[0]!, p.to, p.points[p.points.length - 1]!, all);
    if (p.type === "frame") return { ...p, title: text.replace(/\s+/g, " ").slice(0, 200) };
    return p;
  });
}

export const LINES = { s: 2, m: 3.5, l: 5, xl: 10 } as const;
export const TEXTS = { s: 18, m: 24, l: 36, xl: 44 } as const;
export const LABELS = { s: 18, m: 22, l: 26, xl: 32 } as const;
export type Size = keyof typeof LINES;
const MARKERS = { s: 20, m: 27, l: 40, xl: 49 } as const;
/** An ink as the paper of a note. */
export const paperOf = (ink: Ink): Fill =>
  ink.startsWith("#") ? (ink as Fill) : (({ ink: "yellow", gray: "gray", red: "pink", "light-red": "pink", orange: "orange", yellow: "yellow", green: "green", "light-green": "green", blue: "blue", "light-blue": "blue", purple: "purple", violet: "purple", "light-violet": "purple", white: "white" }) as Record<string, Fill>)[ink] ?? "yellow";

export type Style = { color: Ink; fill: "none" | "paper" | "tint" | "hatch" | "solid"; dash: "solid" | "dashed" | "dotted" | "draw"; size: Size; opacity: number };

/** One item with some of a style, each part where the item has it. */
export function styled(p: PItem, s: Partial<Style>): PItem {
  let q = { ...p };
  if (s.opacity !== undefined) {
    if (s.opacity >= 100) delete q.opacity;
    else q.opacity = Math.max(10, s.opacity);
  }
  if (q.type === "shape") {
    if (s.color) {
      q.stroke = s.color;
      // A shape in one of the page's own fills is drawn from its line colour from now on.
      if (q.color) {
        delete q.color;
        q.fill ??= "tint";
      }
    }
    if (s.fill) {
      q.stroke ??= "ink";
      q.fill = s.fill;
      delete q.color;
    }
    if (s.dash) q.dash = s.dash;
    if (s.size) {
      q.line = LINES[s.size];
      q = rewrap({ ...q, px: LABELS[s.size] });
    }
  } else if (q.type === "note") {
    if (s.color) q.color = paperOf(s.color);
    if (s.size) q = rewrap({ ...q, px: LABELS[s.size] });
  } else if (q.type === "text") {
    if (s.color) q.color = s.color;
    if (s.size) q = rewrap({ ...q, px: TEXTS[s.size] }, q.lines.length > q.text.split("\n").length);
  } else if (q.type === "stroke") {
    if (s.color) q.color = s.color;
    if (s.dash && !q.highlight) q.dash = s.dash;
    if (s.size) q.width = q.highlight ? MARKERS[s.size] : LINES[s.size] + (q.straight ? 0 : 1);
  } else if (q.type === "connector") {
    if (s.color) q.color = s.color;
    if (s.dash) {
      q.dash = s.dash;
      q.dashed = false;
    }
    if (s.size) q.line = LINES[s.size];
  }
  return q;
}

export function style(items: Items, picked: ReadonlySet<string>, s: Partial<Style>): Items {
  return items.map((p) => (picked.has(p.id) ? styled(p, s) : p));
}

/** The style the picked items share, part by part; what differs or does not apply is left out. */
export function styleOf(items: Items, picked: ReadonlySet<string>): Partial<Style> {
  const nearest = (v: number, of: Record<Size, number>) => (Object.keys(of) as Size[]).reduce((a, b) => (Math.abs(of[b] - v) < Math.abs(of[a] - v) ? b : a));
  const each = items.filter((p) => picked.has(p.id) && p.type !== "image" && p.type !== "frame" && p.type !== "group").map((p): Partial<Style> => {
    const opacity = p.opacity ?? 100;
    if (p.type === "shape") return { opacity, ...(p.stroke ? { color: p.stroke } : {}), ...(p.fill ? { fill: p.fill } : {}), dash: p.dash ?? "solid", size: nearest(p.line ?? 2, LINES) };
    if (p.type === "text") return { opacity, color: p.color, size: nearest(p.px, TEXTS) };
    if (p.type === "note") return { opacity, size: nearest(p.px, LABELS) };
    if (p.type === "stroke") return { opacity, color: p.color, ...(p.highlight ? {} : { dash: p.dash ?? "solid" }), size: nearest(p.width, p.highlight ? MARKERS : LINES) };
    if (p.type === "connector") return { opacity, color: p.color, dash: p.dash ?? (p.dashed ? "dashed" : "solid"), size: nearest(p.line ?? 2, LINES) };
    return {};
  });
  const out: Partial<Style> = {};
  for (const key of ["color", "fill", "dash", "size", "opacity"] as const) {
    const vals = new Set(each.map((s) => s[key]).filter((v) => v !== undefined));
    if (vals.size === 1) Object.assign(out, { [key]: [...vals][0] });
  }
  return out;
}

// ---------------------------------------------------------------- drawing

/** Points of a drawn line without those that add nothing: nearer than `eps` to the line through the rest. */
export function thin(points: Pt[], eps: number): Pt[] {
  if (points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const todo: [number, number][] = [[0, points.length - 1]];
  while (todo.length) {
    const [a, b] = todo.pop()!;
    let [far, at] = [eps, -1];
    for (let i = a + 1; i < b; i++) {
      const d = segment(points[i]!, points[a]!, points[b]!);
      if (d > far) [far, at] = [d, i];
    }
    if (at < 0) continue;
    keep[at] = 1;
    todo.push([a, at], [at, b]);
  }
  return points.filter((_, i) => keep[i]);
}

/** Items a line from `a` to `b` touches: what the eraser rubs out. */
export function crossed(items: Items, a: Pt, b: Pt, slack: number): string[] {
  const out: string[] = [];
  const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / Math.max(1, slack)));
  for (let i = 0; i <= Math.min(steps, 200); i++) {
    const f = i / Math.min(steps, 200);
    const it = itemAt(items, [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], slack);
    if (it && !out.includes(it.id)) out.push(it.id);
  }
  return out;
}

/** A turned box resized in its own directions: `to` as if it were upright, moved so its fixed side stays where it is. */
export function unturned(from: Box, to: Box, deg: number): Pt {
  const c: Pt = [from.x + from.w / 2, from.y + from.h / 2];
  const mid: Pt = [to.x + to.w / 2, to.y + to.h / 2];
  const real = turn(mid, c, deg);
  return [real[0] - mid[0], real[1] - mid[1]];
}

export type Snap = { dx: number; dy: number; lines: [Pt, Pt][] };
/** The nudge that lines `box`'s edges or middle up with another box's, within `reach`, and the lines to show for it. */
export function snap(box: Box, others: readonly Box[], reach: number): Snap {
  const xs = (b: Box) => [b.x, b.x + b.w / 2, b.x + b.w];
  const ys = (b: Box) => [b.y, b.y + b.h / 2, b.y + b.h];
  const best = (mine: number[], pick: (b: Box) => number[]) => {
    let d: number | null = null;
    for (const o of others) for (const c of pick(o)) for (const m of mine) if (Math.abs(c - m) <= reach && (d === null || Math.abs(c - m) < Math.abs(d))) d = c - m;
    return d ?? 0;
  };
  const dx = best(xs(box), xs);
  const dy = best(ys(box), ys);
  const at = { ...box, x: box.x + dx, y: box.y + dy };
  const lines: [Pt, Pt][] = [];
  const same = (a: number, b: number) => Math.abs(a - b) < 0.01;
  for (const o of others) {
    for (const v of xs(at)) if (xs(o).some((c) => same(c, v))) lines.push([[v, Math.min(at.y, o.y)], [v, Math.max(at.y + at.h, o.y + o.h)]]);
    for (const v of ys(at)) if (ys(o).some((c) => same(c, v))) lines.push([[Math.min(at.x, o.x), v], [Math.max(at.x + at.w, o.x + o.w), v]]);
  }
  return { dx, dy, lines: lines.slice(0, 12) };
}
