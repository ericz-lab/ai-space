import { expect, test } from "bun:test";
import { mdBlocks, mdHtml } from "./chat-markdown.ts";
import { draw, styles } from "./math-draw.ts";
import { mathOf } from "./math-text.ts";

/** The formulas a reply is drawn with, as they were written. */
const formulas = (reply: string) =>
  [...mdHtml(reply).matchAll(/<md-math dir="ltr"( display)?>([\s\S]*?)<\/md-math>/g)].map((m) => (m[1] ? "own line: " : "") + m[2]);

test("a formula keeps every character it was written with", () => {
  expect(formulas(String.raw`Let $a_i*b_j*c$ and \(x\_1 + \frac{1}{2}\) be, **so $x^2$**`)).toEqual(["$a_i*b_j*c$", String.raw`\(x\_1 + \frac{1}{2}\)`, "$x^2$"]);
  expect(formulas(String.raw`$n$, $O(n \log n)$, $E=mc^2$, $a < b_1$`)).toEqual(["$n$", String.raw`$O(n \log n)$`, "$E=mc^2$", "$a &lt; b_1$"]);
  expect(formulas("当$x_1$时，$y$。")).toEqual(["$x_1$", "$y$"]);
  expect(formulas(String.raw`\[ x^2 \] and $$y^2$$`)).toEqual([String.raw`own line: \[ x^2 \]`, "own line: $$y^2$$"]);
});

test("a formula over several lines is one block, and its lines are no list, rule or table", () => {
  const source = "$$\n\\begin{aligned}\na &= b \\\\\n- c &= d | e\n\\end{aligned}\n$$.";
  expect(mdBlocks(`Before\n${source}\nAfter`)).toEqual(['<p dir="auto">Before</p>', `<md-math dir="ltr" display>${source.replaceAll("&", "&amp;")}</md-math>`, '<p dir="auto">After</p>']);
  expect(formulas("- a\n  \\[\n  y = 1\n  \\]\n- b")).toEqual(["own line: \\[\n  y = 1\n  \\]"]);
  // Its end is still to come, or there is none.
  expect(formulas("$$\na = b")).toEqual([]);
  expect(formulas("$$\na = b\n\nWords\n\n$$")).toEqual([]);
});

test("a table's cell holds a formula with bars in it, its cells' number unchanged", () => {
  const html = mdHtml(String.raw`a | b
--- | ---
$|x|$ | $\|y\|_2$
$5 | $6`);
  expect(html).toContain('<td><md-math dir="ltr">$|x|$</md-math></td><td><md-math dir="ltr">$|y|_2$</md-math></td>');
  expect(html).toContain("<td>$5</td><td>$6</td>");
});

test("prices, shell variables, escaped signs and code are no formulas", () => {
  for (const text of [
    "costs $5 and $10", "$5-$10, US$5 (A$7)", "10$ to 20$", "从$5涨到10$", "$1,000/$2,000", "$AAPL and $TSLA",
    "$HOME and $PATH", "$HOME/bin:$PATH", "${A}_${B}", "$A$B", "$(a)$(b)", "kill $$ and echo $$", "the $x=1 is $y=2", "$('.a').on($('.b'))",
    "`$x^2$` and `\\(a_1\\)`", "```sh\necho $$ x^2 $$\n```", "\\[1\\] a note \\(see there\\)", "\\$x^2\\$", "^foo$|^bar$",
  ]) expect([text, formulas(text)]).toEqual([text, []]);
  expect(mdHtml("costs $5 and $10")).toBe('<p dir="auto">costs $5 and $10</p>');
  expect(mdHtml("\\[1\\] costs \\$5")).toBe('<p dir="auto">[1] costs $5</p>');
});

test("many open signs in a long line are read in no time", () => {
  const began = performance.now();
  mdHtml("$x ".repeat(20_000));
  mdHtml("\\(x ".repeat(20_000));
  mdHtml("$$\n".repeat(5_000));
  expect(performance.now() - began).toBeLessThan(3_000);
});

test("what is drawn: the words of a formula with their signs off, in KaTeX's own markup", () => {
  expect(mathOf("$x^2$")).toEqual({ tex: "x^2", display: false });
  expect(mathOf("\\(x\\)")).toEqual({ tex: "x", display: false });
  expect(mathOf("$$\nx\n$$.")).toEqual({ tex: "\nx\n.", display: true });
  expect(mathOf("\\[x\\]")).toEqual({ tex: "x", display: true });
  expect(mathOf("words")).toBeNull();
  expect(draw("x^2", false)).toContain('<span class="katex">');
  expect(draw("x^2", true)).toContain("katex-display");
  // What it cannot read is left as written.
  expect(draw("\\frac{1", false)).toBeNull();
});

test("a formula puts no address, picture, class or HTML of its own into the page, and does not expand for ever", () => {
  for (const tex of [String.raw`\href{javascript:alert(1)}{x}`, String.raw`\url{https://e.test}`, String.raw`\includegraphics{https://e.test/a.png}`, String.raw`\htmlClass{app}{x}`, String.raw`\htmlStyle{position:fixed}{x}`, String.raw`\text{<img src=x onerror=alert(1)>}`]) {
    // A refused command is left as written: KaTeX would drop what stands in it.
    if (!tex.startsWith("\\text")) expect(draw(tex, false)).toBeNull();
    expect(draw(tex, false) ?? "").not.toMatch(/<(?:a|img|script)\b|class="app"|style="position|href=/);
  }
  expect(draw(String.raw`\def\a{\a\a}\a`, false)).toBeNull();
});

test("the fonts are asked for beside the script, never of another server", () => {
  const css = styles("https://space.test/chunk-a.js");
  const addresses = [...css.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1]!);
  expect(addresses.length).toBe(20);
  expect(addresses.filter((a) => !/\.woff2"$/.test(a) || /undefined|https?:\/\/(?!space\.test\/)/.test(a))).toEqual([]);
  expect(css).not.toMatch(/\.ttf|\.woff\)|@import/);
});
