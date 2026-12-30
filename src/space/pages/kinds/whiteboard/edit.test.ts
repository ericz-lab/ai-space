import { describe, expect, test } from "bun:test";
import { memoryStore, enc } from "../../testing.ts";
import type { PageError } from "../../errors.ts";
import { align, byId, copies, crossed, distribute, flip, fromPlaced, group, type Items, itemAt, move, order, remove, resize, rotate, setText, settle, snap, style, styleOf, thin, toBoard, touched, unturned, withGroups } from "./edit.ts";
import { parseBoard, SHAPES } from "./format.ts";
import { fromApp } from "./from-app.ts";
import { place, type PConnector } from "./layout.ts";
import { inside, marks, outline, turn } from "./outline.ts";
import { renderSvg } from "./svg.ts";

const read = (board: unknown) => place(parseBoard(JSON.stringify(board), () => true));
const canvas = (items: unknown[]) => fromPlaced(read({ canvas: true, items }));
const box = (id: string, x: number, y: number, more: object = {}) => ({ id, type: "shape", shape: "rect", x, y, w: 100, h: 60, ...more });
const at = (items: Items, id: string) => byId(items).get(id)!;
const ids = (...l: string[]) => new Set(l);
/** Written to board.json and read again. */
const again = (items: Items) => fromPlaced(read(toBoard("T", items)));

describe("a board by hand", () => {
  test("is written and read back the same, frames, turns, strokes and all", () => {
    const items = canvas([
      { id: "f", type: "frame", title: "F", heading: "above", clip: true, x: 50, y: 40, w: 500, h: 400, items: [
        box("a", 20, 30, { stroke: "blue", fill: "tint", dash: "draw", line: 3.5, rotation: 30, flipX: true, text: "Hi" }),
        { id: "p", type: "stroke", x: 5, y: 6, points: [[0, 0], [10.5, 3.2], [20, 9]], width: 4.5, color: "red" },
      ] },
      box("b", 700, 90, { shape: "cloud", opacity: 50, group: "g1", locked: true }),
      { id: "c", type: "connector", from: "a", to: "b", label: "x", line: 5, dash: "dotted" },
      { id: "i", type: "image", file: "x.png", x: 0, y: 600, w: 80, h: 80, crop: [0.1, 0, 0.9, 1] },
    ]);
    expect(again(items)).toEqual(items);
    expect(at(items, "a")).toMatchObject({ x: 70, y: 70, frame: "f" });
  });

  test("an agent's laid-out board becomes one placed by hand without moving", () => {
    const placed = read({ title: "T", items: [{ id: "g", type: "group", layout: "row", items: [{ id: "f", type: "frame", title: "Keep", items: [{ id: "n", type: "note", text: "one" }, { id: "m", type: "note", text: "two" }] }, { id: "s", type: "shape", text: "S" }] }, { id: "c", type: "connector", from: "n", to: "s" }] });
    const next = again(fromPlaced(placed));
    for (const p of placed.items) if (p.type !== "group") expect(at(next, p.id)).toMatchObject({ x: p.x, y: p.y, w: p.w, h: p.h });
    expect(next.some((p) => p.type === "group")).toBe(false);
  });

  test("an empty board is a board only when it is placed by hand", () => {
    expect(read({ canvas: true, items: [] }).items).toEqual([]);
    expect(() => read({ items: [] })).toThrow("whiteboard_invalid");
  });

  test("moving takes along what a frame holds; arrows follow, and let go when pulled off", () => {
    const items = canvas([{ id: "f", type: "frame", x: 0, y: 0, w: 300, h: 300, items: [box("a", 10, 10)] }, box("b", 600, 10), { id: "c", type: "connector", from: "a", to: "b" }]);
    const moved = move(items, ids("f"), 0, 500);
    expect(at(moved, "a")).toMatchObject({ x: 10, y: 510 });
    expect((at(moved, "c") as PConnector).points[0]![1]).toBeGreaterThan(300);
    expect(at(moved, "c")).toMatchObject({ from: "a", to: "b" });
    expect(at(move(items, ids("c"), 5, 5), "c")).toMatchObject({ from: null, to: null });
    expect(items[1]).toMatchObject({ y: 10 });
  });

  test("removing a shape leaves its arrows with a loose end", () => {
    const items = canvas([box("a", 0, 0), box("b", 400, 0), { id: "c", type: "connector", from: "a", to: "b" }]);
    const next = remove(items, ids("a"));
    expect(next.map((p) => p.id)).toEqual(["b", "c"]);
    expect(at(next, "c")).toMatchObject({ from: null, to: "b" });
    expect((at(next, "c") as PConnector).points).toEqual((at(items, "c") as PConnector).points);
    expect(again(next)).toHaveLength(2);
  });

  test("resizing scales places; a corner scales a text's words, a side wraps them", () => {
    const items = canvas([box("a", 0, 0), { id: "t", type: "text", text: "some words here", px: 20, x: 100, y: 100, w: 200 }]);
    const both = resize(items, ids("a", "t"), { x: 0, y: 0, w: 300, h: 200 }, { x: 0, y: 0, w: 600, h: 400 }, true);
    expect(at(both, "a")).toMatchObject({ w: 200, h: 120 });
    expect(at(both, "t")).toMatchObject({ x: 200, y: 200, px: 40 });
    const t = at(items, "t");
    const side = resize(items, ids("t"), t, { ...t, w: 80 }, false);
    expect(at(side, "t")).toMatchObject({ px: 20, w: 80 });
    expect((at(side, "t") as { lines: string[] }).lines.length).toBeGreaterThan(1);
  });

  test("a free arrow's label stays on it when it is resized or turned", () => {
    const items = canvas([{ id: "c", type: "connector", from: [0, 300], to: [200, 300], label: "x" }]);
    const c = at(items, "c");
    expect((c as PConnector).labelAt).toEqual([100, 300]);
    expect((at(resize(items, ids("c"), { x: 0, y: 0, w: 200, h: 300 }, { x: 0, y: 0, w: 400, h: 600 }, true), "c") as PConnector).labelAt).toEqual([200, 600]);
    const [x, y] = (at(rotate(items, ids("c"), [0, 300], 90), "c") as PConnector).labelAt;
    expect([Math.round(x), Math.round(y)]).toEqual([0, 400]);
  });

  test("turning and mirroring come back to where they were", () => {
    const items = canvas([box("a", 0, 0), box("b", 200, 0)]);
    const about: [number, number] = [150, 30];
    const turned = rotate(items, ids("a", "b"), about, 90);
    expect(at(turned, "a").rotation).toBe(90);
    const back = rotate(turned, ids("a", "b"), about, 270);
    expect(at(back, "a").rotation).toBeUndefined();
    expect(at(back, "a").x).toBeCloseTo(0);
    const over = flip(items, ids("a", "b"), "x");
    expect(at(over, "a")).toMatchObject({ x: 200, flipX: true });
    expect(flip(over, ids("a", "b"), "x")).toEqual(items);
  });

  test("order, groups, alignment and even gaps", () => {
    const items = canvas([box("a", 0, 0), box("b", 150, 20), box("c", 500, 50)]);
    const seq = (l: Items) => l.map((p) => p.id).join("");
    expect(seq(order(items, ids("a"), "front"))).toBe("bca");
    expect(seq(order(items, ids("a"), "forward"))).toBe("bac");
    expect(seq(order(items, ids("c"), "backward"))).toBe("acb");
    expect(seq(order(items, ids("c"), "back"))).toBe("cab");
    expect(align(items, ids("a", "b", "c"), "top").map((p) => p.y)).toEqual([0, 0, 0]);
    expect(distribute(items, ids("a", "b", "c"), "x").map((p) => p.x)).toEqual([0, 250, 500]);
    const g = group(items, ids("a", "b"), "g1");
    expect([...withGroups(g, ["a"])].sort()).toEqual(["a", "b"]);
    expect(again(g)).toEqual(g);
    expect(group(g, ids("a", "b"), null)).toEqual(items);
  });

  test("dropped in a frame an item belongs to it, dragged out it does not", () => {
    const items = canvas([box("a", 900, 0), { id: "f", type: "frame", x: 0, y: 0, w: 300, h: 300 }]);
    const dropped = settle(move(items, ids("a"), -850, 50), ids("a"));
    expect(at(dropped, "a").frame).toBe("f");
    expect(dropped.map((p) => p.id)).toEqual(["f", "a"]);
    expect(at(settle(move(dropped, ids("a"), 850, 0), ids("a")), "a").frame).toBeUndefined();
  });

  test("picking: the topmost, by outline, not a locked one, a frame by its edge", () => {
    const items = canvas([{ id: "f", type: "frame", x: 0, y: 0, w: 400, h: 400 }, box("a", 100, 100), box("d", 100, 100, { shape: "diamond" }), box("l", 300, 300, { locked: true })]);
    expect(itemAt(items, [150, 130], 4)?.id).toBe("d");
    expect(itemAt(items, [103, 103], 4)?.id).toBe("a");
    expect(itemAt(items, [310, 310], 4)).toBeNull();
    expect(itemAt(items, [0, 200], 4)?.id).toBe("f");
    expect(touched(items, { x: 90, y: 90, w: 50, h: 50 })).toEqual(["a", "d"]);
  });

  test("copies keep their own arrows, groups and frames", () => {
    let n = 0;
    const items = canvas([box("a", 0, 0, { group: "g" }), box("b", 400, 0, { group: "g" }), { id: "c", type: "connector", from: "a", to: "b" }]);
    const c = copies(items, 10, 10, () => `n${++n}`);
    expect(c.map((p) => p.id)).toEqual(["n1", "n2", "n3"]);
    expect(c[2]).toMatchObject({ from: "n1", to: "n2" });
    expect(c[0]!.group).toBe(c[1]!.group!);
    expect(c[0]!.group).not.toBe("g");
    expect(copies([items[2]!], 0, 0, () => "z")[0]).toMatchObject({ from: null, to: null });
  });

  test("words and styles", () => {
    const items = canvas([box("a", 0, 0, { color: "yellow" }), { id: "t", type: "text", text: "hi", x: 0, y: 200 }, { id: "n", type: "note", text: "", x: 0, y: 300 }]);
    expect(at(setText(items, "t", "a longer line"), "t").w).toBeGreaterThan(at(items, "t").w);
    const s = style(items, ids("a", "t", "n"), { color: "blue", size: "l", opacity: 50 });
    expect(at(s, "a")).toMatchObject({ stroke: "blue", fill: "tint", line: 5, opacity: 50 });
    expect(at(s, "a")).not.toHaveProperty("color");
    expect(at(s, "n")).toMatchObject({ color: "blue" });
    expect(styleOf(s, ids("a", "t"))).toMatchObject({ color: "blue", size: "l", opacity: 50 });
  });
});

describe("drawing by hand", () => {
  test("a drawn line keeps its corners and drops what is on the way", () => {
    expect(thin([[0, 0], [5, 0.1], [10, 0], [10, 5], [10, 10]], 0.5)).toEqual([[0, 0], [10, 0], [10, 10]]);
    expect(thin([[0, 0], [1, 1]], 5)).toHaveLength(2);
  });
  test("the eraser takes what its way crosses, not what it passes", () => {
    const items = canvas([box("a", 0, 0, { fill: "solid" }), box("b", 300, 0, { fill: "solid" }), box("c", 0, 300, { fill: "solid" })]);
    expect(crossed(items, [-50, 30], [450, 30], 4).sort()).toEqual(["a", "b"]);
    expect(crossed(items, [-50, 200], [450, 200], 4)).toEqual([]);
  });
  test("an unfilled outline gives way to what is under it", () => {
    const items = canvas([box("small", 40, 20, { w: 20, h: 20, fill: "solid" }), box("ring", 0, 0, { fill: "none" })]);
    expect(itemAt(items, [50, 30], 4)?.id).toBe("small");
    expect(itemAt(items, [0, 30], 4)?.id).toBe("ring");
  });
  test("a box snaps to another's edges and middle, only within reach", () => {
    const other = { x: 0, y: 0, w: 100, h: 100 };
    const near = snap({ x: 203, y: 4, w: 50, h: 100 }, [other], 6);
    expect([near.dx, near.dy]).toEqual([0, -4]);
    expect(near.lines.length).toBeGreaterThan(0);
    expect(snap({ x: 300, y: 300, w: 50, h: 50 }, [other], 6)).toEqual({ dx: 0, dy: 0, lines: [] });
  });
  test("a turned box resized by one side keeps the other where it was", () => {
    const from = { x: 0, y: 0, w: 100, h: 40 };
    const to = { x: 0, y: 0, w: 160, h: 40 };
    const [dx, dy] = unturned(from, to, 90);
    // The left side's middle, as it stands on the board before and after.
    const before = turn([0, 20], [50, 20], 90);
    const after = turn([dx, 20 + dy], [80 + dx, 20 + dy], 90);
    expect(after[0]).toBeCloseTo(before[0]);
    expect(after[1]).toBeCloseTo(before[1]);
  });
});

describe("shapes", () => {
  test("every shape has an outline in its box, around its middle", () => {
    const b = { x: 10, y: 20, w: 120, h: 80 };
    for (const s of SHAPES) {
      const pts = outline(s, b);
      expect(pts.length).toBeGreaterThan(2);
      for (const [x, y] of pts) {
        expect(x).toBeWithin(b.x - 1, b.x + b.w + 1.001);
        expect(y).toBeWithin(b.y - 1, b.y + b.h + 1.001);
      }
      expect({ s, in: inside([70, 60], pts) }).toEqual({ s, in: true });
    }
    expect([marks("x-box", b).length, marks("check-box", b).length, marks("rect", b).length]).toEqual([2, 1, 0]);
  });
  test("the looks of an item are read, and wrong ones are refused", () => {
    const [it] = parseBoard(JSON.stringify({ canvas: true, items: [box("a", 0, 0, { fill: "hatch", dash: "dotted", line: 5, opacity: 40, rotation: 30, flipX: true, locked: true, group: "g", px: 20 })] }), () => true).items;
    expect(it).toMatchObject({ fill: "hatch", dash: "dotted", line: 5, opacity: 40, rotation: 30, flipX: true, locked: true, group: "g", px: 20 });
    for (const wrong of [{ fill: "plaid" }, { dash: "wavy" }, { shape: "blob" }]) expect(() => canvas([box("a", 0, 0, wrong)])).toThrow();
  });
});

describe("hand edits in the store", () => {
  const file = (items: unknown[], title = "") => ({ path: "board.json", bytes: enc(JSON.stringify({ title, canvas: true, items })) });
  test("one version for edits close together; a stale base is refused; other files stay", async () => {
    const { store } = memoryStore();
    await store.publish({ name: "b", uploads: [file([box("a", 0, 0)], "白板"), { path: "x.png", bytes: enc("png") }] });
    expect(store.get("b")!.title).toBe("白板");
    const rev = () => store.files("b")!.files["board.json"]!.sha;
    const first = rev();
    const one = await store.edit("b", { file: "board.json", base: first, uploads: [file([box("a", 5, 0)], "New")] });
    expect(one.site).toMatchObject({ current: 2, title: "New" });
    expect(one.rev).toBe(rev());
    const two = await store.edit("b", { file: "board.json", base: one.rev, uploads: [file([box("a", 9, 0)])] });
    expect(two.site.current).toBe(2);
    expect(store.versions("b").map((v) => v.edited)).toEqual([true, false]);
    expect(Object.keys(store.files("b")!.files).sort()).toEqual(["board.json", "x.png"]);
    const stale = await store.edit("b", { file: "board.json", base: first, uploads: [file([])] }).catch((e: PageError) => e.code);
    expect(stale).toBe("edit_conflict");
    // Published over it: the next edit starts a version of its own.
    await store.publish({ name: "b", uploads: [file([box("z", 0, 0)])] });
    expect((await store.edit("b", { file: "board.json", base: rev(), uploads: [file([])] })).site.current).toBe(4);
  });
  test("`apart` keeps the version before it, even one changed by hand a moment ago", async () => {
    const { store } = memoryStore();
    await store.publish({ name: "b", uploads: [file([box("a", 0, 0)])] });
    const one = await store.edit("b", { file: "board.json", base: store.files("b")!.files["board.json"]!.sha, uploads: [file([box("a", 1, 0)])] });
    const two = await store.edit("b", { file: "board.json", base: one.rev, uploads: [file([box("a", 2, 0)])], apart: true });
    expect([one.site.current, two.site.current]).toEqual([2, 3]);
    // Neither is taken for the version an agent's turn made.
    expect(store.versionSince("b", 0)).toBe(1);
  });
  test("a picture a version published meanwhile left out comes back with the board that shows it", async () => {
    const { store } = memoryStore();
    const img = { id: "p", type: "image", file: "images/a.png", x: 0, y: 0, w: 10, h: 10 };
    await store.publish({ name: "b", uploads: [file([img]), { path: "images/a.png", bytes: enc("png") }] });
    await store.publish({ name: "b", uploads: [file([box("a", 0, 0)])] });
    const kept = await store.edit("b", { file: "board.json", base: store.files("b")!.files["board.json"]!.sha, uploads: [file([img])], apart: true });
    expect(kept.site.current).toBe(3);
    expect(Object.keys(store.files("b")!.files).sort()).toEqual(["board.json", "images/a.png"]);
    const never = await store.edit("b", { file: "board.json", base: kept.rev, uploads: [file([{ ...img, file: "images/none.png" }])] }).catch((e: PageError) => e.code);
    expect(never).toBe("whiteboard_file_missing");
  });
});

describe("boards of the Whiteboard app", () => {
  const rect = (x: number, y: number, w: number, h: number) => ({ min: { x, y }, max: { x: x + w, y: y + h } });
  const doc = (shapes: unknown[]) => JSON.stringify({ format: 1, next_id: 9, shapes });
  test("every shape is carried over, in its frame, in order", () => {
    const { board, left } = fromApp(doc([
      { id: "s1", type: "frame", rect: rect(100, 100, 400, 300), name: "F", style: {} },
      { id: "s2", type: "geo", geo: "x_box", rect: rect(120, 130, 50, 50), label: "L", frame: "s1", style: { color: "light_red", fill: "solid", size: "l", dash: "draw", opacity: 50 }, rotation: Math.PI / 2 },
      { id: "s3", type: "note", rect: rect(600, 0, 200, 200), text: "N", style: { color: "green" }, group: "g:1" },
      { id: "s4", type: "text", rect: rect(0, 0, 10, 24.3), text: "a wide text", style: { size: "s" } },
      { id: "s5", type: "pen", points: [{ x: 1, y: 2 }], style: { size: "s" } },
      { id: "s6", type: "arrow", start: { point: { x: 0, y: 0 }, bind: "s2" }, end: { point: { x: 9, y: 9 }, bind: "gone" }, label: "", style: {} },
      { id: "s7", type: "highlight", points: [{ x: 0, y: 0 }, { x: 50, y: 0 }], style: {} },
      { id: "s8", type: "image", rect: rect(0, 0, 10, 10), asset: "abc", crop: { x0: 0, y0: 0, x1: 0.5, y1: 1 }, style: {} },
      { id: "s9", type: "image", rect: rect(0, 0, 10, 10), asset: "missing", style: {} },
    ]), "T", (a) => (a === "abc" ? "images/abc.png" : null));
    expect(left).toEqual(["image s9"]);
    const p = read(board);
    expect(p.items.map((i) => i.id)).toEqual(["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"]);
    const by = byId(p.items);
    expect(by.get("s2")).toMatchObject({ x: 120, y: 130, frame: "s1", shape: "x-box", stroke: "light-red", fill: "tint", line: 5, dash: "draw", opacity: 50, rotation: 90 });
    expect(by.get("s3")).toMatchObject({ group: "g-1", color: "green", center: true });
    expect((by.get("s4") as { lines: string[] }).lines).toEqual(["a wide text"]);
    expect(by.get("s6")).toMatchObject({ from: "s2", to: null });
    expect(renderSvg(p, { paint: "light", standalone: true, src: (f) => f })).toContain("images/abc.png");
  });
  test("a newer document is refused", () => expect(() => fromApp(JSON.stringify({ format: 2, shapes: [] }), "", () => null)).toThrow("format 2"));
});
