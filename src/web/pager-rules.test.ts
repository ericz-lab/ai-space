import { expect, test } from "bun:test";
import { crosses, downwards, EdgePull, missedTurn, SwipeGoal, turns, WheelGesture } from "./pager-rules.ts";

/** One trackpad swipe: the fingers, then (faster at first than their last event) the momentum. */
const FINGERS = [2, 6, 12, 18, 24, 30, 30, 25, 20, 15, 10];
const momentum = (n: number) => Array.from({ length: n }, (_, i) => 25 * 0.95 ** i);

function play(swipes: { dir: number; tail: number }[], dy = 0) {
  const g = new WheelGesture();
  const turns: number[] = [];
  let at = 1000;
  for (const s of swipes) {
    let first = true;
    for (const d of [...FINGERS, ...momentum(s.tail)]) {
      at += 16;
      g.feed(d * s.dir, d * dy, at, first);
      first = false;
      const turn = missedTurn(g, at);
      if (turn) {
        g.done = true;
        turns.push(turn);
      }
    }
    at += 40;
  }
  return turns;
}

test("a swipe nothing scrolled for turns one page, its momentum none", () => {
  expect(play([{ dir: 1, tail: 80 }])).toEqual([1]);
  expect(play([{ dir: -1, tail: 80 }])).toEqual([-1]);
});

test("swipes in a row, each into the last one's momentum, turn a page each", () => {
  expect(play([{ dir: 1, tail: 25 }, { dir: 1, tail: 25 }, { dir: 1, tail: 80 }, { dir: -1, tail: 80 }])).toEqual([1, 1, 1, -1]);
});

test("a vertical or a diagonal scroll turns none", () => {
  expect(play([{ dir: 1, tail: 80 }], 3)).toEqual([]);
  expect(play([{ dir: 1, tail: 80 }], 0.8)).toEqual([]);
});

test("the browser has time to scroll for a gesture first", () => {
  const g = new WheelGesture();
  g.feed(100, 0, 1000, true);
  expect(missedTurn(g, 1000)).toBe(0);
  g.feed(100, 0, 1090, false);
  expect(missedTurn(g, 1090)).toBe(1);
});

test("momentum is told from fingers that keep their speed", () => {
  const g = new WheelGesture();
  let at = 0;
  for (let i = 0; i < 30; i++) expect(g.feed(4, 0, (at += 16), i === 0)).toBe(i === 0);
  expect(g.coasting).toBe(false);
  for (const d of momentum(12)) g.feed(d, 0, (at += 16), false);
  expect(g.coasting).toBe(true);
  expect(g.feed(3, 0, at + 16, true)).toBe(true);
  expect(g.coasting).toBe(false);
  expect(g.x).toBe(3);
  // Input that never says where a gesture begins: after a pause.
  expect(g.feed(3, 0, at + 700, false)).toBe(true);
});

test("the pull follows the fingers without shaking, stretches less the further it goes, and goes back", () => {
  const p = new EdgePull();
  expect(p.step(16, 0, 1000)).toBe(0);
  // Towards the library (negative deltas) the row is drawn to the right. Two frames to an event.
  const xs: number[] = [];
  let at = 0;
  for (const d of FINGERS) {
    p.add(-d, at);
    for (let i = 0; i < 2; i++) xs.push(p.step(8, (at += 8), 1000));
  }
  expect(xs.every((x, i) => !i || x >= xs[i - 1]!)).toBe(true);
  expect(xs.at(-1)!).toBeGreaterThan(60);
  expect(xs.at(-1)!).toBeLessThan(192);
  p.release();
  const out: number[] = [];
  while (p.active && out.length < 200) out.push(p.step(8, (at += 8), 1000));
  expect(p.active).toBe(false);
  expect(out.slice(6).every((x, i, all) => !i || x <= all[i - 1]!)).toBe(true);
  expect(out.length * 8).toBeLessThan(800);

  p.add(50000, at);
  expect(p.step(1000, at, 1000)).toBeGreaterThan(-1000);
});

test("fingers that stop let the pull go; a move the other way takes it back and nothing beyond", () => {
  const p = new EdgePull();
  p.add(40, 0);
  const held = p.step(100, 100, 1000);
  expect(held).toBeLessThan(-15);
  expect(p.step(100, 300, 1000)).toBeGreaterThan(held);
  p.add(40, 300);
  p.back(-10);
  expect(p.active).toBe(true);
  p.back(-500);
  for (let i = 0; i < 30; i++) p.step(16, 300 + i * 16, 1000);
  expect(p.active).toBe(false);
});

test("a swipe that catches the row on its way goes one page past where it was going", () => {
  const g = new SwipeGoal();
  const right = { x: 300, y: 10 };
  const left = { x: -300, y: 10 };
  // From rest every page will do: the browser turns one.
  g.begin({ x: 0, y: 0 }, 1, true, 5);
  expect(g.aim(right, 1.2, 5)).toBeNull();
  // Caught before page 2, on the way there: page 3 at least. Not before its direction is clear.
  g.begin(right, 2, false, 5);
  expect(g.aim({ x: 4, y: 0 }, 1.5, 5)).toBeNull();
  expect(g.aim({ x: 40, y: 60 }, 1.5, 5)).toBeNull();
  expect(g.aim(right, 1.5, 5)).toEqual({ page: 3, dir: 1 });
  // Past page 2 the next one is page 3 anyway.
  expect(g.aim(right, 2.1, 5)).toBeNull();
  // Two more: the last page, and no further.
  g.begin(right, 2, false, 5);
  expect(g.aim(right, 2.4, 5)).toEqual({ page: 4, dir: 1 });
  g.begin(right, 3, false, 5);
  expect(g.aim(right, 3.4, 5)).toEqual({ page: 4, dir: 1 });
  // Turned round before it got there: back from page 4 is page 3, the next page on the way already.
  expect(g.aim(left, 3.4, 5)).toBeNull();
  // A touch that only stopped it changes nothing.
  g.begin({ x: 1, y: 0 }, 3, false, 5);
  expect(g.goal).toBe(4);
  // Caught while an arrow took it to page 1: on from there.
  g.begin(right, 3, false, 5, 1);
  expect(g.aim(right, 0.5, 5)).toEqual({ page: 2, dir: 1 });
  g.rest();
  g.begin(right, 4, true, 5);
  expect(g.goal).toBeNull();
});

test("a short swipe turns no page; one far or fast enough does, and momentum counts for neither", () => {
  const swipe = (deltas: [number, number][]) => {
    const g = new WheelGesture();
    return deltas.some(([dx, dy], i) => {
      g.feed(dx, dy, 1000 + i * 16, i === 0);
      return turns(g, dx);
    });
  };
  const slow = (n: number): [number, number][] => Array.from({ length: n }, () => [4, 0]);
  expect(swipe(slow(10))).toBe(false);
  expect(swipe(slow(20))).toBe(true);
  expect(swipe([[2, 0], [30, 0]])).toBe(true);
  expect(swipe([[-2, 0], [-30, 0]])).toBe(true);
  // Mostly down the page.
  expect(swipe([[2, 8], [30, 60], [30, 60], [30, 60]])).toBe(false);
  // A little swipe, then momentum for far more than the distance.
  const g = new WheelGesture();
  let at = 1000;
  for (const d of [3, 5, 4]) g.feed(d, 0, (at += 16), at < 1020);
  for (let i = 0; i < 60; i++) {
    const d = 8 * 0.93 ** i;
    g.feed(d, 0, (at += 16), false);
    expect(turns(g, d)).toBe(false);
  }
  expect(g.x).toBeGreaterThan(80);
});

test("momentum that runs into an end pushes the page once, and it goes back", () => {
  const p = new EdgePull();
  p.hit(-20);
  const out: number[] = [];
  let at = 0;
  do out.push(p.step(8, (at += 8), 800));
  while (p.active && out.length < 200);
  expect(Math.max(...out)).toBeGreaterThan(20);
  expect(Math.max(...out)).toBeLessThan(100);
  expect(out.length * 8).toBeLessThan(800);
  expect(p.active).toBe(false);
});

test("up or down between pages is told from a swipe that starts a little downwards", () => {
  expect(crosses({ x: 0, y: 14 })).toBe(true);
  expect(crosses({ x: 0, y: -14 })).toBe(true);
  expect(crosses({ x: -18, y: 30 })).toBe(true);
  expect(crosses({ x: 1, y: 2 })).toBe(false);
  expect(crosses({ x: 0, y: 6 })).toBe(false);
  expect(crosses({ x: 40, y: 16 })).toBe(false);
});

test("a swipe that starts a little downwards is not down the page", () => {
  expect(downwards({ x: 1, y: 3 })).toBe(false);
  expect(downwards({ x: 40, y: 30 })).toBe(false);
  expect(downwards({ x: 3, y: -30 })).toBe(true);
});

test("fingers that slowed down and left stay gone, however the momentum after them starts", () => {
  const g = new WheelGesture();
  let at = 0;
  // Fingers that slow down before they leave, then momentum faster than their last events.
  [2, 6, 12, 18, 24, 30, 30, 25, 20, 15, 10].forEach((d, i) => g.feed(d, 0, (at += 12), i === 0));
  expect(g.letGo).toBe(true);
  g.feed(25, 0, (at += 30), false);
  expect(g.coasting).toBe(false);
  expect(g.letGo).toBe(true);
  // A new touch is fingers again.
  g.feed(3, 0, (at += 16), true);
  expect(g.letGo).toBe(false);
});
