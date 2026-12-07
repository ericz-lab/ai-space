import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findChrome, launchArgs } from "./cdp.ts";
import { type Combo, type Finding, NOT_CHECKED, type Report, UsageError, compare, compareReports, comboKey, comboUrl, ignoredRequest, main, parseArgs, run, shapeReport, slugPath, stable } from "./verify-app.ts";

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
    expect(slugPath("/Notes/12?x=1#y")).toBe("notes-12");
    expect(slugPath("/a b/ü")).toBe("a-b");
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
