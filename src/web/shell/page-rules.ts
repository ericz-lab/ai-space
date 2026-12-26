import { CARD_SIZE, DASHBOARD_COLUMNS, type DashboardItem } from "../../space/dashboards/types.ts";
import { type Placed, atItsTurn, byPlace, freePlace, meet } from "./canvas-rules.ts";

/**
 * A dashboard's page of fixed width without the page itself (docs/dashboards.md#the-page): four columns,
 * whole cells, and every card as high up as the cards above it leave.
 */

/** A half goes down, so cards that stood beside each other still find room there. */
const near = (v: number) => Math.ceil(v - 0.5) + 0;
const whole = (v: number, max: number) => Math.max(1, Math.min(max, Math.round(v)));
const sized = <T extends { w: number; h: number }>(i: T): T => ({ ...i, w: whole(near(i.w), DASHBOARD_COLUMNS), h: whole(near(i.h), CARD_SIZE.h) });
const within = (v: number, max: number) => Math.max(0, Math.min(max, Math.round(v)));

const outside = (i: Placed) => i.x < 0 || i.x + i.w > DASHBOARD_COLUMNS;

/** The cards one after the other, each in its columns; one that stands outside them goes where it comes highest. */
function settle(order: Placed[]): Map<string, Placed> {
  const ends = Array.from({ length: DASHBOARD_COLUMNS }, () => 0);
  const top = (x: number, w: number) => Math.max(...ends.slice(x, x + w));
  const there = new Map<string, Placed>();
  for (const i of order) {
    let x = i.x;
    if (outside(i)) {
      x = 0;
      for (let at = 1; at + i.w <= DASHBOARD_COLUMNS; at++) if (top(at, i.w) < top(x, i.w)) x = at;
    }
    const y = top(x, i.w);
    ends.fill(y + i.h, x, x + i.w);
    there.set(i.id, { ...i, x, y });
  }
  return there;
}

/**
 * Every card on the page. A place saved on the canvas is brought into the columns in reading order, by
 * whole cells; a card without one takes the first free place then.
 */
export function onPage(items: DashboardItem[]): Placed[] {
  const given = items.flatMap((i) => (i.x === undefined || i.y === undefined ? [] : [{ ...i, x: i.x, y: i.y }]));
  const left = Math.min(...given.map((i) => i.x)), right = Math.max(...given.map((i) => i.x + i.w));
  // Cards that fit beside each other but stand off the columns move over together.
  const by = (left < 0 || right > DASHBOARD_COLUMNS) && right - left <= DASHBOARD_COLUMNS ? left : 0;
  const order = given.map((i) => sized({ ...i, x: near(i.x - by), y: near(i.y) })).sort(byPlace);
  // Where most stand outside, the columns of the few others would only leave holes: all go by the order alone.
  const scattered = order.filter(outside).length > order.length / 2;
  const there = settle(scattered ? order.map((i) => ({ ...i, x: -1 })) : order);
  for (const i of items) {
    if (there.has(i.id)) continue;
    const it = sized(i);
    there.set(i.id, { ...it, ...freePlace([...there.values()], it) });
  }
  return items.map((i) => there.get(i.id)!);
}

/** `to` among the cards, after those `above` says stay over it, and at its new turn in the reading order. */
function among(items: Placed[], to: Placed, above: (o: Placed) => boolean): Placed[] {
  const others = items.filter((i) => i.id !== to.id);
  const order = [...others].sort(byPlace);
  const there = settle([...order.filter(above), to, ...order.filter((o) => !above(o))]);
  const same = (i: Placed) => {
    const n = there.get(i.id)!;
    return n.x === i.x && n.y === i.y && n.w === i.w && n.h === i.h;
  };
  if (items.every(same)) return items;
  return atItsTurn(others.map((i) => there.get(i.id)!), there.get(to.id)!);
}

/** The card `id` with its corner at `x`, `y`: past a card when it is past that one's middle. */
export function putOnPage(items: Placed[], id: string, x: number, y: number): Placed[] {
  const was = items.find((i) => i.id === id);
  if (!was) return items;
  const to = { ...was, x: within(x, DASHBOARD_COLUMNS - was.w), y: Math.max(0, y) };
  const under = (o: Placed, i: Placed) => o.x < i.x + i.w && i.x < o.x + o.w;
  return among(items, to, (o) => {
    if (!under(o, to)) return o.y < to.y;
    // A card that was below is passed by the lower edge, any other by the upper one.
    const below = under(o, was) && o.y >= was.y + was.h;
    return o.y + o.h / 2 <= to.y + (below ? to.h : 0);
  });
}

/** The card `id` pulled to a size: it stays where it is, and what it reaches goes under it. */
export function sizeOnPage(items: Placed[], id: string, w: number, h: number): Placed[] {
  const was = items.find((i) => i.id === id);
  if (!was) return items;
  const to = { ...was, w: whole(w, DASHBOARD_COLUMNS - was.x), h: whole(h, CARD_SIZE.h) };
  return among(items, to, (o) => o.y < to.y && !meet(o, to));
}

/** One step of an arrow key: a column to the side, or past the next card above or below. */
export function stepOnPage(items: Placed[], id: string, dx: number, dy: number): Placed[] {
  const i = items.find((x) => x.id === id);
  if (!i) return items;
  if (dx) return putOnPage(items, id, i.x + dx, i.y);
  const beside = items.filter((o) => o.id !== id && o.x < i.x + i.w && i.x < o.x + o.w);
  const next = dy < 0 ? beside.filter((o) => o.y < i.y).sort(byPlace).at(-1) : beside.filter((o) => o.y > i.y).sort(byPlace)[0];
  return next ? putOnPage(items, id, i.x, dy < 0 ? next.y : next.y + next.h - i.h) : items;
}
