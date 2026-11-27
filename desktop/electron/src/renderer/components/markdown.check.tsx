/**
 * Needs this folder's node_modules (marked, react-dom), so it is not named `*.test.tsx`: the root
 * `bun test` must not find it. `bun run electron:check` runs it by path.
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "./Markdown.tsx";

const html = (md: string) => renderToStaticMarkup(<Markdown text={md} />);

describe("the result's Markdown", () => {
  test("raw HTML is text, never markup", () => {
    const out = html('hi <script>alert(1)</script> <img src=x onerror="alert(1)">\n\n<iframe src="https://evil"></iframe>');
    expect(out).not.toContain("<script");
    expect(out).not.toContain("<img");
    expect(out).not.toContain("<iframe");
    expect(out).toContain("&lt;script&gt;");
  });
  test("images are not loaded: a link at most", () => {
    const out = html("![chart](https://example.com/c.png)");
    expect(out).not.toContain("<img");
    expect(out).toContain('href="https://example.com/c.png"');
  });
  test("only http(s) and mailto links are links", () => {
    expect(html("[a](https://x.example/p)")).toContain('href="https://x.example/p"');
    expect(html("[b](javascript:alert(1))")).not.toContain("href");
    expect(html("[c](file:///etc/passwd)")).not.toContain("href");
  });
  test("tables, lists, code, emphasis", () => {
    const out = html("## T\n\n| a | b |\n|---|--:|\n| **1** | 2 |\n\n- x\n- y\n\n1. z\n\n`c` and\n\n```\nblock & <b>\n```");
    expect(out).toContain("<h2><span>T</span></h2>");
    expect(out).toContain("<table>");
    expect(out).toContain("<strong><span>1</span></strong>");
    expect(out).toContain('style="text-align:right"');
    expect(out).toContain("<ul><li><span><span>x</span></span></li>");
    expect(out).toContain("<ol");
    expect(out).toContain("<code>c</code>");
    expect(out).toContain("block &amp; &lt;b&gt;");
  });
  test("entities marked escaped are not escaped twice", () => {
    expect(html("A & B < C")).toContain("A &amp; B &lt; C");
  });
});
