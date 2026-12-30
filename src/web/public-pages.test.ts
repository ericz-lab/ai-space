/**
 * The pages in `public/` are served as they are: no build reads their scripts, so a syntax error in one
 * would first show as a page that does nothing.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

const dir = join(import.meta.dir, "public");
const transpiler = new Bun.Transpiler({ loader: "js" });

/** The page's inline scripts, as written. */
function inlineScripts(html: string): string[] {
  const scripts: string[] = [];
  let reading = false;
  new HTMLRewriter()
    .on("script", {
      element(el) {
        // No type or a JavaScript one; anything else (JSON) is data.
        reading = !el.getAttribute("src") && /^(module|text\/javascript|)$/.test(el.getAttribute("type") ?? "");
        if (reading) scripts.push("");
      },
      text(t) {
        if (reading) scripts[scripts.length - 1] += t.text;
      },
    })
    .transform(html);
  return scripts;
}

const pages = [...new Bun.Glob("**/*.html").scanSync(dir)].sort();

test("the pages without a build are found, and a name declared twice is caught", () => {
  expect(pages).toContain("browser.html");
  const [script] = inlineScripts('<script type="module">let a = 1;\nlet a = 2;</script><script type="application/json">{}</script>');
  expect(() => transpiler.transformSync(script!)).toThrow();
});

test.each(pages)("%s: its inline scripts parse", async (page) => {
  const scripts = inlineScripts(await Bun.file(join(dir, page)).text());
  if (page === "browser.html") expect(scripts).toHaveLength(1);
  for (const script of scripts) expect(() => transpiler.transformSync(script)).not.toThrow();
});
