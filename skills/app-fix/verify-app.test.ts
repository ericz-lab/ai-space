import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findChrome, launchArgs } from "./cdp.ts";
import { colourResolver } from "./page-probes.ts";
import {
  type Combo, type Finding, NOT_CHECKED, type Report, TEMPLATE_COPY, TEMPLATE_ICONS, type TextSeen, UsageError, codeOnly, compare, compareReports, comboKey, comboUrl, contrastRatio, coverageOf,
  findDialogCalls, ignoredRequest, isLangKey, judgeIcon, lowContrast, main, markdownHits, normaliseSvg, over, parseArgs, rawMarkdown, run, shapeReport, slugPath, stable, swapLang, table,
  templateCopy, templateIconHash, ticketFromOutput, wrongFormats,
} from "./verify-app.ts";

describe("arguments", () => {
  test("defaults: the URL's own path, the standard matrix, label check", () => {
    expect(parseArgs(["http://127.0.0.1:3000/notes?x=1"])).toEqual({
      cmd: "run",
      url: "http://127.0.0.1:3000/notes?x=1",
      paths: ["/notes?x=1"],
      widths: [{ w: 375, h: 812 }, { w: 1440, h: 900 }],
      langs: ["zh", "en"],
      themes: ["light", "dark"],
      label: "check",
      json: false,
    });
  });

  test("every option, a width with its height, repeated paths", () => {
    const a = parseArgs(["https://a.example/", "--path", "/", "--path", "/b", "--widths", "390x844,1280", "--langs", "en", "--themes", "dark", "--out", "/tmp/x", "--label", "before", "--json"]);
    expect(a).toMatchObject({ paths: ["/", "/b"], widths: [{ w: 390, h: 844 }, { w: 1280, h: 900 }], langs: ["en"], themes: ["dark"], out: "/tmp/x", label: "before", json: true });
  });

  test("compare and help", () => {
    expect(parseArgs(["compare", "a", "b", "--json"])).toEqual({ cmd: "compare", before: "a", after: "b", json: true });
    expect(parseArgs(["x", "--help"])).toEqual({ cmd: "help" });
  });

  test("usage errors say what is wrong", () => {
    const bad: [string[], string][] = [
      [[], "give the page's URL"],
      [["ftp://x/"], "only http(s)"],
      [["nope"], "not a URL"],
      [["http://a/", "--widths", "12"], "not a width"],
      [["http://a/", "--themes", "sepia"], "not light or dark"],
      [["http://a/", "--langs", "zh_CN!"], "not a language tag"],
      [["http://a/", "--label", "../x"], "--label"],
      [["http://a/", "--path", "b"], "must start with /"],
      [["http://a/", "--label"], "needs a value"],
      [["http://a/", "--frobnicate"], "unknown option"],
      [["http://a/", "http://b/"], "one URL only"],
      [["compare", "a"], "usage: bun verify-app.ts compare"],
    ];
    for (const [argv, msg] of bad) {
      expect(() => parseArgs(argv)).toThrow(UsageError);
      expect(() => parseArgs(argv)).toThrow(msg);
    }
  });

  test("a usage error exits 2", async () => {
    const err = console.error;
    console.error = () => {};
    try {
      expect(await main(["--widths", "1"])).toBe(2);
    } finally {
      console.error = err;
    }
  });
});

describe("names and URLs", () => {
  test("path slugs", () => {
    expect(slugPath("/")).toBe("root");
    expect(slugPath("/?")).toBe("root");
    expect(slugPath("/Notes/12")).toBe("notes-12");
    expect(slugPath("/a b/ü")).toBe("a-b");
  });

  test("a query or hash gets a slug of its own: pages on one path never share a screenshot", () => {
    const names = ["/", "/?view=words", "/?view=cards", "/#/cellar", "/?q=ü", "/?q=é", "/Notes/12?x=1#y"].map(slugPath);
    expect(new Set(names).size).toBe(names.length);
    expect(names[1]).toMatch(/^root--view-words-[a-z0-9]+$/);
    expect(names[3]).toMatch(/^root--cellar-[a-z0-9]+$/);
    expect(names[4]).toMatch(/^root--q-[a-z0-9]+$/);
    expect(names[6]).toMatch(/^notes-12--x-1-y-[a-z0-9]+$/);
    // The same on every run, bounded and file-name-safe.
    expect(slugPath("/?view=words")).toBe(names[1]!);
    const long = slugPath(`/${"p".repeat(200)}?${"q=1&".repeat(100)}#${"h".repeat(100)}`);
    expect(long.length).toBeLessThanOrEqual(110);
    expect(long).toMatch(/^[a-z0-9-]+$/);
  });

  test("a combination's URL carries the panel's lang and theme hints", () => {
    expect(comboUrl("http://127.0.0.1:3000/x", "/notes?lang=en&k=1", "zh", "dark")).toBe("http://127.0.0.1:3000/notes?lang=zh&k=1&theme=dark");
  });

  test("findings keep their identity across ports", () => {
    expect(stable("GET http://127.0.0.1:5123/api/x  404")).toBe(stable("GET http://127.0.0.1:6001/api/x 404"));
  });

  test("platform scripts and the favicon probe are not the app's failures", () => {
    expect(ignoredRequest("http://h/_space/feedback.js", 404)).toContain("platform script");
    expect(ignoredRequest("http://h/_space/feedback.js", 500)).toBeUndefined();
    expect(ignoredRequest("http://h/favicon.ico", 404)).toContain("favicon");
    expect(ignoredRequest("http://h/api/list", 404)).toBeUndefined();
  });

  test("Chrome: $CHROME when it exists, else nothing from it", async () => {
    expect(await findChrome({ CHROME: process.execPath })).toBe(process.execPath);
    expect(await findChrome({ CHROME: "/nowhere/chrome" })).toBeUndefined();
  });
});

const f = (kind: Finding["kind"], key: string): Finding => ({ kind, key, message: key });
const combo = (width: number, findings: Finding[], screenshot = `/s/${width}.png`): Combo => ({ path: "/", width, height: 800, lang: "zh", theme: "light", url: "u", screenshot, bytes: 1, settled: true, findings });
const report = (dir: string, results: Combo[]) => shapeReport({ label: "x", url: "u", startedAt: "t", chrome: "c", dir, results, ignored: [] });

describe("report and compare", () => {
  test("a report is ok only without findings, and always lists what it did not check", () => {
    expect(report("d", [combo(375, [])]).ok).toBe(true);
    const r = report("d", [combo(375, []), combo(1440, [f("console", "console:x")])]);
    expect(r.ok).toBe(false);
    expect(r.notChecked).toEqual(NOT_CHECKED);
    expect(r.notChecked.length).toBeGreaterThan(3);
    expect(comboKey(r.results[1]!)).toBe("root-1440-zh-light");
  });

  test("fixed, new and remaining findings per combination", () => {
    const before = report("/b", [combo(375, [f("overflow", "overflow"), f("console", "console:boom")]), combo(1440, [f("console", "console:boom")]), combo(800, [])]);
    const after = report("/a", [combo(375, [f("lang", "lang")]), combo(1440, [f("console", "console:boom")]), combo(1024, [])]);
    const c = compareReports(before, after, (b) => b.width === 375);
    expect(c).toMatchObject({ ok: false, before: "/b", after: "/a", findingsFixed: 2, findingsNew: 1, findingsRemaining: 1, onlyBefore: ["root-800-zh-light"], onlyAfter: ["root-1024-zh-light"] });
    expect(c.combos[0]).toMatchObject({ key: "root-375-zh-light", screenshotChanged: true, remaining: 0 });
    expect(c.combos[0]!.fixed.map((x) => x.key)).toEqual(["overflow", "console:boom"]);
    expect(c.combos[0]!.new.map((x) => x.key)).toEqual(["lang"]);
    const clean = compareReports(before, report("/a", [combo(375, []), combo(1440, [])]), () => false);
    expect(clean).toMatchObject({ ok: true, findingsFixed: 3, findingsNew: 0, findingsRemaining: 0 });
  });

  test("compare reads two report directories and their screenshot bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "verify-app-cmp-"));
    try {
      for (const [label, bytes, findings] of [["before", "aaa", [f("overflow", "overflow")]], ["after", "bbb", []]] as const) {
        const shot = join(dir, label, "root-375-zh-light.png");
        await Bun.write(shot, bytes);
        await Bun.write(join(dir, label, "report.json"), JSON.stringify(report(join(dir, label), [combo(375, [...findings], shot)])));
      }
      const c = await compare(join(dir, "before"), join(dir, "after"));
      expect(c).toMatchObject({ ok: true, findingsFixed: 1, findingsNew: 0 });
      expect(c.combos[0]!.screenshotChanged).toBe(true);
      await expect(compare(join(dir, "none"), join(dir, "after"))).rejects.toThrow("has no report.json");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Chrome launch", () => {
  test("headless on its own profile, and Google Chrome's updater stays off", () => {
    const a = launchArgs("/p");
    for (const f of ["--headless=new", "--use-mock-keychain", "--no-first-run", "--user-data-dir=/p", "--remote-debugging-port=0"]) expect(a).toContain(f);
    // Without it Google Chrome runs GoogleUpdater --install in the real ~/Library (cdp.ts).
    expect(a).toContain("--disable-updater-scheduler");
    expect(a.at(-1)).toBe("about:blank");
  });
});

describe("installed package apps", () => {
  test("--app runs space app open, --open-cmd any command; a ticket URL as <url> opens the origin's /", () => {
    expect(parseArgs(["--app", "notes", "--mesh"])).toMatchObject({ url: "", target: { kind: "app", app: "notes", mesh: true, space: "space" }, paths: ["/"] });
    expect(parseArgs(["--app", "notes", "--space", "/ws/bin/space", "--path", "/a"])).toMatchObject({ target: { kind: "app", space: "/ws/bin/space" }, paths: ["/a"] });
    expect(parseArgs(["--open-cmd", "ssh h space app open notes"])).toMatchObject({ target: { kind: "cmd", cmd: "ssh h space app open notes" }, paths: ["/"] });
    expect(parseArgs(["http://notes-0123456789abcdef.localhost:8702/_space/package-session?ticket=t"])).toMatchObject({ url: "http://notes-0123456789abcdef.localhost:8702/", target: { kind: "ticket" }, paths: ["/"] });
    for (const [argv, msg] of [[["--app", "Bad Name"], "not an app name"], [["http://a/", "--app", "x"], "one of"], [["http://a/", "--mesh"], "--mesh goes with --app"], [["--open-cmd", "x", "--space", "y"], "--space goes with --app"]] as const) expect(() => parseArgs([...argv])).toThrow(msg);
  });

  test("the ticket is the last URL a command printed", () => {
    expect(ticketFromOutput("warning: x\nhttp://a.localhost:1/_space/package-session?ticket=1\n")).toBe("http://a.localhost:1/_space/package-session?ticket=1");
    expect(ticketFromOutput("no url here")).toBeUndefined();
  });
});

describe("coverage", () => {
  const c = (width: number, lang: string, theme: string) => ({ width, lang, theme });
  test("the full matrix is 375,1440 x zh,en x light,dark; anything less is partial and says what is missing", () => {
    const full = [375, 1440].flatMap((w) => ["zh", "en"].flatMap((l) => ["light", "dark"].map((t) => c(w, l, t))));
    expect(coverageOf(full)).toMatchObject({ widths: [375, 1440], combinations: 8, missing: [] });
    expect(coverageOf([...full, c(800, "zh", "light")]).missing).toEqual([]);
    expect(coverageOf([c(1440, "zh", "light"), c(1440, "en", "light")]).missing).toEqual(["375-zh-light", "375-zh-dark", "375-en-light", "375-en-dark", "1440-zh-dark", "1440-en-dark"]);
  });

  test("report.json says partial, and the text ends with a line that says it is not a full acceptance run", () => {
    const r = report("d", [combo(375, [])]);
    expect(r).toMatchObject({ version: 2, partial: true, coverage: { widths: [375], langs: ["zh"], themes: ["light"], combinations: 1 } });
    expect(table(r).split("\n").at(-1)).toStartWith("partial run: not a full acceptance run");
    const full = report("d", [375, 1440].flatMap((w) => ["zh", "en"].flatMap((lang) => ["light", "dark"].map((theme) => ({ ...combo(w, []), lang, theme })))));
    expect(full.partial).toBe(false);
    expect(table(full)).not.toContain("partial run");
  });

  test("the text says which paths ran, and when / was not one of them", () => {
    expect(table(report("d", [combo(375, [])]))).toContain("\npaths: /\n");
    const listed = report("d", [{ ...combo(375, []), path: "/?view=words" }, { ...combo(375, []), path: "/#/cellar" }]);
    expect(table(listed)).toContain("paths: /?view=words /#/cellar (/ itself was not checked: add --path / for it)");
  });

  test("a page that did not settle says what kept it busy", () => {
    const busy = report("d", [{ ...combo(375, []), settled: false, unsettled: "requests still open: GET /poll" }, { ...combo(1440, []), settled: false }]);
    const lines = table(busy).split("\n");
    expect(lines[0]).toContain("(did not settle in 15 s: requests still open: GET /poll)");
    expect(lines[1]).toContain("(did not settle in 15 s)");
  });
});

describe("template icon", () => {
  const root = join(import.meta.dir, "..", "space-app");
  test("every template icon shipped here, now and in git history, is in TEMPLATE_ICONS (add its hash there when it changes)", async () => {
    for (const f of ["package-template/icon.svg", "templates/icon.svg"]) {
      const h = templateIconHash(await Bun.file(join(root, f)).text());
      expect(TEMPLATE_ICONS[h], `${f}: add "${h}" to TEMPLATE_ICONS in verify-app.ts`).toBeDefined();
    }
    const log = Bun.spawnSync(["git", "log", "--format=%h", "--", "skills/space-app/package-template/icon.svg", "skills/space-app/templates/icon.svg"], { cwd: root });
    if (log.exitCode !== 0) return; // not a git checkout
    for (const rev of log.stdout.toString().split("\n").filter(Boolean))
      for (const f of ["skills/space-app/package-template/icon.svg", "skills/space-app/templates/icon.svg"]) {
        const show = Bun.spawnSync(["git", "show", `${rev}:${f}`], { cwd: root });
        if (show.exitCode !== 0) continue;
        const h = templateIconHash(show.stdout.toString());
        expect(TEMPLATE_ICONS[h], `${rev}:${f}: add "${h}" to TEMPLATE_ICONS in verify-app.ts`).toBeDefined();
      }
  });

  test("whitespace and an XML prolog do not hide the template icon", async () => {
    const t = await Bun.file(join(root, "package-template/icon.svg")).text();
    const messy = `<?xml version="1.0"?>\n${t.replace(/></g, ">\n    <").replace(/\/>/g, " />")}`;
    expect(normaliseSvg(messy)).toBe(normaliseSvg(t));
    expect(templateIconHash(t.replace("#4f46e5", "#e11d48"))).not.toBe(templateIconHash(t));
  });

  test("the template's icon, no icon on a page built like the package template, and nothing for a spec-1 page without one", async () => {
    const t = await Bun.file(join(root, "package-template/icon.svg")).text();
    expect(judgeIcon({ declared: [{ href: "http://h/icon-1.svg", text: t }], served: null, bunBundle: true }, false)).toMatchObject({ kind: "icon", key: "icon:template" });
    expect(judgeIcon({ declared: [], served: { href: "http://h/icon.svg", text: t }, bunBundle: false }, false)?.key).toBe("icon:template");
    expect(judgeIcon({ declared: [{ href: "http://h/i.svg", text: "<svg><circle r='1'/></svg>" }], served: null, bunBundle: true }, true)).toBeUndefined();
    expect(judgeIcon({ declared: [{ href: "http://h/i.png", text: null }], served: null, bunBundle: true }, true)).toBeUndefined();
    expect(judgeIcon({ declared: [], served: null, bunBundle: true }, false)?.key).toBe("icon:none");
    expect(judgeIcon({ declared: [], served: null, bunBundle: false }, true)?.key).toBe("icon:none");
    expect(judgeIcon({ declared: [], served: null, bunBundle: false }, false)).toBeUndefined();
  });
});

describe("native dialogs in scripts", () => {
  test("bare and window. calls count; methods, definitions, strings, comments and regexps do not", () => {
    const src = [
      'if (confirm("Delete?")) remove();',
      "window.alert(msg); globalThis.prompt('x')",
      "dialog.confirm(1); this.alert(2); api?.prompt(3)",
      "function confirm(a) { return a } const o = { alert(m) { log(m) }, async prompt() {} };",
      'const s = "please confirm(now)"; const t = `alert(${x ? `prompt(` : ""})`;',
      "// alert('commented')\n/* confirm(1) */",
      'const re = /alert\\(/g; const q = a / b; confirm (2)',
    ].join("\n");
    expect(findDialogCalls(src).map((c) => `${c.fn}@${c.line}`)).toEqual(["confirm@1", "alert@2", "prompt@2", "confirm@8"]);
  });

  test("code inside a template's ${} is still code; blanking keeps offsets", () => {
    expect(findDialogCalls("const t = `a ${confirm('x') ? 1 : 2} b`;").map((c) => c.fn)).toEqual(["confirm"]);
    const src = "a('x\\'y') // c\nb";
    expect(codeOnly(src)).toHaveLength(src.length);
    expect(codeOnly(src)).toBe("a('    ')     \nb");
  });
});

const seen = (text: string, o: Partial<TextSeen> = {}): TextSeen => ({ selector: "div", text, field: false, inSelect: false, code: false, editable: false, ...o });

describe("text the page shows", () => {
  test("12-hour times and US dates are wrong in a Chinese page only; raw zone names anywhere but a select", () => {
    const texts = [seen("提醒 08:42 AM"), seen("12/15/2026"), seen("Asia/Shanghai", { selector: "span.tz" }), seen("America/New_York", { inSelect: true }), seen("10:00 PM", { code: true }), seen("2026/12/15 20:42"), seen("ratio 1/2/3")];
    expect(wrongFormats(texts, "zh").map((f) => `${f.what}:${f.sample}`)).toEqual(["a 12-hour time:08:42 AM", "a US-style date:12/15/2026", "a raw time zone name:Asia/Shanghai"]);
    expect(wrongFormats(texts, "en").map((f) => f.sample)).toEqual(["Asia/Shanghai"]);
    expect(wrongFormats([seen("8:42 am", { field: true })], "zh-CN")).toHaveLength(1);
  });

  test("Markdown marks: two in one element are raw Markdown, one is not, code and fields are people's own", () => {
    expect(markdownHits("# Title\n\nsome **bold** text\n- [ ] task")).toBe(3);
    expect(markdownHits("#1 in sales, C# code, a ** b")).toBe(0);
    const md = rawMarkdown([seen("## Plan\n- [x] done"), seen("# one only"), seen("## a\n## b", { code: true }), seen("**a** **b**", { field: true })]);
    expect(md.map((m) => m.hits)).toEqual([2]);
  });

  test("the template's placeholder copy, with any title filled in", async () => {
    expect(templateCopy([seen("Notes is empty so far. In ai-space, press New"), seen("笔记 还是空的。在 ai-space 里点「新建对话」"), seen("旧笔记 还是空的。告诉它的助手它该做什么"), seen("Hello from Notes"), seen("Say hello from here")]).map((t) => t.sample)).toEqual(["Notes is empty so far. In ai-space, press New", "笔记 还是空的。在 ai-space 里点「新建对话」", "旧笔记 还是空的。告诉它的助手它该做什么", "Hello from Notes"]);
    const tpl = join(import.meta.dir, "..", "space-app", "package-template");
    const text = (await Bun.file(join(tpl, "public/app.ts")).text()) + (await Bun.file(join(tpl, "server.ts")).text());
    for (const s of TEMPLATE_COPY) expect(text, `TEMPLATE_COPY "${s}" is no longer in the package template: update the list`).toContain(s);
  });
});

describe("colours", () => {
  test("contrast ratios as WCAG computes them, with alpha painted over the background", () => {
    expect(contrastRatio([0, 0, 0, 1], [255, 255, 255, 1])).toBeCloseTo(21, 5);
    expect(contrastRatio([119, 119, 119, 1], [255, 255, 255, 1])).toBeCloseTo(4.48, 1);
    expect(over([0, 0, 0, 0.5], [255, 255, 255, 1])).toEqual([127.5, 127.5, 127.5, 1]);
    const low = lowContrast([
      { selector: "a", text: "x", fg: [187, 187, 187, 1], bg: [255, 255, 255, 1] },
      { selector: "b", text: "y", fg: [0, 0, 0, 0.2], bg: [255, 255, 255, 1] },
      { selector: "c", text: "z", fg: [30, 30, 30, 1], bg: [255, 255, 255, 1] },
    ]);
    expect(low.map((l) => l.selector)).toEqual(["b", "a"]);
    expect(low[1]).toMatchObject({ fg: "#bbbbbb", bg: "#ffffff" });
  });
});

describe("language keys", () => {
  test("which saved keys hold a language, and the value with the other language in the same form", () => {
    expect(["my-app.lang", "lang", "x:language", "app_locale", "snap-ledger.lang"].every(isLangKey)).toBe(true);
    expect(["my-app.theme", "slang", "language-model"].some(isLangKey)).toBe(false);
    expect(swapLang("en", "zh")).toBe("zh");
    expect(swapLang('"zh-CN"', "en")).toBe('"en"');
    expect(swapLang("system", "en")).toBe("en");
  });
});

// Launches a real headless Chrome: VERIFY_APP_E2E=1 HOME=$(mktemp -d) bun test ./skills/app-fix/verify-app.test.ts
describe.skipIf(process.env.VERIFY_APP_E2E !== "1")("end to end in Chrome", () => {
  const out = mkdtempSync(join(tmpdir(), "verify-app-e2e-"));
  let broken = true;
  const page = () => `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<script>var q=new URLSearchParams(location.search);document.documentElement.lang=q.get("lang")==="zh"?"zh-CN":"en";if(q.get("theme")==="dark")document.documentElement.dataset.theme="dark";</script>
<style>body{margin:0;background:#fff;font:16px sans-serif}[data-theme=dark] body{background:#111;color:#eee}
.row{display:flex}.row div{flex:none;width:${broken ? 200 : 60}px}textarea{font-size:${broken ? 13 : 16}px}</style></head>
<body><div class="row"><div>a</div><div>b</div><div>c</div></div><textarea id="box"></textarea>
<script>${broken ? 'console.error("boom");fetch("/missing");' : ""}
document.getElementById("box").addEventListener("keydown",function(e){if(e.key==="Enter"&&${broken ? "true" : "!e.isComposing&&e.keyCode!==229"}){e.preventDefault();fetch("/send",{method:"POST"});this.value="";}});</script></body></html>`;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (new URL(req.url).pathname === "/" ? new Response(page(), { headers: { "content-type": "text/html" } }) : new Response("no", { status: 404 })) });
  afterAll(() => {
    server.stop(true);
    rmSync(out, { recursive: true, force: true });
  });

  test("finds overflow, errors, a failed request, a small input and Enter sending while composing; compare sees them fixed", async () => {
    const chrome = await findChrome();
    expect(chrome).toBeDefined();
    const args = { cmd: "run" as const, url: `http://127.0.0.1:${server.port}/`, paths: ["/"], widths: [{ w: 375, h: 812 }], langs: ["zh"], themes: ["dark" as const], out, json: false };
    const before: Report = await run({ ...args, label: "before" }, chrome!);
    const kinds = before.results[0]!.findings.map((x) => x.kind).sort();
    expect(kinds).toEqual(["console", "ime-enter", "input-zoom", "overflow", "request"]);
    expect(await Bun.file(before.results[0]!.screenshot).exists()).toBe(true);
    broken = false;
    const after = await run({ ...args, label: "after" }, chrome!);
    expect(after.ok).toBe(true);
    const c = await compare(join(out, "before"), join(out, "after"));
    expect(c).toMatchObject({ ok: true, findingsFixed: 5, findingsNew: 0, findingsRemaining: 0 });
    expect(c.combos[0]!.screenshotChanged).toBe(true);
  }, 90_000);
});

// The checks added for the package apps, on fixture pages: /bad triggers each one, /clean none.
describe.skipIf(process.env.VERIFY_APP_E2E !== "1")("end to end in Chrome: the page rules", () => {
  const out = mkdtempSync(join(tmpdir(), "verify-app-rules-"));
  const templateIcon = Bun.file(join(import.meta.dir, "..", "space-app", "package-template", "icon.svg"));
  const ownIcon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#0a7"/></svg>';
  // `order`: "saved-first" (wrong), "hint-first" without the address kept in step (the switch is lost on reload), or "right".
  const head = (order: "saved-first" | "hint-first" | "right", icon: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="${icon}" type="image/svg+xml">
<script>(function(){var d=document.documentElement,q=new URLSearchParams(location.search),s=localStorage.getItem("fx.lang");
var l=${order === "saved-first" ? 's||q.get("lang")' : 'q.get("lang")||s'}||"en";d.lang=l==="zh"?"zh-CN":"en";if(q.get("lang"))localStorage.setItem("fx.lang",l);
var t=q.get("theme");if(t)d.dataset.theme=t;})();</script>`;
  const switcher = (rewrite: boolean) => `<script>for(const b of document.querySelectorAll("[data-lang]"))b.addEventListener("click",function(){var l=b.dataset.lang;localStorage.setItem("fx.lang",l);document.documentElement.lang=l==="zh"?"zh-CN":"en";${rewrite ? 'var u=new URL(location.href);if(u.searchParams.has("lang")){u.searchParams.set("lang",l);history.replaceState(null,"",u)}' : ""}});</script>`;
  const bar = '<header class="bar"><button type="button" data-lang="zh">中</button><button type="button" data-lang="en">EN</button></header>';
  const bad = () => `${head("saved-first", "/tpl-icon.svg")}
<style>body{margin:0;background:#e5e5e5;font:16px sans-serif}.bar{background:#fff;padding:8px}.wall{padding:12px;display:grid;grid-template-columns:1fr 1fr;gap:12px}
.card{background:#fff;border:1px solid #ccc;border-radius:12px;min-height:160px;padding:8px}.md{white-space:pre-wrap}.low{color:#c8c8c8}
input.short{width:60px;font-size:16px}button.cut{width:50px;overflow:hidden;white-space:nowrap}</style></head><body>${bar}
<div class="wall"><section class="card"><p>提醒 08:42 AM,日期 12/15/2026,时区 Asia/Shanghai</p><div class="md"># 标题
- [ ] 待办</div><p class="low">浅色文字</p><input class="short" value="一个很长很长很长很长的值"><button class="cut">非常长的按钮文字标签</button>
<input type="date" style="font-size:16px"><p>Fixture 还是空的。在 ai-space 里点「新建对话」</p></section><section class="card">二</section></div>
${switcher(false)}<script src="/bad.js"></script></body></html>`;
  const badJs = 'if (location.hash === "#ask" && confirm("Delete?")) console.log("x");\nalert("hello");\nconst o = { confirm(a) { return a } }; o.confirm(1); // prompt("no")\n';
  const clean = (order: "hint-first" | "right", withBar = true) => `${head(order, "/own.svg")}
<style>:root{--bg:oklch(0.994 0.003 258);--fg:oklch(0.25 0.01 258);--muted:color-mix(in oklch,var(--fg) 75%,var(--bg))}
:root[data-theme=dark]{--bg:oklch(0.2 0.01 258);--fg:oklch(0.95 0.003 258)}
body{margin:0;background:var(--bg);color:var(--fg);font:16px sans-serif}.bar{border-bottom:1px solid var(--muted);padding:8px}main{padding:0 16px}
.muted{color:var(--muted)}input,select{font-size:16px;width:240px}pre{white-space:pre}</style></head><body>${withBar ? bar : "<header class=\"bar\">x</header>"}
<main><h1>标题 Title</h1><p class="muted">2026/12/15 20:42</p><select><option>Asia/Shanghai</option></select>
<pre># a comment
# another</pre><p><strong>bold</strong> and <em>more</em></p><input value="short"><button type="button">OK</button></main>
${withBar ? switcher(order === "right") : ""}</body></html>`;
  const html = (s: string, status = 200) => new Response(s, { status, headers: { "content-type": "text/html; charset=utf-8" } });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const u = new URL(req.url);
      const signed = (req.headers.get("cookie") ?? "").includes("fx_session=1");
      switch (u.pathname) {
        case "/bad": return html(bad());
        case "/bad.js": return new Response(badJs, { headers: { "content-type": "text/javascript" } });
        case "/tpl-icon.svg": return new Response((await templateIcon.text()).replace(/\n/g, "\n   "), { headers: { "content-type": "image/svg+xml" } });
        case "/own.svg": return new Response(ownIcon, { headers: { "content-type": "image/svg+xml" } });
        case "/reload": return html(clean("hint-first"));
        case "/noswitch": return html(clean("right", false));
        case "/clean": return html(clean("right"));
        // A package gateway in miniature: the ticket sets the session, the page answers 401 without it.
        case "/_space/package-session": return u.searchParams.get("ticket") === "good" ? new Response('<!doctype html><meta http-equiv="refresh" content="0;url=/">', { headers: { "content-type": "text/html", "set-cookie": "fx_session=1; HttpOnly; SameSite=Strict; Path=/" } }) : new Response("bad ticket", { status: 403 });
        case "/gated": return signed ? html(clean("right")) : new Response("Open this application from Space", { status: 401 });
        default: return new Response("no", { status: 404 });
      }
    },
  });
  const base = `http://127.0.0.1:${server.port}/`;
  const args = { cmd: "run" as const, url: base, widths: [{ w: 1440, h: 900 }], langs: ["zh", "en"], themes: ["light" as const], out, json: false };
  afterAll(() => {
    server.stop(true);
    rmSync(out, { recursive: true, force: true });
  });

  test("the colour resolver reads modern colour syntax as sRGB", async () => {
    const { launch } = await import("./cdp.ts");
    const b = await launch((await findChrome())!);
    try {
      const { targetId } = await b.cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await b.cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      const inputs = ["oklch(0.994 0.003 258)", "oklab(0.5 0.1 -0.1)", "color-mix(in srgb, red 50%, blue)", "hsl(210 50% 40%)", "#11223380", "transparent", "rgb(0 0 0 / 0.5)", "nonsense"];
      const r = await b.cdp.send<{ result: { value: ([number, number, number, number] | null)[] } }>("Runtime.evaluate", { expression: `(() => { const c = (${colourResolver})(); return ${JSON.stringify(inputs)}.map(c); })()`, returnByValue: true }, sessionId);
      const v = r.result.value;
      const near = (got: number[] | null, want: number[]) => {
        expect(got).not.toBeNull();
        got!.slice(0, 3).forEach((x, i) => expect(Math.abs(x - want[i]!)).toBeLessThanOrEqual(3));
        expect(Math.abs(got![3]! - want[3]!)).toBeLessThan(0.01);
      };
      near(v[0]!, [252, 253, 255, 1]);
      near(v[1]!, [129, 69, 154, 1]);
      near(v[2]!, [128, 0, 128, 1]);
      near(v[3]!, [51, 102, 153, 1]);
      near(v[4]!, [17, 34, 51, 0.502]);
      expect(v[5]).toEqual([0, 0, 0, 0]);
      expect(v[6]![3]).toBeCloseTo(0.5, 1);
      expect(v[7]).toBeNull();
    } finally {
      await b.close();
    }
  }, 60_000);

  test("each new finding on its fixture; a partial run says so", async () => {
    const chrome = (await findChrome())!;
    const r = await run({ ...args, paths: ["/bad", "/reload", "/noswitch"], label: "bad" }, chrome);
    const at = (path: string, lang: string) => r.results.find((c) => c.path === path && c.lang === lang)!.findings;
    const keys = (fs: Finding[]) => fs.map((f) => f.key).sort();
    expect(keys(at("/bad", "zh")).map((k) => (k.startsWith("full-bleed:the app is laid out as cards on a wall") ? "full-bleed:cards" : k))).toEqual([
      "clipped:button.cut", "clipped:input.short", "contrast", "full-bleed:cards", "icon:template", "lang-order:hint-en", "lang-order:hint-zh", "locale-format:a 12-hour time", "locale-format:a US-style date", "locale-format:a raw time zone name",
      "native-date", "native-dialog:runtime:alert", "native-dialog:static", "raw-markdown", "template-copy",
    ].sort());
    expect(at("/bad", "zh").find((f) => f.key === "native-dialog:static")!.message).toMatch(/\/bad\.js: confirm\(\) x1, alert\(\) x1 \(line 1, 2\)/);
    // Once per path or run: not again in the English combination.
    expect(keys(at("/bad", "en")).filter((k) => /^(icon|native-date|native-dialog:static|template-copy|lang-order)/.test(k))).toEqual([]);
    expect(keys(at("/bad", "en"))).toContain("locale-format:a raw time zone name");
    expect(keys(at("/bad", "en"))).not.toContain("locale-format:a 12-hour time");
    expect(keys(at("/reload", "zh"))).toEqual(["lang-order:switch-reload"]);
    expect(keys(at("/noswitch", "zh"))).toEqual(["lang-switch:none"]);
    expect(at("/reload", "en").concat(at("/noswitch", "en"))).toEqual([]);
    expect(r.partial).toBe(true);
    expect(table(r).split("\n").at(-1)).toContain("not a full acceptance run");
  }, 180_000);

  test("a clean page with oklch and color-mix colours gives no finding over the full matrix", async () => {
    const r = await run({ ...args, paths: ["/clean"], widths: [{ w: 375, h: 812 }, { w: 1440, h: 900 }], themes: ["light", "dark"], label: "clean" }, (await findChrome())!);
    expect(r.results.flatMap((c) => c.findings)).toEqual([]);
    expect(r).toMatchObject({ ok: true, partial: false, coverage: { combinations: 8, missing: [] } });
  }, 180_000);

  test("a page behind a one-use ticket: --open-cmd's URL is opened once and its session reaches every combination", async () => {
    const r = await run({ ...args, url: "", target: { kind: "cmd", cmd: `echo '${base}_space/package-session?ticket=good'` }, paths: ["/gated"], label: "ticket" }, (await findChrome())!);
    expect(r.results.flatMap((c) => c.findings)).toEqual([]);
    expect(r.url).toBe(base);
    expect(r.results.map((c) => c.url)).toEqual([`${base}gated?lang=zh&theme=light`, `${base}gated?lang=en&theme=light`]);
  }, 120_000);
});
