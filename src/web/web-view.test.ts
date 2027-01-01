import { expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { BROWSER_ENTRIES, repoPath } from "../../scripts/boundaries.ts";
import { frameDocument } from "../space/components/frame.ts";

// An Android phone's web view may be years behind its browser: Chromium 117 is one we know of. What came later throws
// there while the page is drawn, and the page is blank.

/** Newer than Chromium 117, each with what to use instead. */
const LATER = { "URL.canParse(": "parseUrl", "URL.parse(": "parseUrl", "Promise.withResolvers": "new Promise", "Promise.try(": "an async function", "Array.fromAsync(": "a loop" };

/** Every file of ours that a page's bundle holds. */
async function bundled(): Promise<Map<string, string>> {
  const scan = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };
  const root = join(import.meta.dir, "../..");
  const files = new Map<string, string>();
  const waiting = BROWSER_ENTRIES.filter((e) => !e.startsWith("desktop/")).map((e) => join(root, e));
  for (let path = waiting.pop(); path; path = waiting.pop()) {
    if (files.has(path) || !/\.tsx?$/.test(path)) continue;
    const text = await Bun.file(path).text();
    files.set(path, text);
    for (const i of scan[path.endsWith("x") ? "tsx" : "ts"].scanImports(text)) if (i.path.startsWith(".")) waiting.push(join(dirname(path), i.path));
  }
  return files;
}

test("no page calls what an older Android web view lacks", async () => {
  const files = await bundled();
  // Through the shell's entry and into the modules it shares with the Server.
  expect([...files.keys()].map(repoPath).filter((f) => /\/(shell\/shell-rules|space\/app-bar|space\/parse-url)\.ts$/.test(f))).toHaveLength(3);
  const calls = [...files].flatMap(([path, text]) => Object.entries(LATER).flatMap(([name, instead]) => (text.includes(name) ? [`${path}: ${name} (use ${instead})`] : [])));
  expect(calls).toEqual([]);
  // A component's frame gets its script as text, so it is in no bundle.
  const frame = frameDocument({ html: "", state: "null", rev: 0 }, { lang: "en", scheme: "light", vars: {} });
  expect(Object.keys(LATER).filter((name) => frame.includes(name))).toEqual([]);
});
