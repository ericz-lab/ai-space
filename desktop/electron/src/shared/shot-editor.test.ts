/**
 * The screenshot editor's rules (src/shared/shot-editor.ts): tools and their keys, shapes, hit
 * testing, moving, an arrow's head, a mosaic's grid, the numbered markers, the crop, the history,
 * where the window goes, the picture's fit, the file name and what the page may hand over. Pure.
 */
import { describe, expect, test } from "bun:test";
import {
  arrowHead,
  COLORS,
  constrain,
  cropOf,
  DEFAULT_COLOR,
  DEFAULT_TOOL,
  type Doc,
  EDITOR,
  edit,
  emptyHistory,
  fitScale,
  HISTORY_LIMIT,
  type History,
  hitTest,
  hits,
  isFlatPng,
  MAX_FLAT,
  mosaicGrid,
  moveShape,
  type NewShape,
  nextStep,
  normRect,
  placeEditor,
  SE,
  type Shape,
  shapeBounds,
  shotFileName,
  stepNumbers,
  TOOLS,
  tiny,
  toolForKey,
  visibleRect,
} from "./shot-editor.ts";

const red = DEFAULT_COLOR;
const rect = (x0: number, y0: number, x1: number, y1: number, width = 4): NewShape => ({ kind: "rect", color: red, a: { x: x0, y: y0 }, b: { x: x1, y: y1 }, width });
const step = (x: number, y: number): NewShape => ({ kind: "step", color: red, at: { x, y }, radius: 20 });
const add = (h: History, ...shapes: NewShape[]) => shapes.reduce((acc, shape) => edit(acc, { type: "add", shape }), h);
const only = (h: History, i = 0): Shape => {
  const s = h.doc.shapes[i];
  if (!s) throw new Error("no shape");
  return s;
};

describe("shot editor: tools", () => {
  test("eleven tools, each with its own key; the rectangle first picked; red first", () => {
    expect(TOOLS.map((t) => t.id)).toEqual(["select", "rect", "ellipse", "arrow", "line", "pen", "marker", "text", "mosaic", "step", "crop"]);
    expect(new Set(TOOLS.map((t) => t.key)).size).toBe(TOOLS.length);
    expect(toolForKey("V")).toBe("select");
    expect(toolForKey("b")).toBe("mosaic");
    expect(toolForKey("x")).toBeUndefined();
    expect(DEFAULT_TOOL).toBe("rect");
    expect(COLORS[0]).toBe("#ff3b30");
    expect(COLORS).toHaveLength(8);
  });

  test("Shift: a square, a line at 45°", () => {
    expect(constrain("rect", { x: 10, y: 10 }, { x: 40, y: 20 })).toEqual({ x: 40, y: 40 });
    expect(constrain("ellipse", { x: 10, y: 10 }, { x: -20, y: 15 })).toEqual({ x: -20, y: 40 });
    const p = constrain("line", { x: 0, y: 0 }, { x: 100, y: 90 });
    expect(p.x).toBe(p.y);
    expect(constrain("arrow", { x: 0, y: 0 }, { x: 100, y: 8 })).toEqual({ x: 100, y: 0 });
  });

  test("a click with a drawing tool makes nothing; empty words are nothing; a marker is never too small", () => {
    expect(tiny(rect(0, 0, 2, 50))).toBe(true);
    expect(tiny(rect(0, 0, 20, 50))).toBe(false);
    expect(tiny({ kind: "line", color: red, a: { x: 0, y: 0 }, b: { x: 1, y: 1 }, width: 4 })).toBe(true);
    expect(tiny({ kind: "pen", color: red, points: [{ x: 1, y: 1 }], width: 4 })).toBe(true);
    expect(tiny({ kind: "text", color: red, at: { x: 0, y: 0 }, text: "  \n", size: 20, box: { width: 0, height: 0 } })).toBe(true);
    expect(tiny(step(5, 5))).toBe(false);
  });
});

describe("shot editor: hit testing and moving", () => {
  const h = add(emptyHistory(), rect(100, 100, 300, 200), { kind: "ellipse", color: red, a: { x: 400, y: 100 }, b: { x: 600, y: 300 }, width: 4 }, { kind: "arrow", color: red, a: { x: 0, y: 500 }, b: { x: 200, y: 500 }, width: 4 }, { kind: "pen", color: red, points: [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 50 }], width: 4 }, { kind: "text", color: red, at: { x: 700, y: 700 }, text: "Hi", size: 20, box: { width: 30, height: 25 } }, { kind: "mosaic", color: red, a: { x: 800, y: 0 }, b: { x: 900, y: 100 }, block: 10 }, step(1000, 1000));
  const shapes = h.doc.shapes;
  const at = (x: number, y: number) => hitTest(shapes, { x, y }, 4)?.kind;

  test("an outline only near its stroke; an ellipse near its curve", () => {
    expect(at(100, 150)).toBe("rect");
    expect(at(303, 150)).toBe("rect");
    expect(at(200, 150)).toBeUndefined();
    expect(at(400, 200)).toBe("ellipse");
    expect(at(500, 200)).toBeUndefined();
    expect(at(500, 101)).toBe("ellipse");
  });

  test("a line, a stroke along its path; words, a mosaic, a marker anywhere inside", () => {
    expect(at(100, 503)).toBe("arrow");
    expect(at(100, 520)).toBeUndefined();
    expect(at(50, 25)).toBe("pen");
    expect(at(25, 25)).toBeUndefined();
    expect(at(710, 710)).toBe("text");
    expect(at(850, 50)).toBe("mosaic");
    expect(at(1010, 1005)).toBe("step");
    expect(at(1030, 1030)).toBeUndefined();
  });

  test("the topmost shape wins", () => {
    const two = add(emptyHistory(), { kind: "mosaic", color: red, a: { x: 0, y: 0 }, b: { x: 100, y: 100 }, block: 10 }, step(50, 50));
    expect(hitTest(two.doc.shapes, { x: 50, y: 50 }, 2)?.kind).toBe("step");
    expect(hits(only(two), { x: 50, y: 50 }, 2)).toBe(true);
  });

  test("moving shifts every point; bounds follow", () => {
    const pen = only(h, 3);
    const moved = moveShape(pen, 10, -5);
    expect(moved.kind === "pen" && moved.points).toEqual([
      { x: 10, y: -5 },
      { x: 60, y: -5 },
      { x: 60, y: 45 },
    ]);
    expect(shapeBounds(moveShape(only(h, 4), 5, 5))).toEqual({ x: 705, y: 705, width: 30, height: 25 });
    expect(shapeBounds(only(h, 6))).toEqual({ x: 980, y: 980, width: 40, height: 40 });
    expect(normRect({ x: 5, y: 9 }, { x: 1, y: 2 })).toEqual({ x: 1, y: 2, width: 4, height: 7 });
  });
});

describe("shot editor: geometry", () => {
  test("an arrow's head sits on the end, symmetric, the shaft stopping inside it", () => {
    const { tip, left, right, neck } = arrowHead({ x: 0, y: 0 }, { x: 100, y: 0 }, 4);
    expect(tip).toEqual({ x: 100, y: 0 });
    expect(left.x).toBeCloseTo(right.x);
    expect(left.y).toBeCloseTo(-right.y);
    expect(100 - left.x).toBeCloseTo(20);
    expect(neck.x).toBeGreaterThan(left.x);
    expect(neck.x).toBeLessThan(100);
    // A short arrow: the head never longer than 60 % of it.
    const short = arrowHead({ x: 0, y: 0 }, { x: 10, y: 0 }, 8);
    expect(10 - short.left.x).toBeCloseTo(6);
  });

  test("a mosaic's grid: whole blocks from the picture's corner, kept on the picture", () => {
    expect(mosaicGrid({ x: 13, y: 27 }, { x: 41, y: 33 }, 10, { width: 100, height: 100 })).toEqual({ x: 10, y: 20, width: 40, height: 20, cols: 4, rows: 2 });
    expect(mosaicGrid({ x: 95, y: -10 }, { x: 130, y: 5 }, 10, { width: 100, height: 100 })).toEqual({ x: 90, y: 0, width: 10, height: 10, cols: 1, rows: 1 });
    expect(mosaicGrid({ x: 95, y: 0 }, { x: 99, y: 7 }, 12, { width: 100, height: 100 })).toEqual({ x: 84, y: 0, width: 16, height: 12, cols: 2, rows: 1 });
    expect(mosaicGrid({ x: 120, y: 0 }, { x: 130, y: 10 }, 10, { width: 100, height: 100 })).toBeNull();
  });

  test("numbered markers count in order; removing one renumbers the rest", () => {
    let h = add(emptyHistory(), step(0, 0), rect(0, 0, 50, 50), step(10, 10), step(20, 20));
    expect([...stepNumbers(h.doc.shapes).values()]).toEqual([1, 2, 3]);
    expect(nextStep(h.doc.shapes)).toBe(4);
    h = edit(h, { type: "remove", id: 3 });
    expect([...stepNumbers(h.doc.shapes).entries()]).toEqual([
      [1, 1],
      [4, 2],
    ]);
    expect(nextStep(h.doc.shapes)).toBe(3);
  });

  test("a crop: inside the picture and the crop already made; too small is none", () => {
    const pic = { width: 1000, height: 600 };
    expect(cropOf({ x: 900, y: 500 }, { x: -50, y: 100.4 }, pic, null)).toEqual({ x: 0, y: 100, width: 900, height: 400 });
    expect(cropOf({ x: 0, y: 0 }, { x: 500, y: 500 }, pic, { x: 100, y: 100, width: 200, height: 200 })).toEqual({ x: 100, y: 100, width: 200, height: 200 });
    expect(cropOf({ x: 10, y: 10 }, { x: 15, y: 300 }, pic, null)).toBeNull();
    expect(visibleRect(pic, null)).toEqual({ x: 0, y: 0, width: 1000, height: 600 });
  });
});

describe("shot editor: the history", () => {
  test("each change is one step; undo and redo walk it; a new change drops what was undone", () => {
    let h = add(emptyHistory(), rect(0, 0, 10, 10), step(5, 5));
    expect(h.doc.shapes.map((s) => s.id)).toEqual([1, 2]);
    h = edit(h, { type: "move", id: 1, dx: 5, dy: 0 });
    h = edit(h, { type: "crop", rect: { x: 0, y: 0, width: 50, height: 50 } });
    expect(h.past).toHaveLength(4);
    h = edit(edit(h, { type: "undo" }), { type: "undo" });
    expect(h.doc.crop).toBeNull();
    expect(only(h).kind === "rect" && only(h)).toMatchObject({ a: { x: 0, y: 0 } });
    h = edit(h, { type: "redo" });
    expect(only(h)).toMatchObject({ a: { x: 5, y: 0 } });
    expect(h.future).toHaveLength(1);
    h = add(h, step(1, 1));
    expect(h.future).toHaveLength(0);
    expect(h.doc.shapes.map((s) => s.id)).toEqual([1, 2, 3]);
  });

  test("a change that changes nothing is no step; undo at the start, redo at the end do nothing", () => {
    const h = add(emptyHistory(), rect(0, 0, 10, 10));
    expect(edit(h, { type: "move", id: 1, dx: 0, dy: 0 })).toBe(h);
    expect(edit(h, { type: "remove", id: 9 })).toBe(h);
    expect(edit(h, { type: "crop", rect: null })).toBe(h);
    expect(edit(h, { type: "redo" })).toBe(h);
    const start = emptyHistory();
    expect(edit(start, { type: "undo" })).toBe(start);
  });

  test("replace re-edits words in place; reset starts over; the history keeps the last 200 steps", () => {
    let h = add(emptyHistory(), { kind: "text", color: red, at: { x: 0, y: 0 }, text: "a", size: 20, box: { width: 10, height: 25 } });
    const t = only(h);
    if (t.kind !== "text") throw new Error("text");
    h = edit(h, { type: "replace", shape: { ...t, text: "ab" } });
    expect(only(h)).toMatchObject({ text: "ab", id: 1 });
    const doc: Doc = { shapes: [], crop: null, next: 7 };
    expect(edit(h, { type: "reset", doc })).toEqual({ past: [], doc, future: [] });
    for (let i = 0; i < HISTORY_LIMIT + 20; i++) h = add(h, step(i, i));
    expect(h.past).toHaveLength(HISTORY_LIMIT);
  });
});

describe("shot editor: the window", () => {
  const work = { x: 0, y: 25, width: 1512, height: 920 };

  test("a small picture: the minimum, centred; the picture at its natural size inside it", () => {
    const r = placeEditor({ picture: { width: 400, height: 200 }, scale: 2, work });
    expect(r).toEqual({ x: (1512 - EDITOR.minWidth) / 2, y: 25 + (920 - EDITOR.minHeight) / 2, width: EDITOR.minWidth, height: EDITOR.minHeight });
    expect(fitScale({ width: 600, height: 300 }, { width: 400, height: 200 }, 2)).toBe(0.5);
  });

  test("a picture at its CSS size plus the toolbar and margins", () => {
    const r = placeEditor({ picture: { width: 1600, height: 1000 }, scale: 2, work });
    expect(r.width).toBe(800 + EDITOR.pad * 2);
    expect(r.height).toBe(500 + EDITOR.pad * 2 + EDITOR.toolbar);
    expect(r.x).toBe(Math.round((1512 - r.width) / 2));
  });

  test("a whole screen: at most 90 % of the work area, the picture scaled down to fit", () => {
    const r = placeEditor({ picture: { width: 3024, height: 1964 }, scale: 2, work });
    expect(r.width).toBe(Math.round(1512 * 0.9));
    expect(r.height).toBe(Math.round(920 * 0.9));
    const k = fitScale({ width: r.width - 28, height: r.height - 28 - EDITOR.toolbar }, { width: 3024, height: 1964 }, 2);
    expect(k).toBeLessThan(0.5);
    expect(3024 * k).toBeLessThanOrEqual(r.width - 28);
  });

  test("a tiny work area: never larger than it; a bad scale counts as 1", () => {
    const r = placeEditor({ picture: { width: 3000, height: 3000 }, scale: Number.NaN, work: { x: 0, y: 0, width: 600, height: 400 } });
    expect(r).toEqual({ x: 0, y: 0, width: 600, height: 400 });
  });

  test("Save's file name in local time, in each language", () => {
    const d = new Date(2026, 11, 9, 14, 3, 22);
    expect(shotFileName(d, "en")).toBe("Screenshot 2026-12-09 at 14.03.22.png");
    expect(shotFileName(d, "zh")).toBe("截屏 2026-12-09 14.03.22.png");
  });
});

describe("shot editor: the bridge", () => {
  test("only a PNG within 40 MiB is taken from the page", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    expect(isFlatPng(png)).toBe(true);
    expect(isFlatPng(png.slice(0, 8))).toBe(false);
    expect(isFlatPng(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]))).toBe(false);
    expect(isFlatPng([...png])).toBe(false);
    expect(isFlatPng("png")).toBe(false);
    const big = new Uint8Array(MAX_FLAT + 1);
    big.set(png);
    expect(isFlatPng(big)).toBe(false);
  });

  test("its channels are its own", () => {
    for (const c of Object.values(SE)) expect(c.startsWith("shot-editor:")).toBe(true);
  });
});
