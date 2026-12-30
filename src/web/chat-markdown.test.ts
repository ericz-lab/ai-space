import { expect, test } from "bun:test";
import { fileTarget, mdBlocks, mdHtml as directed, type MdOptions } from "./chat-markdown.ts";

/** The HTML without the direction each block and piece of code carries, which has a test of its own. */
const mdHtml = (source: string, opts?: MdOptions) => directed(source, opts).replace(/ dir="(?:auto|ltr)"/g, "");

test("Markdown preserves numbered and nested lists, headings and quotes", () => {
  const html = mdHtml("# Title\n\n3. First\n   - Nested\n4. Second\n\n> Quote\n\n---");
  expect(html).toContain('<h1>Title</h1>');
  expect(html).toContain('<ol start="3"><li>First<ul><li>Nested</li></ul></li><li>Second</li></ol>');
  expect(html).toContain('<blockquote>Quote</blockquote><hr>');
});
test("a reply's blocks are one element each, and as it is written only the last of them change", () => {
  const whole = "# Title\nOne **line**\n- a\n  - b\n- c\n1. d\n\n![p](https://x.test/p.png)\n\n> Quote\n\na | b\n--- | ---\n1 | 2\n\n---\n```\ncode\n```\nEnd";
  const blocks = mdBlocks(whole);
  expect(blocks.map((b) => /^<(\w+)/.exec(b)?.[1])).toEqual(["h1", "p", "ul", "ol", "p", "blockquote", "div", "hr", "pre", "p"]);
  expect(blocks.join("")).toBe(directed(whole));
  let was: string[] = [];
  for (let n = 1; n <= whole.length; n++) {
    const now = mdBlocks(whole.slice(0, n));
    // A table takes the place of its first line once the second says it is one.
    expect(now.slice(0, Math.max(0, was.length - 2))).toEqual(was.slice(0, -2));
    was = now;
  }
});
test("tables require separator rows, keep alignment and escaped pipes", () => {
  const html = mdHtml("Name | State\n:--- | ---:\nx\\|y | **ready**");
  expect(html).toContain('<td style="text-align:left">x|y</td>');
  expect(html).toContain('<td style="text-align:right"><strong>ready</strong></td>');
  expect(mdHtml("| just text | and pipes |")).not.toContain('<table>');
});
test("tables fit the reply and wrap their cells, scrolling only when the columns cannot fit", async () => {
  const css = await Bun.file(new URL("./styles.css", import.meta.url)).text();
  const rule = (selector: string) => css.split("\n").find((line) => line.startsWith(`${selector} {`)) ?? "";
  expect(mdHtml("a | b\n--- | ---\n1 | 2")).toStartWith('<div class="tblwrap"><table>');
  expect(rule(".md .tblwrap")).toContain("overflow-x: auto");
  expect(rule(".md table")).not.toContain("max-content");
  expect(rule(".md th, .md td")).toContain("overflow-wrap: break-word");
  expect(rule(".md th, .md td")).toContain("min-width:");
  expect(rule(".md :is(th, td) :is(code, a)")).toContain("overflow-wrap: anywhere");
});
test("code remains literal, incomplete fences remain visible and HTML is inert", () => {
  expect(mdHtml('`**literal** https://example.com`')).toBe('<p><code>**literal** https://example.com</code></p>');
  expect(mdHtml('```sh\n\n<script>\n**literal**')).toBe('<pre>\n&lt;script&gt;\n**literal**</pre>');
  expect(mdHtml('[bad](javascript:alert(1)) <img src=x onerror=alert(1)>')).not.toContain('<a');
  expect(mdHtml('<img src=x onerror=alert(1)>')).not.toContain('<img');
  expect(mdHtml('[link](https://example.com/?q="x")')).toContain('q=&quot;x&quot;');
  expect(mdHtml('**bold** *italic*')).toContain('<strong>bold</strong> <em>italic</em>');
});
test("a picture the reply names by its path on the agent's machine is shown through the conversation", () => {
  const localImage = (path: string) => `/api/agents/space/assistant/sessions/s1/image?path=${encodeURIComponent(path)}`;
  const reply = "Done.\n\n![Terrain & map](/home/eric/work/map_v2.png)\n\n[Open it (1600 × 1200)](/home/eric/work/map_v2.png)";
  const html = mdHtml(reply, { localImage });
  const src = "/api/agents/space/assistant/sessions/s1/image?path=%2Fhome%2Feric%2Fwork%2Fmap_v2.png";
  expect(html).toContain(`<a class="md-img" href="${src}" target="_blank" rel="noopener noreferrer"><img src="${src}" alt="Terrain &amp; map" loading="lazy"></a>`);
  expect(html).toContain(`<a href="${src}" target="_blank" rel="noopener noreferrer">Open it (1600 × 1200)</a>`);
  // Without a conversation to fetch through, or for a path that is no picture, the text stays as written.
  expect(mdHtml(reply)).toContain("![Terrain &amp; map](/home/eric/work/map_v2.png)");
  expect(mdHtml("![x](work/map.png)")).toBe("<p>![x](work/map.png)</p>");
});
test("a picture on the agent's machine that the reply only links is shown below its name, once", () => {
  const localImage = (path: string) => `/image?path=${encodeURIComponent(path)}`;
  const shown = (src: string) => `<a class="md-img" href="${src}" target="_blank" rel="noopener noreferrer"><img src="${src}" alt="" loading="lazy"></a>`;
  const src = "/image?path=%2FUsers%2Feric%2F.gemini%2Fbrain%2Fpelican_1.jpg";
  const named = `<a href="${src}" target="_blank" rel="noopener noreferrer">pelican_1.jpg</a>`;
  // As Antigravity writes it.
  expect(mdHtml("- 图片文件：[pelican_1.jpg](file:///Users/eric/.gemini/brain/pelican_1.jpg)", { localImage })).toBe(`<ul><li>图片文件：${named}${shown(src)}</li></ul>`);
  expect(mdHtml("![p](file://localhost/w/a%20b.png)", { localImage })).toContain('<img src="/image?path=%2Fw%2Fa%20b.png" alt="p"');
  // Named again, or drawn already: a link.
  expect(mdHtml("[a](/w/a.png)\n\n[again](file:///w/a.png)", { localImage }).match(/<img/g)).toHaveLength(1);
  expect(mdHtml("[a](/w/a.png)\n\n![a](/w/a.png)", { localImage }).match(/<img/g)).toHaveLength(1);
  expect(mdHtml("| a |\n| --- |\n| [a](/w/a.png) |", { localImage })).not.toContain("<img");
  // Any other file by its name, another host's not at all.
  expect(mdHtml("[notes](file:///w/notes.md)", { localImage })).toBe('<p><span class="md-file" title="/w/notes.md">notes</span></p>');
  expect(mdHtml("[a](file://host/w/a.png)", { localImage })).toBe("<p>[a](file://host/w/a.png)</p>");
});
test("a file the reply links to is shown by its name, and is a button where it can be opened", () => {
  expect(mdHtml("[中文 README](/Users/eric/ai-space/README.zh-CN.md)")).toBe('<p><span class="md-file" title="/Users/eric/ai-space/README.zh-CN.md">中文 README</span></p>');
  expect(mdHtml("[a](</Users/eric/My Files/a.md>)")).toBe('<p><span class="md-file" title="/Users/eric/My Files/a.md">a</span></p>');
  const opensFile = (path: string) => path.startsWith("src/");
  expect(mdHtml("See [the map](src/map.ts:12), [notes](notes.md)", { opensFile })).toBe('<p>See <button type="button" class="md-file" title="src/map.ts" data-file="src/map.ts" data-line="12">the map</button>, <span class="md-file" title="notes.md">notes</span></p>');
  expect(mdHtml('[x](src/"onclick="a.ts)', { opensFile })).toContain('data-file="src/&quot;onclick=&quot;a.ts"');
  expect(fileTarget("/w/a.ts#L3-L9")).toEqual({ path: "/w/a.ts", line: 3 });
  expect(mdHtml("[`src/index.ts`](/w/src/index.ts)")).toBe('<p><span class="md-file" title="/w/src/index.ts"><code>src/index.ts</code></span></p>');
  // An address, an anchor or a bare word is no file.
  for (const raw of ["javascript:alert.x", "mailto:a@b.c", "//evil.example/a", "#part", "word"]) expect(fileTarget(raw)).toBeNull();
  expect(mdHtml("[bad](javascript:alert.x)")).toBe("<p>[bad](javascript:alert.x)</p>");
});
test("a picture on the web is shown as written; other schemes stay text", () => {
  expect(mdHtml("![chart](https://example.com/a.png?x=1&y=2)")).toContain('<img src="https://example.com/a.png?x=1&amp;y=2" alt="chart" loading="lazy">');
  expect(mdHtml("![x](javascript:alert(1))")).not.toContain("<img");
  expect(mdHtml('![a" onerror="x](https://e.com/a.png)')).toContain('alt="a&quot; onerror=&quot;x"');
});

test("a bare URL in angle brackets or quotes links without the escaped closer", () => {
  expect(mdHtml("<https://x.com/a>")).toBe('<p>&lt;<a href="https://x.com/a" target="_blank" rel="noopener noreferrer">https://x.com/a</a>&gt;</p>');
  expect(mdHtml('"https://x.com/a"')).toBe('<p>&quot;<a href="https://x.com/a" target="_blank" rel="noopener noreferrer">https://x.com/a</a>&quot;</p>');
});

const a = (url: string, label = url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
test("parentheses inside a link's target or a bare address belong to it", () => {
  expect(mdHtml("See [the page](app/(auth)/page.tsx:12) now")).toBe('<p>See <span class="md-file" title="app/(auth)/page.tsx">the page</span> now</p>');
  expect(mdHtml("[x](</w/a (1)/b c.ts>)")).toBe('<p><span class="md-file" title="/w/a (1)/b c.ts">x</span></p>');
  expect(mdHtml("[wiki](https://en.wikipedia.org/wiki/A_(b))")).toBe(`<p>${a("https://en.wikipedia.org/wiki/A_(b)", "wiki")}</p>`);
  expect(mdHtml("[wiki](<https://e.com/A_(b>)")).toBe(`<p>${a("https://e.com/A_(b", "wiki")}</p>`);
  expect(mdHtml("https://en.wikipedia.org/wiki/A_(b)")).toBe(`<p>${a("https://en.wikipedia.org/wiki/A_(b)")}</p>`);
  expect(mdHtml("(see https://e.com/A_(b)).")).toBe(`<p>(see ${a("https://e.com/A_(b)")}).</p>`);
  expect(mdHtml("(https://e.com/a)")).toBe(`<p>(${a("https://e.com/a")})</p>`);
  expect(mdHtml("([one](https://e.com/a)) ([two](a/b.ts))")).toBe(`<p>(${a("https://e.com/a", "one")}) (<span class="md-file" title="a/b.ts">two</span>)</p>`);
  const localImage = (path: string) => `/image?path=${encodeURIComponent(path)}`;
  expect(mdHtml("![p](/w/a(1).png)", { localImage })).toContain('<img src="/image?path=%2Fw%2Fa(1).png" alt="p"');
  expect(mdHtml("[p](/w/a(1).png)\n\n![p](/w/a(1).png)", { localImage }).match(/<img/g)).toHaveLength(1);
});
test("bold goes on over a line break, and ends an address it holds", () => {
  expect(mdHtml("**第一行\n第二行**后面")).toBe("<p><strong>第一行</strong></p><p><strong>第二行</strong>后面</p>");
  expect(mdHtml("a **b\nc\nd** e **f**")).toBe("<p>a <strong>b</strong></p><p><strong>c</strong></p><p><strong>d</strong> e <strong>f</strong></p>");
  expect(mdHtml("- **b\nc**")).toBe("<ul><li><strong>b</strong></li></ul><p><strong>c</strong></p>");
  // A paragraph ends it, and so does anything that is no paragraph; code is no mark.
  for (const s of ["**a\n\nb**", "**a\n- b**", "**a\n# b**", "**a\n```\nb**"]) expect(mdHtml(s)).not.toContain("<strong>");
  expect(mdHtml("`**`a\nb**")).toBe("<p><code>**</code>a</p><p>b**</p>");
  expect(mdHtml("**https://example.com/a**,next")).toBe(`<p><strong>${a("https://example.com/a")}</strong>,next</p>`);
  expect(mdHtml("**“中文”**后面")).toBe("<p><strong>“中文”</strong>后面</p>");
});
test("marks with spaces inside are no emphasis; struck text is struck", () => {
  for (const s of ["2 ** 3 ** 4", "2 * 3 * 4", "a ~~ b ~~ c", "~~open", "_中文_后面"]) expect(mdHtml(s)).toBe(`<p>${s}</p>`);
  expect(mdHtml("2 ** 3 and **bold**")).toBe("<p>2 ** 3 and <strong>bold</strong></p>");
  expect(mdHtml("~~删除~~ and ~~**both**~~ \\~~kept~~ `~~code~~`")).toBe("<p><del>删除</del> and <del><strong>both</strong></del> ~~kept~~ <code>~~code~~</code></p>");
  expect(mdHtml("~~https://e.com/a~~ gone")).toBe(`<p><del>${a("https://e.com/a")}</del> gone</p>`);
});
test("the wider targets and marks stay inert and quick", () => {
  for (const s of ["[x](javascript:alert(1))", "[x](<javascript:alert(1)>)", "[x](java(script:alert)(1))", "[x](data:text/html,(a))"]) expect(mdHtml(s)).not.toMatch(/<a|<button/);
  expect(mdHtml('[x](https://e.com/("onmouseover="alert(1)))')).toContain('href="https://e.com/(&quot;onmouseover=&quot;alert(1))"');
  expect(mdHtml('[x](<https://e.com/" onmouseover="alert(1)>)')).toContain('href="https://e.com/&quot; onmouseover=&quot;alert(1)"');
  expect(mdHtml("~~<img src=x onerror=alert(1)>~~")).toBe("<p><del>&lt;img src=x onerror=alert(1)&gt;</del></p>");
  // Markup made earlier never lands in an attribute; an escaped character is itself there.
  expect(mdHtml("[x](<https://e.com/ ![onclick=alert(1) y](https://q.test/a.png)>)")).not.toContain('href="https://e.com/ <');
  expect(mdHtml("[x](https://e.com/`a`)")).not.toContain('href="https://e.com/<');
  expect(mdHtml("[x](src/a\\_b.ts)")).toBe('<p><span class="md-file" title="src/a_b.ts">x</span></p>');
  const began = performance.now();
  for (const s of ["[x](", "[x](a(", "(((", "C:\\a b c d ", " \\\\a\\b c", "/**", "__a", "*a/", "**a ", "~~a ", "**a\n", "*a ", "https://e.com/)", "[x](<a ", "![x]((", "[x](a \"", "[x](a '", "[x](a \"b\" "]) mdHtml(s.repeat(3000));
  mdHtml(`https://e.com/${")".repeat(20_000)}`);
  mdHtml(`[x](${"(a)".repeat(10_000)}`);
  expect(performance.now() - began).toBeLessThan(3000);
});

test("each block takes its direction from its words; code reads from the left and decides nothing", () => {
  expect(directed("# عنوان\n\n`code` سلام\n\n> نقل")).toBe('<h1 dir="auto">عنوان</h1><p dir="auto"><code dir="ltr">code</code> سلام</p><blockquote dir="auto">نقل</blockquote>');
  // A `dir` on an item or a cell would take its words from what the browser reads for the whole.
  expect(directed("- یک\n  - دو\n\n1. سه")).toBe('<ul dir="auto"><li>یک<ul dir="auto"><li>دو</li></ul></li></ul><ol dir="auto" start="1"><li>سه</li></ol>');
  expect(directed("| ستون | b | c |\n| --- | :--- | ---: |\n| x | y | z |")).toBe('<div class="tblwrap" dir="auto"><table><thead><tr><th>ستون</th><th style="text-align:left">b</th><th style="text-align:right">c</th></tr></thead><tbody><tr><td>x</td><td style="text-align:left">y</td><td style="text-align:right">z</td></tr></tbody></table></div>');
  expect(directed("```\nسلام\n```")).toBe("<pre>سلام</pre>");
});

test("a command between three backticks on one line is code, and what follows it is not", () => {
  expect(mdHtml("Run:\n```npm install```\nThen open **the page**.")).toBe("<p>Run:</p><p><code>npm install</code></p><p>Then open <strong>the page</strong>.</p>");
  expect(mdHtml("```sh\nls\n```\nafter")).toBe("<pre>ls</pre><p>after</p>");
});

test("a code block in a list loses the list's indent, also one that opens on the item's line", () => {
  expect(mdHtml("1. a\n   ```sh\n   if x\n     y\n   ```\n2. b")).toBe('<ol start="1"><li>a</li></ol><pre>if x\n  y</pre><ol start="2"><li>b</li></ol>');
  expect(mdHtml("- a\n\t```\n\tx\n y\n\t```")).toBe("<ul><li>a</li></ul><pre>x\ny</pre>");
  expect(mdHtml("1. ```sh\n   ls\n   ```\n2. b")).toBe('<ol start="1"><li></li></ol><pre>ls</pre><ol start="2"><li>b</li></ol>');
  // A block within the code, further in, does not end it.
  expect(mdHtml("```md\n1. a\n    ```\n    x\n    ```\n```\nb")).toBe("<pre>1. a\n    ```\n    x\n    ```</pre><p>b</p>");
});

test("one dash under each column makes a table; a list's lone dash does not", () => {
  expect(mdHtml("| a | b |\n|--|:-:|\n| 1 | 2 |")).toBe('<div class="tblwrap"><table><thead><tr><th>a</th><th style="text-align:center">b</th></tr></thead><tbody><tr><td>1</td><td style="text-align:center">2</td></tr></tbody></table></div>');
  expect(mdHtml("a|b\n-|-:\n1|2")).toContain('<td style="text-align:right">2</td>');
  expect(mdHtml("| a |\n- ")).toBe("<p>| a |</p><ul><li></li></ul>");
  expect(mdHtml("- a | b\n- | -")).toBe("<ul><li>a | b</li><li>| -</li></ul>");
  // Another number of columns is no table, and does not cut the list it stands in.
  expect(mdHtml("- a | b\n---\n")).toBe("<ul><li>a | b</li></ul><hr>");
});

test("the underscores and stars of names and paths stay", () => {
  for (const s of ["src/__tests__/x.ts and pkg/__init__.py", "__init__.py", "MY__VAR and OTHER__VAR", "mcp__github__create_issue", "src/**/*.ts and test/**/*.ts", "**/*.ts,**/*.js", "src/**, test/**", "src/**,test/**", "src/*.ts and test/*.ts", "*.ts,*.tsx", "a __ b __ c"]) expect(mdHtml(s)).toBe(`<p>${s}</p>`);
  // Marks beside words, punctuation and Chinese are marks still.
  expect(mdHtml("__a__, __b c__ 这是__重点__内容 (__d__)")).toBe("<p><strong>a</strong>, <strong>b c</strong> 这是<strong>重点</strong>内容 (<strong>d</strong>)</p>");
  expect(mdHtml("___x___ *a* *b* 中*文*字")).toBe("<p><em><strong>x</strong></em> <em>a</em> <em>b</em> 中<em>文</em>字</p>");
  expect(mdHtml("**src/** **/etc/hosts** **A**/**B** `a`**`b`**")).toBe("<p><strong>src/</strong> <strong>/etc/hosts</strong> <strong>A</strong>/<strong>B</strong> <code>a</code><strong><code>b</code></strong></p>");
  expect(mdHtml("**see src/**/*.ts\nnow**")).toBe("<p><strong>see src/**/*.ts</strong></p><p><strong>now</strong></p>");
});

test("a Windows path keeps its backslashes, written once or twice", () => {
  const kept = String.raw`C:\Users\dana\.codex\config.toml`;
  expect(mdHtml(kept)).toBe(`<p>${kept}</p>`);
  expect(mdHtml(kept.replaceAll("\\", "\\\\"))).toBe(`<p>${kept}</p>`);
  for (const s of [String.raw`\\server\share\_new\#a`, String.raw`见 D:\work\src\__tests__\total.test.ts。`, String.raw`(C:\Program Files (x86)\.bin\_x)`, String.raw`C:\Users\Dana Smith\.codex`, String.raw`C:\src\**\*.ts and D:\src\**\*.ts`, String.raw`C:\a\*.ts and C:\b\*.ts`]) expect(mdHtml(s)).toBe(`<p>${s}</p>`);
  expect(mdHtml(String.raw`\\\\server\\share\\_new`)).toBe(String.raw`<p>\\server\share\_new</p>`);
  expect(mdHtml(String.raw`**C:\a\.b** and \*literal\* \_x\_`)).toBe(String.raw`<p><strong>C:\a\.b</strong> and *literal* _x_</p>`);
  // The mark that stands for one is not a reply's to write.
  expect(mdHtml("a\x01b \x000\x00 `c`")).toBe("<p>ab 0 <code>c</code></p>");
});

test("a file that cannot be opened here is saved by its whole path; one that can is opened", () => {
  const localFile = (path: string) => `/s1/file?path=${encodeURIComponent(path)}`;
  expect(mdHtml("[Report & more](/w/a%20b.pdf)", { localFile })).toBe('<p><a class="md-file" href="/s1/file?path=%2Fw%2Fa%20b.pdf" title="/w/a b.pdf" download>Report &amp; more</a></p>');
  expect(mdHtml("[a](/w/a.pdf)", { localFile, opensFile: () => true })).toContain('data-file="/w/a.pdf"');
  for (const target of ["out/", "/w/folder/", "../.."]) expect(mdHtml(`[a](${target})`, { localFile })).toBe(`<p><span class="md-file" title="${target}">a</span></p>`);
});

test("a picture is shown, and a file saved, by a path with a space, from the conversation's directory or the home", () => {
  const opts: MdOptions = { localImage: (path) => `/image?path=${encodeURIComponent(path)}`, localFile: (path) => `/file?path=${encodeURIComponent(path)}` };
  const image = (path: string) => `<img src="/image?path=${encodeURIComponent(path)}"`;
  const file = (path: string, label: string) => `<a class="md-file" href="/file?path=${encodeURIComponent(path)}" title="${path}" download>${label}</a>`;
  for (const path of ["/w/my chart.png", "/w/Screen Shot (1) of it.png", "out/chart.png", "./chart.png", "../b/chart.png", "chart.png", "my chart.png", "~/Pictures/chart.png", String.raw`C:\Users\me\my chart.png`]) {
    expect([path, mdHtml(`![c](${path})`, opts)]).toEqual([path, expect.stringContaining(image(path))]);
  }
  expect(mdHtml('![c](/w/my chart.png "Q1")', opts)).toContain(image("/w/my chart.png"));
  expect(mdHtml("[c](/w/my chart.png)\n\n![c](/w/my chart.png)", opts).match(/<img/g)).toHaveLength(1);
  for (const path of ["report.pdf", "out/report.pdf", "~/report.pdf", "/w/my report.pdf", "my files/a report.pdf"]) expect(mdHtml(`[r](${path})`, opts)).toBe(`<p>${file(path, "r")}</p>`);
  // What the page does not draw is saved: an SVG may hold scripts.
  expect(mdHtml("![Flow](/w/flow.svg)", opts)).toBe(`<p>${file("/w/flow.svg", "Flow")}</p>`);
  expect(mdHtml("![](out/flow.svg)", opts)).toBe(`<p>${file("out/flow.svg", "flow.svg")}</p>`);
  expect(mdHtml("![Flow](/w/flow.svg)")).toBe("<p>![Flow](/w/flow.svg)</p>");
  // Words in parentheses are no path, an address with a space none either.
  for (const s of ["rows[i](a, b.count)", "[x](see the notes)", "![x](javascript:alert(1) a.png)", "![x](//evil.example/a b.png)", "![x](data:image/png a.png)"]) expect([s, mdHtml(s, opts)]).toEqual([s, `<p>${s}</p>`]);
  expect(mdHtml("![x](https://e.com/a b.png)", opts)).not.toContain("<img");
});

test("a file or a picture on a Windows machine opens like any other", () => {
  const button = (path: string, label: string, line = "") => `<button type="button" class="md-file" title="${path}" data-file="${path}"${line}>${label}</button>`;
  const opts: MdOptions = { opensFile: () => true, localImage: (path) => `/image?path=${encodeURIComponent(path)}` };
  expect(mdHtml("[app.ts](C:/Users/me/app.ts:12)", opts)).toBe(`<p>${button("C:/Users/me/app.ts", "app.ts", ' data-line="12"')}</p>`);
  expect(mdHtml(String.raw`[app.ts](C:\Users\me\.config\app.ts)`, opts)).toBe(`<p>${button(String.raw`C:\Users\me\.config\app.ts`, "app.ts")}</p>`);
  for (const s of ["file:///C:/Users/me/a%20b.ts", "file://C:/Users/me/a%20b.ts", "file://localhost/C:/Users/me/a%20b.ts"]) expect(mdHtml(`[x](${s})`, opts)).toBe(`<p>${button("C:/Users/me/a b.ts", "x")}</p>`);
  expect(mdHtml(String.raw`![shot](C:\Users\me\.x\a.png)`, opts)).toContain(`<img src="/image?path=${encodeURIComponent(String.raw`C:\Users\me\.x\a.png`)}" alt="shot"`);
  expect(mdHtml("[shot](C:/Users/me/a.png)", opts)).toContain('<img src="/image?path=C%3A%2FUsers%2Fme%2Fa.png"');
  for (const raw of ["c:alert.x", "data:/a.b", "ab:/c.d"]) expect(fileTarget(raw)).toBeNull();
});

test("a file link opens at the first line of a range, without its heading, by its decoded name", () => {
  for (const [raw, line] of [["src/a.ts:12-20", 12], ["src/a.ts:12:3-14:5", 12], ["src/a.ts:4:2", 4], ["src/a.ts#L3-L9", 3], ["src/a.ts#L3C1-L9C2", 3]] as const) expect(fileTarget(raw)).toEqual({ path: "src/a.ts", line });
  expect(fileTarget("docs/a.md#set-up")).toEqual({ path: "docs/a.md" });
  expect(fileTarget("docs/C#.md")).toEqual({ path: "docs/C#.md" });
  const opts: MdOptions = { opensFile: () => true, localImage: (path) => `/image?path=${encodeURIComponent(path)}` };
  expect(mdHtml("[x](docs/My%20file.md#a)", opts)).toContain('data-file="docs/My file.md"');
  expect(mdHtml("[x](docs/100%.md)", opts)).toContain('data-file="docs/100%.md"');
  expect(mdHtml("[a](/w/a%20b.png)\n\n![a](</w/a b.png>)", opts).match(/<img src="\/image\?path=%2Fw%2Fa%20b\.png"/g)).toHaveLength(1);
  // What is decoded is checked and escaped like the rest.
  expect(mdHtml("[x](javascript%3Aalert.x)", opts)).toBe("<p>[x](javascript%3Aalert.x)</p>");
  expect(mdHtml("[`c`](a/%22%3E%3Cb%3E%000%00.md)", opts)).toContain('data-file="a/&quot;&gt;&lt;b&gt;0.md"');
});

test("a bare address ends before a closing quote, a dash, a bracket, kana and Hangul", () => {
  const url = "https://e.com/a";
  for (const [before, after] of [["“", "”和"], ["‘", "’"], ["", "——然后"], ["", "–b"], ["", "…"], ["«", "»"], ["[see ", "]"], ["([", "])."], ["", "を開く"], ["", "대로"], ["《", "》"]]) expect(mdHtml(`${before}${url}${after}`)).toBe(`<p>${before}${a(url)}${after}</p>`);
  for (const own of ["https://e.com/?a[]=1", "https://e.com/a[0]", "http://[::1]", "https://e.com/a-b_c"]) expect(mdHtml(`[${own}]`)).toBe(`<p>[${a(own)}]</p>`);
});

test("a link or a picture with a title is one, without the title", () => {
  for (const s of ['[Docs](https://e.com/a "The docs (new)")', "[Docs](https://e.com/a 'The docs')", '[Docs](<https://e.com/a> "x" )']) expect(mdHtml(s)).toBe(`<p>${a("https://e.com/a", "Docs")}</p>`);
  expect(mdHtml('[x](src/a.ts:3 "a")')).toBe('<p><span class="md-file" title="src/a.ts">x</span></p>');
  const localImage = (path: string) => `/image?path=${encodeURIComponent(path)}`;
  expect(mdHtml('[p](/w/a.png)\n\n![p](/w/a.png "t")', { localImage }).match(/<img/g)).toHaveLength(1);
  expect(mdHtml('[x](https://e.com/a" onclick="b)')).not.toContain('" onclick');
  expect(mdHtml('[x](javascript:alert.x "t")')).not.toMatch(/<a|<span|<button/);
});

test("a table's last cell may be left empty or end in an escaped pipe", () => {
  expect(mdHtml("a | b |\n--|--|\nx\\| | y\\|\nz | |")).toContain("<tbody><tr><td>x|</td><td>y|</td></tr><tr><td>z</td><td></td></tr></tbody>");
});
test("the page's scripts have no regex lookbehind: a syntax error in Safari before 16.4, where nothing would load", async () => {
  const built = await Bun.build({ entrypoints: [`${import.meta.dir}/index.html`], minify: false });
  const found: string[] = [];
  for (const out of built.outputs) if (out.path.endsWith(".js")) found.push(...((await out.text()).match(/.{0,40}\(\?<[!=].{0,40}/g) ?? []));
  expect(built.outputs.some((o) => o.path.endsWith(".js"))).toBe(true);
  expect(found).toEqual([]);
});
test("a quote is one block with its empty lines, lists and quotes in it, a sign before a number is none", () => {
  expect(mdHtml("> a\n>\n>b\n> - one\n>   - two\n> > c")).toBe("<blockquote><p>a</p><p>b</p><ul><li>one<ul><li>two</li></ul></li></ul><blockquote>c</blockquote></blockquote>");
  expect(mdHtml("> Quote\n\nText\n>\nMore")).toBe("<blockquote>Quote</blockquote><p>Text</p><p>More</p>");
  expect(mdHtml("> ```sh\n> a > b\n> ```")).toBe("<blockquote><pre>a &gt; b</pre></blockquote>");
  expect(mdHtml(">90% of them\n>= 3")).toBe("<p>&gt;90% of them</p><p>&gt;= 3</p>");
  expect(mdBlocks("> a\n> b\nc")).toHaveLength(2);
  expect(mdHtml(`${">".repeat(20_000)} deep`)).toContain("deep");
});
test("a table's cell breaks its line where it says so, code and other text keep the words", () => {
  expect(mdHtml("a | b\n--|--\nx<br>y<br/>**z** | `<br>`")).toContain("<td>x<br>y<br><strong>z</strong></td><td><code>&lt;br&gt;</code></td>");
  expect(mdHtml("x<br>y")).toBe("<p>x&lt;br&gt;y</p>");
});
test("a bare address goes on in Chinese, Japanese or Korean within its path, not into the words after it", () => {
  const link = (url: string) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
  for (const url of ["https://zh.wikipedia.org/wiki/数学", "https://e.com/docs/安装/第1步.html?a=1", "https://e.com/find?q=天气", "https://e.com/a/2024-年报.pdf", "https://ja.wikipedia.org/wiki/佐々木", "https://ko.wikipedia.org/wiki/한국어"]) {
    expect(mdHtml(`见 ${url}，然后`)).toBe(`<p>见 ${link(url)}，然后</p>`);
  }
  expect(mdHtml("打开https://e.com/a查看")).toBe(`<p>打开${link("https://e.com/a")}查看</p>`);
  expect(mdHtml("访问 https://e.com/进行注册")).toBe(`<p>访问 ${link("https://e.com/")}进行注册</p>`);
});
test("a line of answers that is no offer stays: quoted, or in code", () => {
  expect(mdHtml("Write:\n> [[choices: a | b]]")).toBe("<p>Write:</p><blockquote>[[choices: a | b]]</blockquote>");
  expect(mdHtml("```\n[[choices: a | b]]")).toBe("<pre>[[choices: a | b]]</pre>");
  expect(mdHtml("Which?\n[[choices: a | b]]")).toBe("<p>Which?</p>");
});
