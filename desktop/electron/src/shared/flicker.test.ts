import { expect, test } from "bun:test";
import { distance, type Frame, flatness, judge, summary } from "./flicker.ts";

const W = 16;
const H = 10;
/** A picture from a colour per pixel. */
const pic = (t: number, at: (x: number, y: number) => [number, number, number]): Frame => {
  const px = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const [r, g, b] = at(x, y);
      px.set([r, g, b, 255], (y * W + x) * 4);
    }
  return { t, width: W, height: H, px };
};
/** A page: stripes of its own. */
const page = (t: number, seed: number) => pic(t, (x, y) => [(x * 13 + seed * 50) % 256, (y * 29 + seed * 80) % 256, ((x + y) * 7 + seed * 30) % 256]);
const flat = (t: number) => pic(t, () => [28, 32, 48]);
const mix = (t: number, a: Frame, b: Frame, k: number): Frame => ({ t, width: W, height: H, px: a.px.map((v, i) => Math.round(v * (1 - k) + b.px[i]! * k)) });

test("a change with no frame between is no flash", () => {
  const frames = [page(0, 1), page(10, 1), page(20, 2), page(30, 2), page(40, 2)];
  const t = judge("x", frames, 15);
  expect(t.flashes).toBe(0);
  expect(t.frames.map((f) => f.verdict)).toEqual(["final", "final", "final"]);
  expect(t.changed).toBe(true);
  expect(summary(t)).toBe("x: no flash [final×3] settled 0 ms");
});

test("a frame of flat ground between two pages is a flash", () => {
  const frames = [page(0, 1), flat(16), flat(24), page(32, 2), page(40, 2)];
  const t = judge("open", frames, 8);
  expect(t.flashes).toBe(2);
  expect(t.frames.map((f) => f.verdict)).toEqual(["flat", "flat", "final", "final"]);
  expect(flatness(flat(0))).toBe(0);
  expect(summary(t)).toContain("2 flash frames [flat×2 final×2]");
});

test("a cross-fade's frames are between, another page is foreign", () => {
  const a = page(0, 1);
  const b = page(0, 2);
  const fade = judge("fade", [a, mix(10, a, b, 0.5), page(20, 2)], 5);
  expect(fade.frames[0]!.verdict).toBe("between");
  expect(fade.flashes).toBe(0);
  const other = judge("other", [a, page(10, 3), page(20, 2)], 5);
  expect(other.frames[0]!.verdict).toBe("foreign");
  expect(other.flashes).toBe(1);
});

test("a designed animation's frames are not flashes, a flat frame within it still is", () => {
  const frames = [page(0, 1), page(10, 3), flat(20), page(500, 3), page(600, 2)];
  const t = judge("slide", frames, 5, undefined, 300);
  expect(t.frames.map((f) => f.verdict)).toEqual(["designed", "flat", "foreign", "final"]);
  expect(t.flashes).toBe(2);
});

test("distance is per channel and symmetric", () => {
  expect(distance(page(0, 1), page(0, 1))).toBe(0);
  expect(distance(flat(0), pic(0, () => [38, 42, 58]))).toBe(10);
  expect(distance(page(0, 1), page(0, 2))).toBe(distance(page(0, 2), page(0, 1)));
});
