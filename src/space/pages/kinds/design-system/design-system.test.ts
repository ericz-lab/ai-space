import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { previewHandler, PREVIEW_CSP } from "../../api.ts";
import { cleanChips } from "../../chat.ts";
import type { PageError } from "../../errors.ts";
import { describeChips, editorMessage } from "../../prompt.ts";
import { siteHandler } from "../../sites.ts";
import { enc, memoryStore as setup } from "../../testing.ts";
import { markdown } from "../../../../web/pages/kinds/design-system/markdown.ts";
import { allTokens, contrast, describeToken, inferPairs, level, parseColor, parseSystem, tokensCss, tokensJson } from "./format.ts";
import { componentHtml, designSystem, type SystemView } from "./index.ts";

const EXAMPLE = new URL("../../../../../skills/publish-page/examples/design-system/", import.meta.url);

/** The example folder as uploads. */
async function example(): Promise<{ path: string; bytes: Uint8Array }[]> {
  const root = Bun.fileURLToPath(EXAMPLE);
  const out: { path: string; bytes: Uint8Array }[] = [];
  for (const f of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue;
    const full = join(f.parentPath, f.name);
    out.push({ path: relative(root, full).split(sep).join("/"), bytes: new Uint8Array(await Bun.file(full).arrayBuffer()) });
  }
  return out;
}

const json = (o: unknown) => JSON.stringify(o);
const all = () => true;
const code = (text: string, has: (p: string) => boolean = all) => {
  try {
    parseSystem(text, has);
    return "ok";
  } catch (e) {
    return (e as PageError).code;
  }
};

describe("design-system.json", () => {
  test("tokens: palettes, roles naming them, dark values, units and paths", () => {
    const s = parseSystem(json({
      name: "Mini",
      colors: {
        palettes: { Blue: { "blue-500": "#2563EB", "blue-300": "#93C5FD" } },
        roles: {
          background: { value: "#FFFFFF", dark: "#0B0B0C" },
          text: { value: "#111111", dark: "#F2F2F2", usage: "Body" },
          accent: { value: "{blue-500}", dark: "{blue-300}" },
          "on-accent": "#FFFFFF",
          link: "{accent}",
        },
      },
      typography: { families: { sans: "Inter, sans-serif" }, styles: { body: { size: 16, lineHeight: 1.5 } } },
      spacing: { "0": 0, "1": 4 },
      radii: { md: "0.5rem" },
      motion: { durations: { fast: 120 } },
    }), all);
    expect(s.palettes[0]!.tokens.map((t) => t.path)).toEqual(["color.blue-500", "color.blue-300"]);
    const role = (n: string) => s.roles.find((r) => r.name === n)!;
    expect(role("accent")).toMatchObject({ value: "#2563EB", dark: "#93C5FD", ref: "{blue-500}", css: "--color-accent", at: "colors.roles.accent" });
    // A role naming another role follows it in both modes.
    expect(role("link")).toMatchObject({ value: "#2563EB", dark: "#93C5FD" });
    expect(role("on-accent").dark).toBeUndefined();
    expect(s.styles[0]).toMatchObject({ path: "type.body", family: "sans", size: "16px", lineHeight: "1.5", weight: "400", value: "400 16px/1.5 var(--font-sans)" });
    expect(s.spacing.map((t) => t.value)).toEqual(["0px", "4px"]);
    expect(s.radii[0]!.value).toBe("0.5rem");
    expect(s.durations[0]!.value).toBe("120ms");
    expect(s.pairs).toEqual([{ text: "text", bg: "background" }, { text: "on-accent", bg: "accent" }]);
    expect(describeToken(role("accent"))).toBe("token color.accent (CSS var(--color-accent)) = light #2563EB, dark #93C5FD (written as {blue-500}); in design-system.json at colors.roles.accent");
  });

  test("every mistake has its code", () => {
    expect(code("{nope")).toBe("design_system_invalid");
    expect(code(json({ colors: {} }))).toBe("design_system_invalid");
    expect(code(json({ name: "x", colors: { roles: { "bad name": "#fff" } } }))).toBe("design_system_bad_token");
    expect(code(json({ name: "x", colors: { roles: { a: "red; } body { x: y" } } }))).toBe("design_system_bad_token");
    expect(code(json({ name: "x", colors: { roles: { a: "url(http://x)" } } }))).toBe("design_system_bad_token");
    expect(code(json({ name: "x", colors: { roles: { a: "{missing}" } } }))).toBe("design_system_bad_ref");
    expect(code(json({ name: "x", spacing: { a: "{b}" } }))).toBe("design_system_bad_token");
    expect(code(json({ name: "x", colors: { roles: { a: "{b}", b: "{a}" } } }))).toBe("design_system_bad_ref");
    expect(code(json({ name: "x", colors: { palettes: { P: { a: "#fff" } }, roles: { a: "#000" } } }))).toBe("design_system_duplicate");
    expect(code(json({ name: "x", typography: { families: { sans: "A" }, styles: { body: { family: "serif", size: 16 } } } }))).toBe("design_system_bad_ref");
    expect(code(json({ name: "x", components: [{ id: "a", file: "a.html" }, { id: "a", file: "a.html" }] }))).toBe("design_system_duplicate");
    expect(code(json({ name: "x", components: [{ id: "a", file: "a.html" }] }), () => false)).toBe("design_system_file_missing");
    expect(code(json({ name: "x", components: [{ id: "a", file: "../a.html" }] }))).toBe("design_system_invalid");
    expect(code(json({ name: "x", components: [{ id: "a", file: "a.png" }] }))).toBe("design_system_invalid");
    expect(code(json({ name: "x", assets: ["_k/logo.svg"] }))).toBe("design_system_invalid");
    expect(code(json({ name: "x", typography: { families: { sans: { stack: "A", files: ["a.css"] } } } }))).toBe("design_system_invalid");
    expect(code(json({ name: "x", contrast: [["a", "b"]] }))).toBe("design_system_bad_ref");
    expect(code(json({ name: "x", guide: "guide.md" }), () => false)).toBe("design_system_file_missing");
  });

  test("contrast: WCAG ratios and levels, translucent text laid over its ground", () => {
    expect(contrast("#000", "#fff")).toBe(21);
    expect(contrast("#777777", "#ffffff")).toBe(4.48);
    expect(level(4.48)).toBe("AA18");
    expect(level(4.5)).toBe("AA");
    expect(level(7.1)).toBe("AAA");
    expect(level(2)).toBe("fail");
    expect(contrast("rgb(0 0 0 / 0.5)", "#ffffff")).toBe(contrast("rgb(127.5 127.5 127.5)", "#ffffff"));
    expect(parseColor("hsl(0, 100%, 50%)")).toMatchObject({ r: 255, g: 0, b: 0 });
    expect(contrast("oklch(60% 0.1 200)", "#fff")).toBeNull();
    expect(inferPairs([{ name: "text-muted" }, { name: "surface" }, { name: "on-danger" }, { name: "danger" }, { name: "accent" }] as never)).toEqual([
      { text: "text-muted", bg: "surface" },
      { text: "on-danger", bg: "danger" },
    ]);
  });

  test("the example: every role pair the book checks holds AA in both modes", async () => {
    const files = await example();
    const text = new TextDecoder().decode(files.find((f) => f.path === "design-system.json")!.bytes);
    const s = parseSystem(text, (p) => files.some((f) => f.path === p));
    expect(s.components.length).toBeGreaterThanOrEqual(5);
    expect(allTokens(s).length).toBeGreaterThan(50);
    const color = new Map(allTokens(s).filter((t) => t.group === "color").map((t) => [t.name, t]));
    for (const p of s.pairs) {
      const tx = color.get(p.text)!;
      const bg = color.get(p.bg)!;
      expect(contrast(tx.value, bg.value)!).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tx.dark ?? tx.value, bg.dark ?? bg.value)!).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("derived files", () => {
  const sys = parseSystem(json({
    name: "Mini */ x",
    colors: { roles: { background: { value: "#fff", dark: "#000" }, text: "#111" } },
    typography: { families: { sans: { stack: "\"Brand Sans\", sans-serif", files: [{ src: "fonts/brand.woff2", weight: "100 900" }] } }, styles: { body: { size: 16, tracking: 0.01 } } },
    shadows: { sm: { value: "0 1px 2px rgb(0 0 0 / .1)", dark: "0 1px 2px #000" } },
  }), all);

  test("tokens.css: light on :root, dark twice (media unless light, and data-theme dark), font faces under _k/font", () => {
    const css = tokensCss(sys);
    expect(css.startsWith("/* Mini  x: design tokens")).toBe(true);
    expect(css).toContain('@font-face { font-family: "Brand Sans"; src: url("font/fonts/brand.woff2"); font-weight: 100 900;');
    expect(css).toContain("  --color-background: #fff;");
    expect(css).toContain("  --text-body: 400 16px/1.4 var(--font-sans);");
    expect(css).toContain("  --text-body-tracking: 0.01em;");
    expect(css).toContain('@media (prefers-color-scheme: dark) {\n  :root:not([data-theme="light"]) {\n    --color-background: #000;\n    --shadow-sm: 0 1px 2px #000;');
    expect(css).toContain(':root[data-theme="dark"] {\n  color-scheme: dark;\n  --color-background: #000;');
    expect(css).not.toContain("--color-text: #111;\n}");
  });

  test("tokens.json: flat, resolved, with the property", () => {
    const j = tokensJson(sys);
    expect(j.tokens["color.background"]).toEqual({ value: "#fff", dark: "#000", var: "--color-background" });
    expect(j.tokens["font.sans"]!.var).toBe("--font-sans");
  });

  test("a component's preview gets a base, tokens.css, the mode and the system's ground, inside its head", () => {
    const html = componentHtml('<!doctype html><html><head><title>B</title></head><body><button class="b">Go</button></body></html>', sys, "components/button.html", "/p/mini/", "dark");
    const head = html.slice(html.indexOf("<head>"), html.indexOf("<title>"));
    expect(head).toContain('<base href="/p/mini/components/">');
    expect(head).toContain('document.documentElement.setAttribute("data-theme","dark")');
    expect(head).toContain('<link rel="stylesheet" href="/p/mini/_k/tokens.css">');
    expect(head).toContain("background:var(--color-background)");
    expect(head).toContain("font: var(--text-body)");
    // A fragment without head or html still gets them first.
    expect(componentHtml("<button>Go</button>", sys, "b.html", "/", null).startsWith('<base href="/">')).toBe(true);
  });
});

describe("publishing and serving", () => {
  test("the example publishes as a design system; the pages port shows the book, the derived files and each preview", async () => {
    const { store } = setup();
    const site = await store.publish({ name: "tidewell", uploads: await example() });
    expect(site.kind).toBe("design-system");
    const h = siteHandler(store, { domain: "" });
    const root = await h(new Request("http://x/p/tidewell/"));
    expect(root.status).toBe(200);
    const html = await root.text();
    expect(html).toContain("<title>Tidewell</title>");
    expect(html).not.toContain("overlay");
    const css = await h(new Request("http://x/p/tidewell/_k/tokens.css"));
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(await css.text()).toContain("--color-accent: #14655D;");
    const tj = (await (await h(new Request("http://x/p/tidewell/_k/tokens.json"))).json()) as { tokens: Record<string, { value: string }> };
    expect(tj.tokens["color.background"]!.value).toBe("#FAF8F4");
    const font = await h(new Request("http://x/p/tidewell/_k/font/fonts/geist.woff2"));
    expect(font.status).toBe(200);
    expect(font.headers.get("content-type")).toBe("font/woff2");
    expect(font.headers.get("access-control-allow-origin")).toBe("*");
    // Only the system's font files are served there.
    expect((await h(new Request("http://x/p/tidewell/_k/font/guide.md"))).status).toBe(404);
    const comp = await (await h(new Request("http://x/p/tidewell/_k/component/button?theme=dark"))).text();
    expect(comp).toContain('<base href="/p/tidewell/components/">');
    expect(comp).toContain('href="/p/tidewell/_k/tokens.css"');
    expect(comp).not.toContain("overlay.js");
    expect((await h(new Request("http://x/p/tidewell/_k/component/nope"))).status).toBe(404);
    // The files stay reachable at their own paths.
    expect(await (await h(new Request("http://x/p/tidewell/components/button.html"))).text()).toContain("New note");
  });

  test("the app's preview: the book sandboxed, component previews with the overlay and preview-rooted links", async () => {
    const { store } = setup();
    await store.publish({ name: "tidewell", uploads: await example() });
    const admin = previewHandler(store);
    const pre = await admin(new Request("http://x/pages/preview/tidewell@1/"));
    expect(pre.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    const comp = await (await admin(new Request("http://x/pages/preview/tidewell@1/_k/component/note-card?theme=light"))).text();
    expect(comp).toContain("/pages/overlay.js");
    expect(comp).toContain('<base href="/pages/preview/tidewell@1/components/">');
    expect(comp).toContain('href="/pages/preview/tidewell@1/_k/tokens.css"');
  });

  test("a version that changes only the guide or a component's notes shows the new text", async () => {
    const { store } = setup();
    const files = await example();
    const data = async () => {
      const { files: f } = store.files("tidewell")!;
      return (await designSystem.viewData!({ store, files: f, readFile: async (p) => (f[p] ? store.objects.get(f[p].sha) : null) })) as SystemView;
    };
    await store.publish({ name: "tidewell", uploads: files });
    const before = await data();
    const noted = before.components.find((c) => c.notes)!;
    const edited = files.map((f) => (f.path === before.guide ? { ...f, bytes: enc("# New guide") } : f.path === noted.notes ? { ...f, bytes: enc("New note text") } : f));
    await store.publish({ name: "tidewell", uploads: edited });
    const after = await data();
    expect(after.guideText).toBe("# New guide");
    expect(after.notes[noted.id]).toBe("New note text");
    expect(await data()).toBe(after);
  });

  test("a broken design-system.json is refused at publish with its code", async () => {
    const { store } = setup();
    await expect(store.publish({ name: "bad", uploads: [{ path: "design-system.json", bytes: enc(json({ name: "B", components: [{ id: "a", file: "a.html" }] })) }] }))
      .rejects.toMatchObject({ code: "design_system_file_missing" });
  });
});

describe("comments", () => {
  test("a token comment tells the agent its path, value and where it is written; a component comment its id and file", () => {
    const sys = parseSystem(json({ name: "M", colors: { roles: { accent: { value: "#0F766E", dark: "#2DD4BF" } } } }), all);
    const t = sys.roles[0]!;
    const [item, whole, el] = cleanChips([
      { kind: "item", path: "/", selector: "", key: t.path, label: "Colour · accent", detail: describeToken(t), data: { group: "color", value: t.value, dark: t.dark }, x: 0.5, y: 0.5 },
      { kind: "part", path: "/components/button.html", selector: "", part: "button", partTitle: "Button" },
      { kind: "element", path: "/components/button.html", selector: "button.primary", tag: "button", text: "New note", part: "button", partTitle: "Button", box: { x: 1, y: 2, w: 3, h: 4 } },
    ]);
    const d = describeChips([item!, whole!, el!], designSystem.partNoun);
    expect(d).toContain("Colour · accent (key `color.accent`)");
    expect(d).toContain("light #0F766E, dark #2DD4BF");
    expect(d).toContain("at colors.roles.accent");
    expect(d).toContain('The whole component "Button" (id `button`, file components/button.html)');
    expect(d).toContain('on the component "Button" (id `button`, file components/button.html)');
    const m = editorMessage({ name: "tidewell", version: 2, url: "u", kind: designSystem }, "warmer", [item!], { workDir: "/w", publish: "space pages publish", first: true });
    expect(m).toContain("This page is a design system");
    expect(m).toContain("design-system.json, the component preview files");
  });
});

test("markdown: the usual blocks, and nothing that runs", () => {
  const html = markdown("## Voice\n\nShort **plain** words, `code` and [a link](https://x.y).\n\n- one\n- two\n\n1. first\n\n<script>alert(1)</script> [bad](javascript:alert(1))");
  expect(html).toContain("<h3>Voice</h3>");
  expect(html).toContain("<strong>plain</strong>");
  expect(html).toContain("<code>code</code>");
  expect(html).toContain('<a href="https://x.y" target="_blank" rel="noopener">a link</a>');
  expect(html).toContain("<ul><li>one</li><li>two</li></ul>");
  expect(html).toContain("<ol><li>first</li></ol>");
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("javascript:");
});

test("the skill section's example is a valid design-system.json", async () => {
  const md = await Bun.file(new URL("../../../../../skills/publish-page/kinds/design-system.md", import.meta.url)).text();
  expect(md.split("\n").slice(2, 4).map((l) => l.split(":")[0])).toEqual(["Use when", "Words"]);
  const block = /```json\n([\s\S]*?)```/.exec(md)![1]!;
  const s = parseSystem(block, all);
  expect(s.name).toBe("Tidewell");
  expect(s.pairs.length).toBeGreaterThan(3);
});
