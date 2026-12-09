import { describe, expect, test } from "bun:test";
import { adminFallback, PREVIEW_CSP } from "../../api.ts";
import { cleanChips } from "../../chat.ts";
import type { PageError } from "../../errors.ts";
import { describeChips, editorMessage } from "../../prompt.ts";
import { siteHandler } from "../../sites.ts";
import { normalize } from "../../store.ts";
import { enc, memoryStore as setup } from "../../testing.ts";
import { bounds, GAP_Y, HEADING_H, parseCanvas, place, SECTION_GAP } from "./format.ts";
import { design } from "./index.ts";

describe("design pages", () => {
  const canvas = (o: unknown) => JSON.stringify(o);
  const board = (id: string, extra: Record<string, unknown> = {}) => ({ id, file: `${id}.html`, w: 400, h: 300, ...extra });
  const has = (...files: string[]) => (p: string) => files.includes(p);

  test("canvas.json: defaults, and every mistake has its code", () => {
    const c = parseCanvas(canvas({ title: "Cards", boards: [board("a"), board("b", { title: "Bee", section: "States" })] }), has("a.html", "b.html"));
    expect(c.pages).toEqual([{ id: "main", name: "" }]);
    expect(c.boards[0]).toEqual({ id: "a", title: "a", file: "a.html", w: 400, h: 300, page: "main" });
    expect(c.boards[1]!.section).toBe("States");
    const code = (o: unknown, files = has("a.html", "b.html")) => {
      try {
        parseCanvas(typeof o === "string" ? o : canvas(o), files);
        return "ok";
      } catch (e) {
        return (e as PageError).code;
      }
    };
    expect(code("{nope")).toBe("canvas_invalid");
    expect(code({ boards: [] })).toBe("canvas_invalid");
    expect(code({ boards: [board("a"), board("a")] })).toBe("canvas_duplicate_board");
    expect(code({ boards: [board("c")] })).toBe("canvas_file_missing");
    expect(code({ boards: [board("a", { w: 20 })] })).toBe("canvas_bad_size");
    expect(code({ boards: [board("a", { h: "tall" })] })).toBe("canvas_bad_size");
    expect(code({ boards: [board("a", { page: "x" })] })).toBe("canvas_unknown_page");
    expect(code({ boards: [board("a", { x: 3 })] })).toBe("canvas_invalid");
    expect(code({ boards: [board("a", { file: "../a.html" })] })).toBe("canvas_invalid");
    expect(code({ boards: [board("a", { file: "a.png" })] })).toBe("canvas_invalid");
  });

  test("layout: sections in order of first appearance, rows wrap, given places stay", () => {
    const c = parseCanvas(canvas({
      pages: [{ id: "one", name: "One" }, { id: "two", name: "Two" }],
      boards: [
        board("a", { section: "S1", w: 1500 }), board("b", { section: "S1", w: 1500 }), board("c", { section: "S2" }),
        board("d", { page: "two", x: 100, y: 50 }), board("e", { page: "two" }),
      ],
    }), () => true);
    const p = place(c);
    const at = Object.fromEntries(p.boards.map((b) => [b.id, [b.x, b.y]]));
    expect(at.a).toEqual([0, HEADING_H]);
    // b would pass the row width: next row.
    expect(at.b).toEqual([0, HEADING_H + 300 + GAP_Y]);
    expect(p.headings.map((h) => h.text)).toEqual(["S1", "S2"]);
    expect(at.c![1]).toBe(p.headings[1]!.y + HEADING_H);
    expect(at.d).toEqual([100, 50]);
    expect(at.e).toEqual([100, 50 + 300 + SECTION_GAP]);
    expect(bounds(p, "two")).toEqual({ x: 100, y: 50, w: 400, h: 300 + SECTION_GAP + 300 });
  });

  test("publish: a design needs no index.html, and its canvas.json is checked", async () => {
    const { store } = setup();
    const files = [
      { path: "cards/canvas.json", bytes: enc(canvas({ title: "Cards", boards: [board("a"), board("b")] })) },
      { path: "cards/a.html", bytes: enc("<p>A</p>") },
      { path: "cards/b.html", bytes: enc("<p>B</p>") },
    ];
    // One top folder is unwrapped; the lone-HTML-is-the-index rule does not touch a design.
    expect(normalize(files).map((f) => f.path).sort()).toEqual(["a.html", "b.html", "canvas.json"]);
    const s = await store.publish({ name: "cards", uploads: files });
    expect(s.kind).toBe("design");
    expect(store.versions("cards")[0]!.kind).toBe("design");
    await expect(store.publish({ name: "cards", uploads: [{ path: "canvas.json", bytes: enc(canvas({ boards: [board("a")] })) }] })).rejects.toMatchObject({ code: "canvas_file_missing" });
    const plainPage = await store.publish({ name: "plain", uploads: [{ path: "index.html", bytes: enc("x") }] });
    expect(plainPage.kind).toBe("page");
  });

  test("the pages port shows the canvas at the root and each board at its own address", async () => {
    const { store } = setup();
    await store.publish({ name: "cards", uploads: [
      { path: "canvas.json", bytes: enc(canvas({ title: "Cards <b>", boards: [board("a"), board("b")] })) },
      { path: "a.html", bytes: enc("<p>A</p>") },
      { path: "b.html", bytes: enc("<p>B</p>") },
    ] });
    const h = siteHandler(store, { domain: "" });
    const root = await h(new Request("http://x/p/cards/"));
    expect(root.status).toBe(200);
    const html = await root.text();
    expect(html).toContain("<title>Cards &lt;b&gt;</title>");
    expect(html).toContain('"file":"a.html"');
    expect(html).not.toContain("Cards <b>");
    expect(html).not.toContain("overlay");
    expect(await (await h(new Request("http://x/p/cards/b.html"))).text()).toBe("<p>B</p>");
    // The app's preview: the same canvas, sandboxed; the boards get the overlay.
    const admin = adminFallback(store);
    const pre = await admin(new Request("http://x/preview/cards@1/"));
    expect(pre.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    expect(await (await admin(new Request("http://x/preview/cards@1/a.html"))).text()).toContain("/_wpages/overlay.js");
  });

  test("board comments: chips keep the board, and the agent is told which board and file", () => {
    const [el, whole] = cleanChips([
      { kind: "element", path: "/a.html", selector: "h1", tag: "h1", text: "Hi", part: "a", partTitle: "Card A", box: { x: 1, y: 2, w: 30, h: 40 } },
      { kind: "part", path: "/b.html", selector: "ignored", part: "b", partTitle: "Card B", x: 1, y: 0 },
    ]);
    expect(el).toMatchObject({ part: "a", partTitle: "Card A", box: { x: 1, y: 2, w: 30, h: 40 } });
    expect(whole).toMatchObject({ kind: "part", selector: "", part: "b", x: 1, y: 0 });
    expect(() => cleanChips([{ kind: "part", path: "/b.html" }])).toThrow();
    const d = describeChips([el!, whole!], design.partNoun);
    expect(d).toContain('on the board "Card A" (id `a`, file a.html)');
    expect(d).toContain('The whole board "Card B" (id `b`, file b.html)');
    const m = editorMessage({ name: "cards", version: 2, url: "u", kind: design }, "bigger", [whole!], { workDir: "/w", cli: "cli.ts", first: true });
    expect(m).toContain("canvas.json and the board files");
    expect(m).toContain("This page is a design");
  });
});

test("stored board comments become part comments", () => {
  const { store } = setup();
  store.db.exec("INSERT INTO sites (name, current, created_at, updated_at) VALUES ('d', 1, 1, 1)");
  store.db.exec(`INSERT INTO threads (site, anchor, created_at) VALUES ('d', '{"kind":"board","path":"/a.html","selector":"","board":"a","boardTitle":"A"}', 1)`);
  (store as unknown as { migrate(): void }).migrate();
  expect(store.threads("d")[0]!.anchor).toEqual({ kind: "part", path: "/a.html", selector: "", part: "a", partTitle: "A" });
});

describe("kind paths and item anchors", () => {
  test("/_k/ is the kind's: a board alone, 404 for the rest; uploads may not use it", async () => {
    const { store } = setup();
    await store.publish({ name: "cards", uploads: [
      { path: "canvas.json", bytes: enc(JSON.stringify({ title: "C", boards: [{ id: "a", file: "a.html", w: 100, h: 100 }] })) },
      { path: "a.html", bytes: enc("<h1>A</h1>") },
    ] });
    const handle = siteHandler(store, { domain: "" });
    const r = await handle(new Request("http://x/p/cards/_k/board/a"));
    expect(r.status).toBe(302);
    expect(new URL(r.headers.get("location")!, "http://x/p/cards/_k/board/a").pathname).toBe("/p/cards/a.html");
    expect((await handle(new Request("http://x/p/cards/_k/nothing"))).status).toBe(404);
    expect((await handle(new Request("http://x/p/cards/_k/board/a", { method: "POST" }))).status).toBe(405);
    expect(() => normalize([{ path: "index.html", bytes: enc("x") }, { path: "_k/a.css", bytes: enc("x") }])).toThrow("reserved_path");
  });

  test("an item anchor is cleaned and named to the agent by its label and detail", () => {
    const [c] = cleanChips([{ kind: "item", path: "/", selector: "x", key: "B3", label: "Cell B3", detail: "Revenue Q3 = 1200", data: { sheet: "s1", value: 1200 }, x: 0.5, y: 0.5 }]);
    expect(c).toMatchObject({ kind: "item", selector: "", key: "B3", label: "Cell B3", data: { sheet: "s1", value: 1200 } });
    expect(() => cleanChips([{ kind: "item", path: "/" }])).toThrow();
    expect(() => cleanChips([{ kind: "item", path: "/", key: "k", data: { big: "x".repeat(3000) } }])).toThrow();
    expect(describeChips([c!])).toContain("Cell B3");
    expect(describeChips([c!])).toContain("Revenue Q3 = 1200");
  });
});
