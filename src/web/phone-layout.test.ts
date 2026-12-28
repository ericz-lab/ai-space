import { expect, test } from "bun:test";
import { join } from "node:path";

// Two rules that keep a phone's page still, checked on the panel's stylesheets as they are written.

const SHEETS = ["styles.css", ...["shell", "talk", "board", "perms", "interface", "tools"].map((n) => `shell/${n}.css`)];

/** Every rule of the panel's stylesheets: where it is, its selector and its declarations. */
async function rules(): Promise<{ at: string; selector: string; body: string }[]> {
  const all = await Promise.all(SHEETS.map(async (sheet) => {
    const css = (await Bun.file(join(import.meta.dir, sheet)).text()).replace(/\/\*[\s\S]*?\*\/|@import [^;]+;/g, (c) => c.replace(/[^\n]/g, " "));
    return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => {
      const head = m[1]!;
      const line = css.slice(0, m.index + head.length - head.trimStart().length).split("\n").length;
      return { at: `${sheet}:${line}`, selector: head.trim().replace(/\s+/g, " "), body: m[2]! };
    });
  }));
  return all.flat();
}

test("a box that scrolls up and down says it does not scroll sideways: overflow-y: auto alone makes it do both", async () => {
  const both = (await rules()).filter((r) => /overflow-y: *(auto|scroll)/.test(r.body) && !/overflow-x:/.test(r.body));
  // Write `overflow: hidden auto`; what is wide (code, a table) gets a box of its own with overflow-x: auto.
  expect(both.map((r) => `${r.at} ${r.selector}`)).toEqual([]);
});

test("the home indicator is counted once: only the frames that keep clear of it read env(), a page uses var(--safe-bottom)", async () => {
  const readers = (await rules()).filter((r) => r.body.includes("env(safe-area-inset-bottom"));
  // The page, a window over it, and the shell, whose sheet, pane and drawer pad with --sh-safe-bottom.
  expect(readers.map((r) => r.selector)).toEqual([":root", ".overlay", ".sh"]);
});
