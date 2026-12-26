import { describe, expect, test } from "bun:test";
import type { DashboardItem } from "../../space/dashboards/types.ts";
import type { Placed } from "./canvas-rules.ts";
import { onPage, putOnPage, sizeOnPage, stepOnPage } from "./page-rules.ts";

const card = (id: string, w: number, h: number, at?: [number, number]): DashboardItem => ({ id, ref: `conversation:${id}`, w, h, ...(at ? { x: at[0], y: at[1] } : {}) });
const icon = (id: string, w = 1, h = 1, at?: [number, number]): DashboardItem => ({ ...card(id, w, h, at), ref: `app:${id}` });
const widget = (id: string, w: number, h: number, at?: [number, number]): DashboardItem => ({ ...card(id, w, h, at), ref: `widget:w/${id}` });
const at = (items: Placed[]) => Object.fromEntries(items.map((i) => [i.id, [i.x, i.y]]));
const boxes = (items: Placed[]) => Object.fromEntries(items.map((i) => [i.id, [i.x, i.y, i.w, i.h]]));
const ids = (items: Placed[]) => items.map((i) => i.id).join("");
function tidy(items: Placed[]): void {
  for (const a of items) {
    expect([a.x * 2, a.y, a.h].every(Number.isInteger)).toBe(true);
    expect(a.x >= 0 && a.y >= 0 && a.x + a.w <= 4).toBe(true);
    const one = /^(app|dashboard)/.test(a.ref) && a.w === 0.5 && a.h === 1;
    expect(one || (Number.isInteger(a.w) && a.h >= (a.ref.startsWith("conversation") ? 1 : 2))).toBe(true);
    // Only an icon starts at a half without a card that ends there.
    expect(one || Number.isInteger(a.x) || items.some((b) => b.x + b.w === a.x && b.y < a.y + a.h && a.y < b.y + b.h)).toBe(true);
    // Nothing over it, and something right above it unless it is at the top.
    const beside = items.filter((b) => b !== a && b.x < a.x + a.w && a.x < b.x + b.w);
    expect(beside.some((b) => b.y < a.y + a.h && a.y < b.y + b.h)).toBe(false);
    expect(a.y === 0 || beside.some((b) => b.y + b.h === a.y)).toBe(true);
  }
}

describe("a dashboard drawn on the page", () => {
  test("cards without a place fill the four columns in their order", () => {
    expect(at(onPage([card("a", 2, 2), card("b", 1, 2), card("c", 2, 1), card("d", 1, 1)]))).toEqual({ a: [0, 0], b: [2, 0], c: [0, 2], d: [3, 0] });
    expect(onPage([])).toEqual([]);
  });

  test("a card added later moves none of the others", () => {
    const old = [card("a", 1, 1, [-3, 0]), card("b", 1, 2, [6, 0]), card("c", 3, 1, [0, 4])];
    const before = at(onPage(old));
    expect(at(onPage([...old, card("n", 1, 1)]))).toMatchObject(before);
  });

  test("an arrangement no wider than the page keeps its shape, wherever it stands", () => {
    expect(at(onPage([card("a", 1, 1, [-2, -7]), card("b", 1, 1, [-1, -7]), card("c", 2, 2, [0, -7]), card("d", 2, 1, [-2, -6])]))).toEqual({ a: [0, 0], b: [1, 0], c: [2, 0], d: [0, 1] });
    expect(at(onPage([card("a", 1, 1, [9, 3]), card("b", 1, 1, [12, 3])]))).toEqual({ a: [0, 0], b: [3, 0] });
  });

  test("a wider one is brought in, in reading order: a card outside goes where it comes highest, one too wide or too small is made to fit", () => {
    const wide = onPage([card("a", 2, 2, [0, 0]), card("b", 2, 2, [2, 0]), card("c", 2, 1, [4, 0]), card("d", 1, 1, [-2, 1]), card("e", 8, 2, [0, 5]), card("f", 0.5, 0.75, [20.25, 40])]);
    expect(boxes(wide)).toEqual({ a: [0, 0, 2, 2], b: [2, 0, 2, 2], c: [0, 2, 2, 1], d: [2, 2, 1, 1], e: [0, 3, 4, 2], f: [0, 5, 1, 1] });
    tidy(wide);
  });

  test("when most cards stand outside, all of them fill the page in reading order", () => {
    expect(at(onPage([card("a", 2, 2, [-3, 0]), card("b", 1, 2, [0, 0]), card("c", 1, 2, [3, 0]), card("d", 1, 4, [5, 0]), card("e", 2, 1, [7, 3])]))).toEqual({ a: [0, 0], b: [2, 0], c: [3, 0], d: [0, 2], e: [1, 2] });
  });

  test("quarters become whole cells, and gaps close", () => {
    const all = onPage([card("a", 1.25, 1.75, [0.25, 0.25]), card("b", 1, 1, [2.75, 3.25])]);
    expect(boxes(all)).toEqual({ a: [0, 0, 1, 2], b: [3, 0, 1, 1] });
  });

  test("any canvas at all is tidy, and stays as it is once saved", () => {
    let seed = 7;
    const next = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
    for (let n = 0; n < 200; n++) {
      const items = Array.from({ length: 1 + next(20) }, (_, i) => [card, icon, widget][next(3)]!(`c${i}`, next(2) ? 0.5 : 0.5 + next(31) / 4, next(2) ? 0.75 : 0.5 + next(47) / 4, next(4) ? [next(60) / 4 - 6, next(80) / 4 - 9] : undefined));
      const all = onPage(items);
      tidy(all);
      expect(onPage(all)).toEqual(all);
      const id = `c${next(items.length)}`;
      for (const moved of [putOnPage(all, id, next(20) / 4 - 0.5, next(80) / 4 - 2), sizeOnPage(all, id, next(6), next(14)), stepOnPage(all, id, 0, 1), stepOnPage(all, id, 0, -1), stepOnPage(all, id, 1, 0)]) {
        tidy(moved);
        expect(onPage(moved)).toEqual(moved);
      }
    }
  });
});

describe("moving a card on the page", () => {
  const all = onPage([card("a", 1, 1, [0, 0]), card("b", 1, 2, [0, 1]), card("c", 1, 2, [1, 0]), card("d", 1, 1, [1, 2])]);

  test("it passes a card once it is over that one's middle", () => {
    expect(putOnPage(all, "a", 0.2, 0.9)).toBe(all);
    expect(at(putOnPage(all, "a", 0.2, 1))).toMatchObject({ a: [0, 2], b: [0, 0] });
    expect(at(putOnPage(all, "b", 0, 0.4))).toMatchObject({ a: [0, 2], b: [0, 0] });
    expect(putOnPage(all, "b", 0, 0.5)).toBe(all);
  });

  test("dropped in another column it stands over or under the card there, and its own column closes up", () => {
    expect(at(putOnPage(all, "a", 1, 0.9))).toEqual({ a: [1, 0], b: [0, 0], c: [1, 1], d: [1, 3] });
    const under = putOnPage(all, "a", 1, 1);
    expect(at(under)).toEqual({ a: [1, 2], b: [0, 0], c: [1, 0], d: [1, 3] });
    // Its turn in the list, which a phone shows, follows.
    expect(ids(under)).toBe("bcad");
  });

  test("it stays in the columns and rises to the top", () => {
    expect(at(putOnPage(all, "a", 9, 30))).toMatchObject({ a: [3, 0] });
    expect(at(putOnPage(all, "d", -4, -4))).toMatchObject({ d: [0, 0], a: [0, 1], b: [0, 2] });
  });

  test("an arrow key goes a column to the side or past the next card, and stops at the ends", () => {
    expect(at(stepOnPage(all, "a", 0, 1))).toMatchObject({ a: [0, 2], b: [0, 0] });
    expect(at(stepOnPage(all, "d", 0, -1))).toMatchObject({ d: [1, 0], c: [1, 1] });
    expect(at(stepOnPage(all, "c", 1, 0))).toMatchObject({ c: [2, 0], d: [1, 0] });
    for (const [id, dx, dy] of [["a", 0, -1], ["b", 0, 1], ["a", -1, 0]] as const) expect(stepOnPage(all, id, dx, dy)).toBe(all);
  });
});

test("a card pulled larger stays in its place, ends at the last column, and what it reaches goes under it", () => {
  const all = onPage([card("a", 1, 1, [0, 0]), card("b", 1, 1, [0, 1]), card("c", 1, 4, [1, 0]), card("d", 1, 1, [3, 0])]);
  expect(boxes(sizeOnPage(all, "b", 2, 2))).toEqual({ a: [0, 0, 1, 1], b: [0, 1, 2, 2], c: [1, 3, 1, 4], d: [3, 0, 1, 1] });
  expect(boxes(sizeOnPage(all, "c", 9, 99))).toMatchObject({ c: [1, 0, 3, 12], d: [3, 12, 1, 1] });
  expect(sizeOnPage(all, "a", 0, 1.4)).toBe(all);
});

describe("icons and widgets", () => {
  test("small icons stand close together, a small widget gets what it is drawn for beside them, and one under another stays there", () => {
    const all = onPage([icon("a", 0.5, 0.75, [0.25, 1]), icon("b", 0.5, 0.75, [0.75, 1]), icon("c", 0.5, 0.75, [1.25, 1]), widget("usage", 0.75, 1.5, [2, 1]), icon("d", 0.5, 0.75, [0.25, 1.75])]);
    expect(boxes(all)).toEqual({ a: [0, 0, 0.5, 1], b: [0.5, 0, 0.5, 1], c: [1, 0, 0.5, 1], usage: [1.5, 0, 1, 2], d: [0, 1, 0.5, 1] });
  });

  test("icons saved a column wide are as close, eight to a row, with a place or without", () => {
    expect(at(onPage([icon("a"), icon("b"), icon("c")]))).toEqual({ a: [0, 0], b: [0.5, 0], c: [1, 0] });
    expect(at(onPage([0, 1, 2, 3].map((x) => icon(`i${x}`, 1, 1, [x, 0]))))).toEqual({ i0: [0, 0], i1: [0.5, 0], i2: [1, 0], i3: [1.5, 0] });
    expect(onPage(Array.from({ length: 20 }, (_, n) => icon(`i${n}`))).map((i) => [i.x, i.y])).toEqual(Array.from({ length: 20 }, (_, n) => [(n % 8) / 2, Math.floor(n / 8)]));
    expect(boxes(onPage([{ ...card("l", 2, 2), ref: "dashboard:l" }]))).toEqual({ l: [0, 0, 0.5, 1] });
  });

  const row = onPage([..."abcd"].map((id) => icon(id)));
  test("an icon goes in between the ones in a row, and the row closes where it was", () => {
    expect(at(putOnPage(row, "d", 0.6, 0.2))).toEqual({ a: [0, 0], d: [0.5, 0], b: [1, 0], c: [1.5, 0] });
    expect(at(putOnPage(row, "a", 1, 0))).toEqual({ b: [0, 0], c: [0.5, 0], a: [1, 0], d: [1.5, 0] });
    expect(ids(stepOnPage(row, "b", 1, 0))).toBe("acbd");
    expect(putOnPage(row, "b", 0.6, 0.3)).toBe(row);
  });

  test("a widget after a row of icons moves over for one more; in a full row the last icon goes to the next", () => {
    const mix = onPage([...row, icon("e", 1, 1, [3, 5]), widget("w", 1, 2)].map((i) => (i.id === "e" ? { ...i, y: 9 } : i)));
    expect(at(mix)).toMatchObject({ e: [3, 0], w: [2, 0] });
    expect(at(putOnPage(mix, "e", 2, 0))).toMatchObject({ d: [1.5, 0], e: [2, 0], w: [2.5, 0] });
    const full = onPage([..."abcdefghi"].map((id) => icon(id)));
    expect(at(putOnPage(full, "i", 0, 0))).toMatchObject({ i: [0, 0], a: [0.5, 0], g: [3.5, 0], h: [0, 1] });
  });

  test("an icon passes a widget in its row from either side, and leaves no hole", () => {
    const all = onPage([icon("a"), icon("b"), icon("c"), widget("w", 1, 2), icon("d")]);
    expect(at(all)).toEqual({ a: [0, 0], b: [0.5, 0], c: [1, 0], w: [1.5, 0], d: [2.5, 0] });
    const before = { a: [0, 0], b: [0.5, 0], c: [1, 0], d: [1.5, 0], w: [2, 0] };
    expect(putOnPage(all, "d", 2, 0)).toBe(all);
    expect(at(putOnPage(all, "d", 1.6, 0))).toEqual(before);
    expect(at(stepOnPage(all, "d", -1, 0))).toEqual(before);
    expect(at(putOnPage(all, "c", 1.3, 0))).toEqual({ a: [0, 0], b: [0.5, 0], w: [1, 0], c: [2, 0], d: [2.5, 0] });
    expect(at(putOnPage(all, "a", 2, 0))).toEqual({ b: [0, 0], c: [0.5, 0], w: [1, 0], a: [2, 0], d: [2.5, 0] });
    expect(stepOnPage(all, "a", -1, 0)).toBe(all);
  });

  test("an icon passes a wide widget at its middle", () => {
    const all = onPage([widget("w", 4, 2, [0, 0]), icon("a", 1, 1, [0, 2]), icon("b", 1, 1, [1, 2])]);
    expect(putOnPage(all, "a", 1, 1.2)).not.toBe(all);
    expect(at(putOnPage(all, "b", 1, 0.8))).toEqual({ b: [1, 0], w: [0, 1], a: [0, 3] });
  });

  test("an icon pulled larger is the app, and small again an icon; a widget is never pulled below two rows", () => {
    const app = sizeOnPage(row, "b", 1.2, 1.8);
    expect(boxes(app)).toMatchObject({ a: [0, 0, 0.5, 1], b: [0.5, 0, 1, 2] });
    tidy(app);
    expect(boxes(sizeOnPage(app, "b", 0.7, 1.1))).toMatchObject({ b: [0.5, 0, 0.5, 1] });
    const w = onPage([widget("w", 2, 4)]);
    expect(boxes(sizeOnPage(w, "w", 0.2, 0.2))).toEqual({ w: [0, 0, 1, 2] });
  });
});
