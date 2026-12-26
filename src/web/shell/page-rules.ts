import { CARD_SIZE, DASHBOARD_COLUMNS, type DashboardItem, parseRef } from "../../space/dashboards/types.ts";
import { type Placed, atItsTurn, byPlace, meet } from "./canvas-rules.ts";

/**
 * A dashboard's page of fixed width without the page itself (docs/dashboards.md#the-page): four columns
 * and whole rows, every card as high up as the cards above it leave. An icon takes half a column; any
 * other card takes whole ones and starts at one, or half a column on where a card before it ends there.
 */

const HALF = 0.5;
/** A half goes down, so cards that stood beside each other still find room there. */
const near = (v: number, unit = 1) => Math.ceil(v / unit - 0.5) * unit + 0;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const isWhole = (x: number) => Number.isInteger(x);

/** An app at its smallest, or a link to a dashboard, which has nothing more to show. */
function isIcon(i: Pick<DashboardItem, "ref" | "w" | "h">): boolean {
  const kind = parseRef(i.ref)?.kind;
  return kind === "dashboard" || (kind === "app" && i.w <= 1 && i.h <= 1);
}

/** The size on the page. In one row only a conversation can be read: a widget is drawn for two, an app and a component have a head. */
function sized<T extends DashboardItem>(i: T): T {
  if (isIcon(i)) return { ...i, w: HALF, h: 1 };
  return { ...i, w: clamp(near(i.w), 1, DASHBOARD_COLUMNS), h: clamp(near(i.h), parseRef(i.ref)?.kind === "conversation" ? 1 : 2, CARD_SIZE.h) };
}

const inColumns = (x: number, w: number) => x >= 0 && x + w <= DASHBOARD_COLUMNS;
const outside = (i: Placed) => !inColumns(i.x, i.w);
/** Whether a card ends at `x` in one of the rows from `y`. */
const endsAt = (cards: Iterable<Placed>, x: number, y: number, h: number) => [...cards].some((o) => o.x + o.w === x && o.y < y + h && y < o.y + o.h);
/** Where a card may start, from the left. */
const starts = (i: Placed) => Array.from({ length: (DASHBOARD_COLUMNS - i.w) / HALF + 1 }, (_, n) => n * HALF);

/**
 * The cards one after the other. One that stood right beside another still does; one that stands outside
 * the columns goes where it comes highest. `was`: where they stood and how large, before they were sized.
 */
function settle(order: Placed[], was: Map<string, Placed> = new Map(order.map((i) => [i.id, i]))): Map<string, Placed> {
  const ends = Array.from({ length: DASHBOARD_COLUMNS / HALF }, () => 0);
  const top = (x: number, w: number) => Math.max(...ends.slice(x / HALF, (x + w) / HALF));
  const there = new Map<string, Placed>();
  for (const i of order) {
    const from = was.get(i.id)!;
    const fits = (x: number) => inColumns(x, i.w) && (isIcon(i) || isWhole(x) || endsAt(there.values(), x, top(x, i.w), i.h));
    const before = [...there.keys()]
      .map((id) => was.get(id)!)
      .filter((o) => o.x + o.w <= from.x && from.x - o.x - o.w < HALF && o.y < from.y + from.h && from.y < o.y + o.h)
      .sort((a, b) => b.x + b.w - a.x - a.w)[0];
    const next = before && there.get(before.id)!;
    const own = next && !outside({ ...i, x: next.x + next.w }) ? [next.x + next.w, i.x] : [i.x];
    let at = own.flatMap((x) => [x, Math.floor(x), Math.ceil(x)]).filter(fits);
    if (outside({ ...i, x: own[0]! }) || !at.length) at = starts(i).filter(fits);
    const x = at.reduce((a, b) => (top(b, i.w) < top(a, i.w) ? b : a));
    const y = top(x, i.w);
    ends.fill(y + i.h, x / HALF, (x + i.w) / HALF);
    there.set(i.id, { ...i, x, y });
  }
  return there;
}

/** The first place, from the top, where nothing stands and the card would not rise. */
function free(there: Placed[], i: Placed): Placed {
  for (const y of [...new Set([0, ...there.map((o) => o.y + o.h)])].sort((a, b) => a - b)) {
    for (const x of starts(i)) {
      const it = { ...i, x, y };
      if (!isIcon(i) && !isWhole(x) && !endsAt(there, x, y, i.h)) continue;
      if (!there.some((o) => meet(o, it)) && (y === 0 || there.some((o) => meet(o, { ...it, y: y - 1 })))) return it;
    }
  }
  return { ...i, x: 0, y: 0 }; // not reached: below the lowest card is free
}

/**
 * Every card on the page. A place saved on the canvas is brought into the columns in reading order; a
 * card without one takes the first free place then.
 */
export function onPage(items: DashboardItem[]): Placed[] {
  const given = items.flatMap((i) => (i.x === undefined || i.y === undefined ? [] : [{ ...i, x: i.x, y: i.y }]));
  const left = Math.min(...given.map((i) => i.x)), right = Math.max(...given.map((i) => i.x + i.w));
  // Cards that fit beside each other but stand off the columns move over together.
  const by = (left < 0 || right > DASHBOARD_COLUMNS) && right - left <= DASHBOARD_COLUMNS ? left : 0;
  const order = given
    .map((i) => {
      const s = sized(i), x = i.x - by;
      // A half that is one already may stand: settle looks at what ends there.
      return { ...s, x: isIcon(s) || isWhole(x / HALF) ? near(x, HALF) : near(x), y: near(i.y) };
    })
    .sort(byPlace);
  // Where most stand outside, the columns of the few others would only leave holes: all go by the order alone.
  const scattered = order.filter(outside).length > order.length / 2;
  const there = scattered ? settle(order.map((i) => ({ ...i, x: -1 }))) : settle(order, new Map(given.map((i) => [i.id, i])));
  for (const i of items) if (!there.has(i.id)) there.set(i.id, free([...there.values()], { ...sized(i), x: 0, y: 0 }));
  return items.map((i) => there.get(i.id)!);
}

/** `to` among `others`, after those `above` says stay before it, and at its new turn in the reading order. */
function among(items: Placed[], others: Placed[], to: Placed, above: (o: Placed) => boolean): Placed[] {
  const order = [...others].sort(byPlace);
  const there = settle([...order.filter(above), to, ...order.filter((o) => !above(o))]);
  const same = (i: Placed) => {
    const n = there.get(i.id)!;
    return n.x === i.x && n.y === i.y && n.w === i.w && n.h === i.h;
  };
  if (items.every(same)) return items;
  return atItsTurn(others.map((i) => there.get(i.id)!), there.get(to.id)!);
}

/** The card `id` with its corner at `x`, `y`: past a card when it is past that one's middle; an icon goes in between those in a row. */
export function putOnPage(items: Placed[], id: string, x: number, y: number): Placed[] {
  const was = items.find((i) => i.id === id);
  if (!was) return items;
  const icon = isIcon(was), max = DASHBOARD_COLUMNS - was.w, row = Math.max(0, Math.round(y));
  let others = items.filter((i) => i.id !== id);
  const half = clamp(Math.round(x / HALF) * HALF, 0, max);
  const to = { ...was, x: icon || endsAt(others, half, row, 1) ? half : clamp(Math.round(x), 0, Math.floor(max)), y: Math.max(0, y) };
  if (icon) {
    others = closeUp(others, was);
    to.x = beside(others, to.x, row);
    const room = makeRoom(others, to.x, row);
    if (room) return among(items, room, { ...to, y: row }, (o) => byPlace(o, { x: to.x, y: row }) < 0);
  }
  const under = (o: Placed, i: Placed) => o.x < i.x + i.w && i.x < o.x + o.w;
  return among(items, others, to, (o) => {
    if (!under(o, to)) return byPlace(o, to) < 0;
    // A card that was below is passed by the lower edge, any other by the upper one.
    const below = under(o, was) && o.y >= was.y + was.h;
    return o.y + o.h / 2 <= to.y + (below ? to.h : 0);
  });
}

/** What came right after the icon that left comes nearer: icons, and a card that gets back to a whole column. */
function closeUp(others: Placed[], left: Placed): Placed[] {
  let all = others;
  for (let x = left.x + left.w, o; (o = all.find((c) => c.y === left.y && c.x === x)); x += o.w) {
    const it = o, to = { ...o, x: o.x - left.w };
    if ((!isIcon(o) && isWhole(o.x)) || all.some((c) => c !== it && meet(c, to))) break;
    all = all.map((c) => (c === it ? to : c));
  }
  return all;
}

/** An icon goes before or after a card one column wide that has its top in `row`, never over its middle; and before one it fills the gap that is there. */
function beside(others: Placed[], x: number, row: number): number {
  const card = others.find((o) => !isIcon(o) && o.w === 1 && o.y === row && o.x <= x && x < o.x + o.w);
  if (!card) return x;
  const after = card.x + card.w;
  if (x > card.x && after < DASHBOARD_COLUMNS) return after;
  const gap = { x: card.x - HALF, y: row, w: HALF, h: 1 };
  return gap.x >= 0 && !others.some((o) => meet(o, gap)) ? gap.x : card.x;
}

/**
 * Room for an icon at `x` in `row`, when a card starts there: it and the ones right after it move half a
 * column over. Without room at their end only the icons do, and the last of them goes to where there is.
 */
function makeRoom(others: Placed[], x: number, row: number): Placed[] | null {
  const run: Placed[] = [];
  for (let at = x, o; (o = others.find((c) => c.x === at && c.y === row)); at += o.w) run.push(o);
  if (!run.length) return null;
  const over = (o: Placed) => ({ ...o, x: o.x + HALF });
  const rest = others.filter((o) => !run.includes(o));
  if (run.every((o) => !outside(over(o)) && !rest.some((r) => meet(r, over(o))))) return others.map((o) => (run.includes(o) ? over(o) : o));
  const wide = run.findIndex((o) => !isIcon(o)), icons = wide < 0 ? run : run.slice(0, wide);
  if (!icons.length) return null;
  return others.map((o) => (o === icons.at(-1) ? { ...o, x: -1, y: row + 1 } : icons.includes(o) ? over(o) : o));
}

/** The card `id` pulled to a size: it stays where it is, and what it reaches goes under it. */
export function sizeOnPage(items: Placed[], id: string, w: number, h: number): Placed[] {
  const was = items.find((i) => i.id === id);
  if (!was) return items;
  const s = sized({ ...was, w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) });
  const x = Math.min(was.x, DASHBOARD_COLUMNS - Math.min(1, s.w));
  const to = { ...s, x, w: isIcon(s) ? s.w : Math.min(s.w, Math.floor(DASHBOARD_COLUMNS - x)) };
  return among(items, items.filter((i) => i.id !== id), to, (o) => byPlace(o, to) < 0 && !meet(o, to));
}

/** One step of an arrow key: a column to the side, half of one for an icon, or past the next card above or below. */
export function stepOnPage(items: Placed[], id: string, dx: number, dy: number): Placed[] {
  const i = items.find((x) => x.id === id);
  if (!i) return items;
  if (dx) {
    // On until something changes: an icon goes past a whole card.
    for (let x = i.x + dx * (isIcon(i) ? HALF : 1); inColumns(x, i.w); x += dx * HALF) {
      const to = putOnPage(items, id, x, i.y);
      if (to !== items) return to;
    }
    return items;
  }
  const beside = items.filter((o) => o.id !== id && o.x < i.x + i.w && i.x < o.x + o.w);
  const next = dy < 0 ? beside.filter((o) => o.y < i.y).sort(byPlace).at(-1) : beside.filter((o) => o.y > i.y).sort(byPlace)[0];
  return next ? putOnPage(items, id, i.x, dy < 0 ? next.y : next.y + next.h - i.h) : items;
}
