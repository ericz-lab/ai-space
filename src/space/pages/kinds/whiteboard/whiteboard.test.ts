import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { previewHandler, PREVIEW_CSP } from "../../api.ts";
import { cleanChips } from "../../chat.ts";
import type { PageError } from "../../errors.ts";
import { describeChips, editorMessage } from "../../prompt.ts";
import { siteHandler } from "../../sites.ts";
import { normalize } from "../../store.ts";
import { enc, memoryStore as setup } from "../../testing.ts";
import { findAnchor, itemAnchor, pointAnchor } from "../../../../web/pages/kinds/whiteboard/anchor.ts";
import { STRINGS } from "../../../../web/pages/kinds/whiteboard/strings.ts";
import { imageSize, parseBoard } from "./format.ts";
import { whiteboard } from "./index.ts";
import { FLOW, FRAME, NOTE, place, type PItem, type Placed, wrap } from "./layout.ts";
import { renderSvg } from "./svg.ts";

const json = (o: unknown) => JSON.stringify(o);
const any = () => true;
const board = (items: unknown[], extra: Record<string, unknown> = {}) => place(parseBoard(json({ items, ...extra }), any));
const at = (p: Placed, id: string) => p.items.find((i) => i.id === id)!;
const t = (k: string) => STRINGS.en[k] ?? k;

const EXAMPLE = new URL("../../../../../skills/publish-page/examples/whiteboard/", import.meta.url);
async function exampleUploads(dir = EXAMPLE) {
  const names = await readdir(dir);
  return Promise.all(names.map(async (n) => ({ path: n, bytes: new Uint8Array(await Bun.file(new URL(n, dir)).arrayBuffer()) })));
}

describe("board.json", () => {
  test("defaults, and every mistake has its code", () => {
    const b = parseBoard(json({ title: "T", items: [{ id: "a", type: "note", text: "Hi" }] }), any);
    expect(b.layout).toBe("column");
    expect(b.items[0]).toEqual({ id: "a", type: "note", text: "Hi", color: "yellow", size: "body" });
    const code = (o: unknown, has: (p: string) => boolean = any) => {
      try {
        parseBoard(typeof o === "string" ? o : json(o), has);
        return "ok";
      } catch (e) {
        return (e as PageError).code;
      }
    };
    expect(code("{nope")).toBe("whiteboard_invalid");
    expect(code({ items: [] })).toBe("whiteboard_invalid");
    expect(code({ items: [{ id: "a b", type: "note" }] })).toBe("whiteboard_invalid");
    expect(code({ items: [{ id: "a", type: "sticker" }] })).toBe("whiteboard_invalid");
    expect(code({ items: [{ id: "a", type: "note", color: "teal" }] })).toBe("whiteboard_invalid");
    expect(code({ items: [{ id: "a", type: "note", color: "#12ab34" }] })).toBe("ok");
    expect(code({ items: [{ id: "a", type: "note", x: 3 }] })).toBe("whiteboard_invalid");
    expect(code({ items: [{ id: "a", type: "frame", layout: "circle" }] })).toBe("whiteboard_invalid");
    expect(code({ items: [{ id: "a", type: "note" }, { id: "f", type: "frame", items: [{ id: "a", type: "note" }] }] })).toBe("whiteboard_duplicate_id");
    expect(code({ items: [{ id: "a", type: "note" }, { id: "c", type: "connector", from: "a", to: "zz" }] })).toBe("whiteboard_unknown_item");
    expect(code({ items: [{ id: "a", type: "note" }, { id: "c", type: "connector", from: "a", to: [10, 20] }] })).toBe("ok");
    expect(code({ items: [{ id: "i", type: "image", file: "pic.png" }] }, () => false)).toBe("whiteboard_file_missing");
    expect(code({ items: [{ id: "i", type: "image", file: "../pic.png" }] })).toBe("whiteboard_invalid");
    expect(code({ items: [{ id: "s", type: "stroke", points: [[0, 0]] }] })).toBe("whiteboard_invalid");
  });

  test("image sizes are read from the files' headers", () => {
    const png = new Uint8Array(32);
    png.set([0x89, 0x50, 0x4e, 0x47], 0);
    png.set([0, 0, 1, 44, 0, 0, 0, 200], 16);
    expect(imageSize(png)).toEqual({ w: 300, h: 200 });
    expect(imageSize(enc('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 250">'))).toEqual({ w: 400, h: 250 });
    expect(imageSize(enc("nothing"))).toBeNull();
  });
});

describe("layout", () => {
  test("text wraps by words, and by character in Chinese", () => {
    expect(wrap("one two three four five six", 18, 120).length).toBeGreaterThan(1);
    expect(wrap("one two three four five six", 18, 120).every((l) => !l.startsWith(" "))).toBe(true);
    expect(wrap("这是一段比较长的中文便利贴内容需要换行", 18, 100).length).toBeGreaterThan(2);
    expect(wrap("a\nb", 18, 500)).toEqual(["a", "b"]);
  });

  test("a frame lays its notes out in a grid and grows around them", () => {
    const p = board([{ id: "f", type: "frame", title: "Ideas", columns: 2, items: [1, 2, 3].map((n) => ({ id: `n${n}`, type: "note", text: `idea ${n}` })) }]);
    const [n1, n2, n3] = ["n1", "n2", "n3"].map((id) => at(p, id));
    expect([n1!.x, n1!.y]).toEqual([FRAME.pad, FRAME.title]);
    expect([n2!.x, n2!.y]).toEqual([FRAME.pad + NOTE.w + FRAME.gap, FRAME.title]);
    expect([n3!.x, n3!.y]).toEqual([FRAME.pad, FRAME.title + NOTE.h + FRAME.gap]);
    const f = at(p, "f");
    expect(f.w).toBe(FRAME.pad * 2 + NOTE.w * 2 + FRAME.gap);
    expect(f.h).toBe(FRAME.title + NOTE.h * 2 + FRAME.gap + FRAME.pad);
    expect(n1!.frame).toBe("f");
  });

  test("row, column and given places; children of a placed frame are relative to it", () => {
    const p = board([
      { id: "r", type: "group", layout: "row", gap: 10, items: [{ id: "a", type: "note" }, { id: "b", type: "note" }] },
      { id: "f", type: "frame", x: 1000, y: 50, items: [{ id: "c", type: "note", x: 40, y: 80 }] },
    ]);
    expect([at(p, "a").x, at(p, "b").x]).toEqual([0, NOTE.w + 10]);
    expect([at(p, "c").x, at(p, "c").y]).toEqual([1040, 130]);
  });

  test("flow: a layered graph by the connectors, with room for labels", () => {
    const p = board([
      { id: "f", type: "frame", layout: "flow", items: [
        { id: "a", type: "shape", text: "Start" }, { id: "b", type: "shape", text: "Check" },
        { id: "c", type: "shape", text: "Yes" }, { id: "d", type: "shape", text: "No" },
      ] },
      { id: "e1", type: "connector", from: "a", to: "b" },
      { id: "e2", type: "connector", from: "b", to: "c", label: "yes", route: "elbow" },
      { id: "e3", type: "connector", from: "b", to: "d", label: "no", route: "elbow" },
      { id: "e4", type: "connector", from: "d", to: "a" },
    ]);
    const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => at(p, id));
    expect(b!.x).toBeGreaterThanOrEqual(a!.x + a!.w + FLOW.layer);
    // The cycle back to a is broken; c and d share the third layer, one above the other.
    expect(c!.x).toBe(d!.x);
    expect(c!.x).toBeGreaterThanOrEqual(b!.x + b!.w + FLOW.layer + FLOW.label);
    expect(Math.abs(c!.y - d!.y)).toBeGreaterThanOrEqual(c!.h);
    const e2 = at(p, "e2");
    if (e2.type !== "connector") throw new Error("connector");
    expect(e2.points.length).toBe(4);
    expect(e2.points[0]![0]).toBeGreaterThan(b!.x + b!.w);
    expect(e2.points.at(-1)![0]).toBeLessThan(c!.x);
  });

  test("drawing order: frames first, connectors under notes", () => {
    const p = board([{ id: "n", type: "note" }, { id: "f", type: "frame" }, { id: "c", type: "connector", from: "n", to: "f" }]);
    expect(p.items.map((i) => i.id)).toEqual(["f", "c", "n"]);
  });

  test("the SVG escapes what people wrote", () => {
    const p = board([{ id: "n", type: "note", text: "<script>alert(1)</script> & co" }], { title: "A <b>" });
    const s = renderSvg(p, { paint: "light", standalone: true, src: (f) => f });
    expect(s).not.toContain("<script>");
    expect(s).toContain("&lt;script&gt;");
    expect(s).toContain("<title>A &lt;b&gt;</title>");
    expect(renderSvg(p, { paint: "vars", hit: true, src: (f) => f })).toContain('data-id="n"');
  });
});

describe("anchors", () => {
  const v1 = board([
    { id: "f", type: "frame", title: "Pain points", items: [{ id: "a", type: "note", text: "Links expire" }, { id: "b", type: "note", text: "No sample" }] },
    { id: "s", type: "shape", text: "Start" }, { id: "e", type: "shape", text: "End" },
    { id: "c", type: "connector", from: "s", to: "e", label: "then" },
  ]);

  test("an item tells the agent its type, words, id and frame", () => {
    const a = itemAnchor(v1, at(v1, "a"), { x: at(v1, "a").x + 10, y: at(v1, "a").y + 10 }, t);
    expect(a.key).toBe("a");
    expect(a.label).toBe("Note · Links expire");
    expect(a.detail).toBe('note "Links expire" (id `a`) in frame "Pain points" (id `f`)');
    const c = itemAnchor(v1, at(v1, "c"), { x: 0, y: 0 }, t);
    expect(c.detail).toContain('from shape "Start" (id `s`) to shape "End" (id `e`), label "then"');
    const [chip] = cleanChips([{ kind: "item", path: "/", selector: "", ...a }]);
    expect(describeChips([chip!], whiteboard.partNoun)).toContain("in frame \"Pain points\"");
  });

  test("re-found on a new version: by id, by type and words, a point by its frame; gone is null", () => {
    const a = itemAnchor(v1, at(v1, "a"), at(v1, "a"), t);
    const pt = pointAnchor(v1, { x: at(v1, "f").x + 20, y: at(v1, "f").y + 250 }, t);
    expect(pt.data.frame).toBe("f");
    expect(pt.detail).toContain('inside frame "Pain points"');
    const v2 = board([
      { id: "x", type: "shape", text: "first" },
      { id: "f", type: "frame", title: "Pain points", items: [{ id: "b", type: "note", text: "No sample" }, { id: "a2", type: "note", text: "Links expire" }] },
    ]);
    const moved = findAnchor(v2, a.key, a.data) as PItem;
    expect(moved.id).toBe("a2");
    const f2 = at(v2, "f");
    expect(findAnchor(v2, pt.key, pt.data)).toEqual({ x: f2.x + 20, y: f2.y + 250, w: 0, h: 0 });
    expect(findAnchor(v2, "s", { type: "shape", text: "Start", x: 0, y: 0 })).toBeNull();
    expect((findAnchor(v2, "b", undefined) as PItem).id).toBe("b");
  });
});

describe("publishing and serving", () => {
  test("the example publishes as a whiteboard; the pages port shows it and exports it", async () => {
    const { store } = setup();
    const uploads = await exampleUploads();
    expect(normalize(uploads).some((f) => f.path === "board.json")).toBe(true);
    const s = await store.publish({ name: "retro", uploads });
    expect(s.kind).toBe("whiteboard");
    const h = siteHandler(store, { domain: "" });
    const root = await h(new Request("http://x/p/retro/"));
    expect(root.status).toBe(200);
    const html = await root.text();
    expect(html).toContain("<title>Onboarding workshop — week 47</title>");
    expect(html).toContain('"type":"note"');
    expect(html).not.toContain("overlay");
    const svg = await h(new Request("http://x/p/retro/_k/board.svg"));
    expect(svg.headers.get("content-type")).toContain("image/svg+xml");
    const text = await svg.text();
    expect(text).toContain("<svg xmlns=");
    expect(text).toContain("data:image/svg+xml;base64,");
    expect(text).toContain("Magic-link sign-in,");
    expect((await h(new Request("http://x/p/retro/_k/board-dark.svg"))).status).toBe(200);
    expect((await h(new Request("http://x/p/retro/_k/other"))).status).toBe(404);
    expect((await h(new Request("http://x/p/retro/funnel.svg"))).status).toBe(200);
    const pre = await previewHandler(store)(new Request("http://x/pages/preview/retro@1/_k/board.svg"));
    expect(pre.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    const { files } = store.files("retro")!;
    const view = (await whiteboard.viewData!({ store, files, readFile: async (p) => (files[p] ? store.objects.get(files[p]!.sha) : null) })) as Placed;
    expect(view.items.find((i) => i.id === "chart")).toMatchObject({ w: 400, h: 250 });
  });

  test("a broken board is refused at publish with its code", async () => {
    const { store } = setup();
    await expect(store.publish({ name: "b", uploads: [{ path: "board.json", bytes: enc(json({ items: [{ id: "i", type: "image", file: "x.png" }] })) }] }))
      .rejects.toMatchObject({ code: "whiteboard_file_missing" });
  });

  test("the agent is told what a whiteboard is", () => {
    const m = editorMessage({ name: "retro", version: 2, url: "u", kind: whiteboard }, "move it", [], { workDir: "/w", publish: "space pages publish", first: true });
    expect(m).toContain("This page is a whiteboard");
    expect(m).toContain("board.json");
  });
});
