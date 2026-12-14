import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { previewHandler, PREVIEW_CSP } from "../../api.ts";
import { cleanChips } from "../../chat.ts";
import type { PageError } from "../../errors.ts";
import { describeChips, editorMessage } from "../../prompt.ts";
import { siteHandler } from "../../sites.ts";
import { enc, memoryStore as setup } from "../../testing.ts";
import { chipOf } from "../../../../web/pages/kinds/docs/anchors.ts";
import { joinPath, parseDoc, slugify } from "./format.ts";
import { docs } from "./index.ts";
import { renderMarkdown, safeUrl } from "./markdown.ts";

const EXAMPLE = new URL("../../../../../skills/publish-page/examples/docs/", import.meta.url);

async function exampleFiles(): Promise<{ path: string; bytes: Uint8Array }[]> {
  const root = Bun.fileURLToPath(EXAMPLE);
  const out: { path: string; bytes: Uint8Array }[] = [];
  for (const name of await readdir(root, { recursive: true })) {
    const full = join(root, name);
    const f = Bun.file(full);
    if ((await f.exists()) && !(await import("node:fs")).statSync(full).isDirectory()) out.push({ path: relative(root, full).split(sep).join("/"), bytes: new Uint8Array(await f.arrayBuffer()) });
  }
  return out;
}

describe("doc.json", () => {
  const sizes = (...files: string[]) => (p: string): number | undefined => (files.includes(p) ? 10 : undefined);
  const code = (o: unknown, size = sizes("a.md", "b.md")) => {
    try {
      parseDoc(typeof o === "string" ? o : JSON.stringify(o), size);
      return "ok";
    } catch (e) {
      return (e as PageError).code;
    }
  };

  test("defaults: a tab's title is its id and its file <id>.md", () => {
    const d = parseDoc(JSON.stringify({ title: " Plan ", author: "Team", tabs: [{ id: "a" }, { id: "b", title: "Bee", file: "./b.md" }] }), sizes("a.md", "b.md"));
    expect(d).toEqual({ title: "Plan", author: "Team", tabs: [{ id: "a", title: "a", file: "a.md" }, { id: "b", title: "Bee", file: "b.md" }] });
  });

  test("every mistake has its code", () => {
    expect(code("{nope")).toBe("docs_invalid");
    expect(code({ tabs: [{ id: "a" }] })).toBe("docs_invalid");
    expect(code({ title: "T", tabs: [] })).toBe("docs_invalid");
    expect(code({ title: "T", tabs: [{ id: "a b" }] })).toBe("docs_invalid");
    expect(code({ title: "T", tabs: [{ id: "a", file: "a.html" }] })).toBe("docs_invalid");
    expect(code({ title: "T", tabs: [{ id: "a", file: "../a.md" }] })).toBe("docs_invalid");
    expect(code({ title: "T", tabs: [{ id: "a" }, { id: "a", file: "b.md" }] })).toBe("docs_duplicate_tab");
    expect(code({ title: "T", tabs: [{ id: "c" }] })).toBe("docs_file_missing");
    expect(code({ title: "T", tabs: [{ id: "a" }] }, () => 2_000_000)).toBe("docs_too_large");
    expect(code({ title: "T", tabs: [{ id: "a" }] })).toBe("ok");
  });

  test("paths and slugs", () => {
    expect(joinPath("tabs", "../images/a.png")).toBe("images/a.png");
    expect(joinPath("", "../a.png")).toBeNull();
    expect(slugify("Data model")).toBe("data-model");
    expect(slugify("数据模型（v2）")).toBe("数据模型v2");
    expect(slugify("!!!")).toBe("section");
  });
});

describe("markdown", () => {
  test("GitHub-flavoured blocks", () => {
    const md = [
      "# Title", "", "Intro with **bold**, *em*, ~~old~~, `code` and a [link](https://example.com).", "",
      "- one", "- [x] done", "  - nested", "", "3. three", "4. four", "",
      "| Name | Score |", "|:--|--:|", "| Ana | 9 |", "",
      "```ts", "const a = 1;", "```", "", "> quoted", "", "> [!TIP]", "> A tip.", "", "---", "", "Setext", "======",
    ].join("\n");
    const { html, headings } = renderMarkdown(md, { tab: "t" });
    expect(html).toContain('<h1 data-slug="title" data-b="title">Title');
    expect(html).toContain("<strong>bold</strong>, <em>em</em>, <del>old</del>, <code>code</code>");
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">link</a>');
    expect(html).toContain('<li class="dc-task done"><input type="checkbox" disabled checked');
    expect(html).toContain('<ol start="3">');
    expect(html).toContain('<th class="al-l" data-b="title/t1.r0c1">Name</th>');
    expect(html).toContain('<td class="al-r" data-b="title/t1.r1c2">9</td>');
    expect(html).toContain('<pre data-b="title/code1"><code class="language-ts">const a = 1;</code></pre>');
    expect(html).toContain("<blockquote>");
    expect(html).toContain('class="dc-alert dc-alert-tip"');
    expect(html).toContain("<hr>");
    expect(headings.map((h) => [h.level, h.slug])).toEqual([[1, "title"], [1, "setext"]]);
  });

  test("Chinese emphasis next to punctuation, and autolinks stop at Chinese", () => {
    const { html } = renderMarkdown("**“引用”**后面，见 https://example.com/a?b=1。snake_case_name");
    expect(html).toContain("<strong>“引用”</strong>后面");
    expect(html).toContain('<a href="https://example.com/a?b=1" target="_blank" rel="noopener noreferrer">https://example.com/a?b=1</a>。');
    expect(html).toContain("snake_case_name");
    expect(renderMarkdown("第一行\n第二行 and\nmore").html).toContain("第一行第二行 and\nmore");
  });

  test("no HTML gets through: raw tags, attributes, scripts in links and images", () => {
    const md = [
      "<script>alert(1)</script>", "", "<img src=x onerror=alert(1)>", "",
      "[a](javascript:alert(1)) [b](JaVaScRiPt:alert(1)) [c]( java\tscript:alert(1)) [d](data:text/html,x)",
      "", '![x](a.png" onerror="alert(1))', "", '[t](https://a.com "x\\" onmouseover=\\"alert(1)")', "", "<b onclick=alert(1)>bold</b>",
      "", "```html", "<script>alert(1)</script>", "```",
    ].join("\n");
    const { html } = renderMarkdown(md);
    expect(html).not.toMatch(/<script|<img src=x|<b |javascript:|data:text/i);
    expect(html).not.toMatch(/ on\w+="/i);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    for (const u of ["javascript:x", " JAVASCRIPT:x", "java\nscript:x", "vbscript:x", "data:x"]) expect(safeUrl(u)).toBe(false);
    for (const u of ["https://a", "mailto:a@b", "a.png", "../b.md#x", "#top"]) expect(safeUrl(u)).toBe(true);
  });

  test("links: in-tab anchors, other tabs and files through the caller, reference links", () => {
    const { html } = renderMarkdown("[a](#Data-Model) [b](other.md#x) [c][r] [d]\n\n[r]: https://r.example \"R\"\n[d]: ./d.pdf", {
      tab: "t",
      link: (href) => (href.startsWith("other.md") ? { href: "#o/x" } : { href: `/files/${href}`, external: true }),
    });
    expect(html).toContain('<a href="#t/data-model">a</a>');
    expect(html).toContain('<a href="#o/x">b</a>');
    expect(html).toContain('<a href="https://r.example" title="R" target="_blank" rel="noopener noreferrer">c</a>');
    expect(html).toContain('<a href="/files/./d.pdf" target="_blank" rel="noopener noreferrer">d</a>');
  });

  test("blocks: addresses by section, text, heading paths, cells, footnotes", () => {
    const md = ["Lead.", "", "## Plan", "", "First.[^n]", "", "Second.", "", "- item", "  - sub", "", "### Budget", "", "| Item | Owner |", "|---|---|", "| Rent | Ana |", "", "[^n]: A note."].join("\n");
    const { blocks } = renderMarkdown(md);
    const at = (addr: string) => blocks.find((b) => b.addr === addr);
    expect(blocks.map((b) => b.addr)).toEqual(["top/p1", "plan", "plan/p1", "plan/p2", "plan/li1", "plan/li2", "budget", "budget/t1.r0c1", "budget/t1.r0c2", "budget/t1.r1c1", "budget/t1.r1c2", "fn/n"]);
    expect(at("plan/p1")).toMatchObject({ type: "paragraph", text: "First.1", path: ["Plan"] });
    expect(at("budget/t1.r1c2")).toMatchObject({ type: "cell", text: "Ana", path: ["Plan", "Budget"], cell: { row: 1, col: 2, header: "Owner", rowLabel: "Rent" } });
    expect(at("fn/n")).toMatchObject({ type: "footnote", text: "A note." });
    // Repeated headings get distinct slugs.
    expect(renderMarkdown("## A\n\n## A").headings.map((h) => h.slug)).toEqual(["a", "a-1"]);
  });

  test("the example renders every tab, with blocks to comment on", async () => {
    const files = await exampleFiles();
    const text = (p: string) => new TextDecoder().decode(files.find((f) => f.path === p)!.bytes);
    const doc = parseDoc(text("doc.json"), (p) => files.find((f) => f.path === p)?.bytes.byteLength);
    expect(doc.tabs.length).toBe(3);
    for (const t of doc.tabs) {
      const r = renderMarkdown(text(t.file), { tab: t.id });
      expect(r.blocks.length).toBeGreaterThan(8);
      expect(r.headings.length).toBeGreaterThan(2);
    }
  });
});

describe("publishing and serving", () => {
  const doc = (o: Record<string, unknown> = {}) => enc(JSON.stringify({ title: "Plan <b>", tabs: [{ id: "a", title: "A" }, { id: "b", file: "tabs/b.md" }], ...o }));

  test("a document needs no index.html, and its doc.json is checked", async () => {
    const { store } = setup();
    const s = await store.publish({ name: "plan", uploads: [{ path: "doc.json", bytes: doc() }, { path: "a.md", bytes: enc("# A") }, { path: "tabs/b.md", bytes: enc("# B") }] });
    expect(s.kind).toBe("docs");
    expect(store.versions("plan")[0]!.kind).toBe("docs");
    await expect(store.publish({ name: "plan", uploads: [{ path: "doc.json", bytes: doc() }, { path: "a.md", bytes: enc("# A") }] })).rejects.toMatchObject({ code: "docs_file_missing" });
    // A doc.json beside an index.html makes a document (higher precedence).
    const both = await store.publish({ name: "both", uploads: [{ path: "index.html", bytes: enc("x") }, { path: "doc.json", bytes: enc(JSON.stringify({ title: "T", tabs: [{ id: "a" }] })) }, { path: "a.md", bytes: enc("x") }] });
    expect(both.kind).toBe("docs");
  });

  test("the example publishes as a document", async () => {
    const { store } = setup();
    const s = await store.publish({ name: "shifts", uploads: await exampleFiles() });
    expect(s.kind).toBe("docs");
  });

  test("the pages port shows the reader at the root and each tab's Markdown at _k/md/<tab>", async () => {
    const { store } = setup();
    await store.publish({ name: "plan", uploads: [{ path: "doc.json", bytes: doc() }, { path: "a.md", bytes: enc("# A </script><script>alert(1)</script>") }, { path: "tabs/b.md", bytes: enc("# B") }] });
    const h = siteHandler(store, { domain: "" });
    const root = await h(new Request("http://x/p/plan/"));
    expect(root.status).toBe(200);
    const html = await root.text();
    expect(html).toContain("<title>Plan &lt;b&gt;</title>");
    expect(html).toContain('"file":"tabs/b.md"');
    expect(html).not.toContain("</script><script>alert(1)");
    expect(html).not.toContain("overlay");
    const md = await h(new Request("http://x/p/plan/_k/md/b"));
    expect(md.status).toBe(200);
    expect(md.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(md.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''b.md");
    expect(await md.text()).toBe("# B");
    expect((await h(new Request("http://x/p/plan/_k/md/b.md"))).status).toBe(200);
    expect((await h(new Request("http://x/p/plan/_k/md/zzz"))).status).toBe(404);
    expect((await h(new Request("http://x/p/plan/_k/other"))).status).toBe(404);
    expect(await (await h(new Request("http://x/p/plan/a.md"))).text()).toContain("# A");
    // The app's preview: the same reader, sandboxed.
    const pre = await previewHandler(store)(new Request("http://x/pages/preview/plan@1/"));
    expect(pre.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
  });

  test("view data carries every tab's Markdown", async () => {
    const { store } = setup();
    await store.publish({ name: "plan", uploads: [{ path: "doc.json", bytes: doc({ subtitle: "S", date: "2026-11-25" }) }, { path: "a.md", bytes: enc("# A") }, { path: "tabs/b.md", bytes: enc("# B") }] });
    const found = store.files("plan")!;
    const v = (await docs.viewData!({ store, files: found.files, readFile: async (p) => (found.files[p] ? await store.objects.get(found.files[p]!.sha) : null) })) as { title: string; tabs: { id: string; md: string }[] };
    expect(v).toMatchObject({ title: "Plan <b>", subtitle: "S", date: "2026-11-25" });
    expect(v.tabs.map((t) => [t.id, t.md])).toEqual([["a", "# A"], ["b", "# B"]]);
  });

  test("a comment names the tab, its file, the headings and the words", () => {
    const { blocks } = renderMarkdown("## Plan\n\n### Budget\n\nRent is 120k per quarter.");
    const tab = { id: "plan", title: "Plan", file: "tabs/plan.md", blocks };
    const raw = chipOf(tab, blocks.find((b) => b.type === "paragraph")!, { quote: "120k", x: 1, y: 0 });
    const [c] = cleanChips([raw]);
    expect(c).toMatchObject({ kind: "item", part: "plan", key: "plan:budget/p1", quote: "120k" });
    const d = describeChips([c!], docs.partNoun);
    expect(d).toContain('on the tab "Plan" (id `plan`, file tabs/plan.md)');
    expect(d).toContain('under "Plan › Budget"');
    expect(d).toContain('The words "120k" in it. The paragraph: "Rent is 120k per quarter."');
    const m = editorMessage({ name: "p", version: 2, url: "u", kind: docs }, "make it 130k", [c!], { workDir: "/w", publish: "space pages publish", first: true });
    expect(m).toContain("doc.json and the tabs' Markdown files");
    expect(m).toContain("This page is a document");
  });
});
