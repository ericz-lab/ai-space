import { CANVAS_REACH, CARD_SIZE, CELL_STEP, DASHBOARD_COLUMNS, type DashboardItem } from "../../space/dashboards/types.ts";

/** A dashboard's canvas without the page (docs/dashboards.md#the-page): where cards stand, how they give way, and the view on them. */

/** A column and a row with the gap after them, in px at 100%; board.css has the gap. */
export const CELL = { w: 280, h: 148 };
export const CARD_GAP = 16;

export type Placed = DashboardItem & { x: number; y: number };
type Box = { x: number; y: number; w: number; h: number };

export const meet = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
/** From the top, and from the left in a row. */
export const byPlace = (a: { x: number; y: number }, b: { x: number; y: number }) => a.y - b.y || a.x - b.x;
const step = (v: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(v / CELL_STEP) * CELL_STEP));
const reach = (v: number) => step(v, -CANVAS_REACH, CANVAS_REACH);

/**
 * Every card with a place: one without takes the first free one in the four columns, from the top. Cards
 * that lie over each other, after a command gave one a size or a place, come apart.
 */
export function placed(items: DashboardItem[]): Placed[] {
  const there: Placed[] = items.flatMap((i) => (i.x === undefined || i.y === undefined ? [] : [{ ...i, x: i.x, y: i.y }]));
  const all = items.map((i) => {
    if (i.x !== undefined && i.y !== undefined) return { ...i, x: i.x, y: i.y };
    const it = { ...i, ...freePlace(there, i) };
    there.push(it);
    return it;
  });
  return giveWay(all);
}

/** The first free place in the four columns, from the top. */
export function freePlace(there: Box[], size: { w: number; h: number }): { x: number; y: number } {
  const xs = [...new Set([0, ...there.map((b) => b.x + b.w)])].filter((x) => x === 0 || (x > 0 && x + size.w <= DASHBOARD_COLUMNS)).sort((a, b) => a - b);
  const ys = [...new Set([0, ...there.map((b) => b.y + b.h)])].filter((y) => y >= 0).sort((a, b) => a - b);
  for (const y of ys) for (const x of xs) if (!there.some((b) => meet(b, { x, y, ...size }))) return { x, y };
  return { x: 0, y: 0 }; // not reached: below the lowest card is free
}

/** The card `id` stays where it is; the ones it or a card before them covers move down. */
function giveWay(items: Placed[], id?: string): Placed[] {
  const first = items.find((i) => i.id === id);
  const stand = new Map(first ? [[first.id, first]] : []);
  for (const i of items.filter((x) => x.id !== id).sort(byPlace)) {
    let at = i;
    for (let hit; (hit = [...stand.values()].find((b) => meet(b, at))); ) at = { ...at, y: hit.y + hit.h };
    stand.set(i.id, at);
  }
  return items.map((i) => stand.get(i.id)!);
}

/** The card `id` with its corner at `x`, `y`, and at its new turn in the reading order. */
export function putAt(items: Placed[], id: string, x: number, y: number): Placed[] {
  const it = items.find((i) => i.id === id);
  if (!it) return items;
  const to = { ...it, x: reach(x), y: reach(y) };
  if (to.x === it.x && to.y === it.y) return items;
  return giveWay(atItsTurn(items.filter((i) => i.id !== id), to), id);
}

/** `others` with `it` before the first card that comes after its place. */
export function atItsTurn(others: Placed[], it: Placed): Placed[] {
  const next = others.findIndex((o) => byPlace(o, it) > 0);
  return others.toSpliced(next < 0 ? others.length : next, 0, it);
}

export function sizeTo(items: Placed[], id: string, w: number, h: number): Placed[] {
  return giveWay(items.map((i) => (i.id === id ? { ...i, w: step(w, CARD_SIZE.min, CARD_SIZE.w), h: step(h, CARD_SIZE.min, CARD_SIZE.h) } : i)), id);
}

/**
 * A widget is drawn for one of four boxes (its size class) and as large as that box fits the card. In
 * cells narrower than usual it stays large enough to read, and its lines get shorter instead.
 */
const LEAST_NARROW = 0.85;
const DRAWN = [["1x1", 1, 2], ["2x1", 2, 2], ["1x2", 1, 4], ["2x2", 2, 4]] as const;
export function drawnFor(w: number, h: number, cell = CELL): { size: string; scale: number } {
  const px = (cells: number, one: number) => cells * one - CARD_GAP;
  const all = DRAWN.map(([size, bw, bh]) => {
    const wide = px(w, cell.w) / px(bw, CELL.w), high = px(h, cell.h) / px(bh, CELL.h);
    const usual = Math.min(px(w, CELL.w) / px(bw, CELL.w), high);
    return { size, scale: Math.max(Math.min(wide, high), Math.min(usual, LEAST_NARROW)), off: Math.abs(Math.log(wide)) + Math.abs(Math.log(high)) };
  });
  // One that need not shrink, and of those the one nearest in shape and size.
  const fits = all.filter((x) => x.scale >= 1);
  const best = (fits.length ? fits : all).reduce((a, b) => (b.off < a.off ? b : a));
  return { size: best.size, scale: Math.max(0.5, Math.min(3, best.scale)) };
}

/** A card's box in px at 100%, for cells of that size. */
export type PxBox = { left: number; top: number; width: number; height: number };
export const boxOf = (i: Box, cell = CELL): PxBox => ({ left: i.x * cell.w, top: i.y * cell.h, width: i.w * cell.w - CARD_GAP, height: i.h * cell.h - CARD_GAP });

// ---------------------------------------------------------------- the view

/** Canvas px `p` stands at `p * z + x` (`y`) in the window. */
export type View = { x: number; y: number; z: number };
export const ZOOM = { min: 0.2, max: 3 };
const zoomWithin = (z: number) => Math.max(ZOOM.min, Math.min(ZOOM.max, z));

/** Zoomed to `z` while what is under `px`, `py` stays there. */
export function zoomAt(v: View, z: number, px: number, py: number): View {
  const to = zoomWithin(z), by = to / v.z;
  return { x: px - (px - v.x) * by, y: py - (py - v.y) * by, z: to };
}

type Size = { width: number; height: number };
function bounds(items: Placed[]) {
  const all = items.map((i) => boxOf(i));
  const left = Math.min(...all.map((b) => b.left)), top = Math.min(...all.map((b) => b.top));
  return { left, top, width: Math.max(...all.map((b) => b.left + b.width)) - left, height: Math.max(...all.map((b) => b.top + b.height)) - top };
}

/**
 * The view on every card, from the top left: as wide as the window and never larger than 100%; `whole`
 * makes the height fit too.
 */
export function viewOn(items: Placed[], win: Size, pad: number, whole = false): View {
  if (!items.length || win.width <= 0) return { x: pad, y: pad, z: 1 };
  const b = bounds(items);
  const wide = (win.width - 2 * pad) / b.width, high = (win.height - 2 * pad) / b.height;
  const z = zoomWithin(Math.min(1, wide, whole ? high : 1));
  return { x: pad - b.left * z, y: pad - b.top * z, z };
}

/** Some of the cards stays in the window, so nobody gets lost on the empty canvas. */
export function keepInSight(v: View, items: Placed[], win: Size): View {
  if (!items.length || win.width <= 0) return v;
  const b = bounds(items), edge = 80;
  const within = (at: number, from: number, size: number, room: number) => Math.max(Math.min(edge, room) - (from + size) * v.z, Math.min(room - Math.min(edge, room) - from * v.z, at));
  return { ...v, x: within(v.x, b.left, b.width, win.width), y: within(v.y, b.top, b.height, win.height) };
}

/** Moved as little as shows the card whole, or its top left when it is larger than the window. */
export function showing(v: View, i: Placed, win: Size, pad: number): View {
  const b = boxOf(i);
  const into = (at: number, from: number, size: number, room: number) => Math.max(pad - from * v.z, Math.min(at, room - pad - (from + size) * v.z));
  return { ...v, x: into(v.x, b.left, b.width, win.width), y: into(v.y, b.top, b.height, win.height) };
}
