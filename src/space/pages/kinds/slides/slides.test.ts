import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { previewHandler, PREVIEW_CSP } from "../../api.ts";
import { cleanChips } from "../../chat.ts";
import type { PageError } from "../../errors.ts";
import { describeChips, editorMessage } from "../../prompt.ts";
import { siteHandler } from "../../sites.ts";
import { normalize } from "../../store.ts";
import { enc, memoryStore as setup } from "../../testing.ts";
import { ERROR_TEXT, kindOf, MARKERS_TEXT } from "../index.ts";
import { parseDeck, sections } from "./format.ts";
import { slides } from "./index.ts";

const EXAMPLE = Bun.fileURLToPath(new URL("../../../../../skills/publish-page/examples/slides/", import.meta.url));

/** The example deck as uploads, under one top folder as the CLI would send it. */
async function example(): Promise<{ path: string; bytes: Uint8Array }[]> {
  const out: { path: string; bytes: Uint8Array }[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out.push({ path: `slides/${relative(EXAMPLE, p).split(sep).join("/")}`, bytes: new Uint8Array() });
    }
  };
  walk(EXAMPLE);
  for (const f of out) f.bytes = new Uint8Array(await Bun.file(join(EXAMPLE, f.path.slice("slides/".length))).arrayBuffer());
  return out;
}

describe("slide decks", () => {
  const json = (o: unknown) => JSON.stringify(o);
  const has = (...files: string[]) => (p: string) => files.includes(p);
  const code = (o: unknown, files = has("slides/a.html", "slides/b.html", "x.html")) => {
    try {
      parseDeck(typeof o === "string" ? o : json(o), files);
      return "ok";
    } catch (e) {
      return (e as PageError).code;
    }
  };

  test("deck.json: defaults, sizes, and every mistake has its code", () => {
    const d = parseDeck(json({ title: " Q3 ", slides: ["a", { id: "b", title: "Bee", notes: "  say hi \n", section: "Two" }, { id: "c", file: "./x.html" }] }), has("slides/a.html", "slides/b.html", "x.html"));
    expect(d).toMatchObject({ title: "Q3", size: "16:9", w: 1920, h: 1080 });
    expect(d.slides).toEqual([
      { id: "a", title: "a", file: "slides/a.html" },
      { id: "b", title: "Bee", file: "slides/b.html", notes: "say hi", section: "Two" },
      { id: "c", title: "c", file: "x.html" },
    ]);
    expect(parseDeck(json({ size: "4:3", slides: ["a"] }), has("slides/a.html"))).toMatchObject({ size: "4:3", w: 1440, h: 1080 });
    expect(code("{nope")).toBe("slides_invalid");
    expect(code([])).toBe("slides_invalid");
    expect(code({ slides: [] })).toBe("slides_invalid");
    expect(code({ slides: [{ id: "bad id" }] })).toBe("slides_invalid");
    expect(code({ slides: ["a", "a"] })).toBe("slides_duplicate_id");
    expect(code({ slides: ["zz"] })).toBe("slides_file_missing");
    expect(code({ slides: [{ id: "a", file: "../a.html" }] })).toBe("slides_invalid");
    expect(code({ slides: [{ id: "a", file: "a.png" }] })).toBe("slides_invalid");
    expect(code({ slides: [{ id: "a", notes: 3 }] })).toBe("slides_invalid");
    expect(code({ size: "21:9", slides: ["a"] })).toBe("slides_bad_size");
    for (const c of Object.keys(slides.errors!)) expect(ERROR_TEXT[c]).toBeTruthy();
  });

  test("sections run from the slide that names one until the next", () => {
    const d = parseDeck(json({ slides: ["a", { id: "b", section: "S" }, "c", { id: "d", section: "T" }] }), () => true);
    expect(sections(d).map((g) => [g.name, g.slides.map((s) => s.id)])).toEqual([["", ["a"]], ["S", ["b", "c"]], ["T", ["d"]]]);
  });

  test("the example publishes as a deck, deck.json wins over index.html, and the marker is listed", async () => {
    const { store } = setup();
    const files = await example();
    expect(normalize(files).some((f) => f.path === "deck.json")).toBe(true);
    const s = await store.publish({ name: "talk", uploads: files });
    expect(s.kind).toBe("slides");
    expect(store.versions("talk")[0]!.kind).toBe("slides");
    expect(kindOf((p) => p === "deck.json" || p === "index.html")?.id).toBe("slides");
    expect(kindOf((p) => p === "deck.json" || p === "canvas.json")?.id).toBe("slides");
    expect(MARKERS_TEXT).toContain("deck.json (slide deck)");
    await expect(store.publish({ name: "talk", uploads: [{ path: "deck.json", bytes: enc(json({ slides: ["gone"] })) }] })).rejects.toMatchObject({ code: "slides_file_missing" });
  });

  test("the pages port shows the deck at the root and each slide at its own address", async () => {
    const { store } = setup();
    await store.publish({ name: "talk", uploads: await example() });
    const h = siteHandler(store, { domain: "" });
    const root = await h(new Request("http://x/p/talk/"));
    expect(root.status).toBe(200);
    const html = await root.text();
    expect(html).toContain("<title>Shipping small</title>");
    expect(html).toContain('"file":"slides/cover.html"');
    expect(html).toContain('"w":1920');
    expect(html).not.toContain("overlay");
    expect(await (await h(new Request("http://x/p/talk/slides/results.html"))).text()).toContain("Six months later");
    const alone = await h(new Request("http://x/p/talk/_k/slide/results"));
    expect(alone.status).toBe(302);
    expect(new URL(alone.headers.get("location")!, "http://x/p/talk/_k/slide/results").pathname).toBe("/p/talk/slides/results.html");
    expect((await h(new Request("http://x/p/talk/_k/slide/nope"))).status).toBe(404);
    expect((await h(new Request("http://x/p/talk/_k/other"))).status).toBe(404);
    // The app's preview: the same deck, sandboxed; the slides get the overlay.
    const admin = previewHandler(store);
    const pre = await admin(new Request("http://x/pages/preview/talk@1/"));
    expect(pre.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    expect(await (await admin(new Request("http://x/pages/preview/talk@1/slides/cover.html"))).text()).toContain("/pages/overlay.js");
    const view = await slides.viewData!({ store, files: store.files("talk")!.files, readFile: async (p) => store.objects.get(store.files("talk")!.files[p]!.sha) });
    expect((view as { slides: unknown[] }).slides.length).toBe(8);
  });

  test("slide comments: the agent is told the slide's title, id and file", () => {
    const [el, whole] = cleanChips([
      { kind: "element", path: "/slides/results.html", selector: "table", tag: "table", text: "Measure", part: "results", partTitle: "Six months later", box: { x: 128, y: 300, w: 1664, h: 500 } },
      { kind: "part", path: "/slides/cover.html", selector: "", part: "cover", partTitle: "Shipping small", x: 0.5, y: 0.4 },
    ]);
    const d = describeChips([el!, whole!], slides.partNoun);
    expect(d).toContain('on the slide "Six months later" (id `results`, file slides/results.html)');
    expect(d).toContain('The whole slide "Shipping small" (id `cover`, file slides/cover.html)');
    const m = editorMessage({ name: "talk", version: 2, url: "u", kind: slides }, "fewer rows", [el!], { workDir: "/w", publish: "space pages publish", first: true });
    expect(m).toContain("deck.json and the slide files");
    expect(m).toContain("This page is a slide deck");
  });
});
