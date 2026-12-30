import { describe, expect, test } from "bun:test";
import { buildWidget } from "./build.ts";
import { strings } from "./i18n.ts";
import { renderMd } from "./md.ts";
import { readSse } from "./sse.ts";

describe("chat widget", () => {
  test("words in the page's language: Chinese for zh, English otherwise, as the feedback button", () => {
    const send = (lang: string | undefined): string => strings(lang).send;
    expect(send("zh-CN")).toBe("发送");
    expect(send("en")).toBe("Send");
    expect(send("")).toBe("Send");
    expect(send(undefined)).toBe("Send");
    expect(send("fr")).toBe("Send");
  });

  test("bundles to one browser script that defines SpaceChat and carries the stylesheet", async () => {
    const w = await buildWidget()();
    expect(w.js).toContain("SpaceChat");
    expect(w.js).toContain("--sc-accent");
    expect(w.js).not.toContain("process.env");
    expect(w.css).toContain(":host");
    expect(w.etag).toMatch(/^"[0-9a-f]+"$/);
  });

  test("carries the model picker: its routes through the app's proxy and both languages' labels", async () => {
    const w = await buildWidget()();
    expect(w.js).toContain("/models");
    expect(w.js).toContain('"/model"');
    expect(w.js).toContain("默认（跟随 app / 空间默认）");
    expect(w.js).toContain("Default (follow the app / space)");
    expect(w.css).toContain(".sc-model-menu");
  });

  test("carries the turn states: the stop route, the request id, and both languages' words for stopped, interrupted and retry", async () => {
    const w = await buildWidget()();
    expect(w.js).toContain("/stop");
    expect(w.js).toContain("requestId");
    for (const word of ["正在停止…", "已停止", "重试", "Stopping…", "Interrupted: ai-space restarted", "Retry", "回到最新", "Jump to latest"]) expect(w.js).toContain(word);
    expect(w.css).toContain(".sc-bottom");
    expect(w.css).toContain(".sc-retry");
  });

  test("markdown escapes first and renders the usual blocks", () => {
    expect(renderMd("# T\n\n- a <b>\n\n`x`")).toBe("<h2>T</h2><ul><li>a &lt;b&gt;</li></ul><p><code>x</code></p>");
    expect(renderMd("```npm install```\nthen")).toContain("<code>npm install</code>");
    expect(renderMd("```npm install```\nthen")).not.toContain("<pre>");
    expect(renderMd("```sh\nls\n```\nthen")).toBe("<pre><code>ls</code></pre><p>then</p>");
    // Numbers go on after what stood between two points; code keeps its stars, and a link in it is none.
    expect(renderMd("1. a\n\n```\ncode\n```\n\n2. b\n3. c")).toBe('<ol><li>a</li></ol><pre><code>code</code></pre><ol start="2"><li>b</li><li>c</li></ol>');
    expect(renderMd("`a **b** *c*` **d** `[x](https://x.com)`")).toBe("<p><code>a **b** *c*</code> <b>d</b> <code>[x](https://x.com)</code></p>");
    expect(renderMd("![p](/x/1.png)")).toContain('<img src="/x/1.png"');
    expect(renderMd("![p](javascript:alert(1))")).not.toContain("<img");
  });

  test("markdown never rescans a tag it wrote: no attribute escapes a link or an image", () => {
    // A link inside an image's alt once closed `alt` with the href's quote and added onerror.
    expect(renderMd("![[a](/x)](https:/x/onerror=window.onerror=alert;throw/1///)")).toBe(
      '<p><img src="/x" alt="[a" loading="lazy">](https:/x/onerror=window.onerror=alert;throw/1///)</p>',
    );
    expect(renderMd("[[a](https://x.com/1)](https://y.com/2)")).toBe(
      '<p><a href="https://x.com/1" target="_blank" rel="noopener">[a</a>](https://y.com/2)</p>',
    );
    expect(renderMd("[![i](/p.png)](https://y.com/2)")).toBe(
      '<p><a href="https://y.com/2" target="_blank" rel="noopener"><img src="/p.png" alt="i" loading="lazy"></a></p>',
    );
    expect(renderMd("[**a** `b`](https://x.com/*c*/`d`/**e**) ![*f* `g`](/h/*i*/`j`.png)")).toBe(
      '<p><a href="https://x.com/*c*/`d`/**e**" target="_blank" rel="noopener"><b>a</b> <code>b</code></a> <img src="/h/*i*/`j`.png" alt="*f* `g`" loading="lazy"></p>',
    );
  });

  test("readSse splits events across chunks and skips comments", async () => {
    const chunks = ["event: delta\ndata: {\"text\":\"he", "llo\"}\n\n: keepalive\n\nevent: done\ndata: {\"ok\":true}\n\n"];
    const body = new ReadableStream<Uint8Array>({ start(c) { for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch)); c.close(); } });
    const out: unknown[] = [];
    for await (const ev of readSse(body)) out.push(ev);
    expect(out).toEqual([{ event: "delta", data: '{"text":"hello"}' }, { event: "done", data: '{"ok":true}' }]);
  });
});
