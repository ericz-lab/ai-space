/**
 * The window's page loads the web panel's stylesheet before its own (shell.css), so a class the
 * bar puts on its elements must not be one the panel styles on its own: the panel's `.loading`
 * (a centred block with 48 px of padding) once made an opening tab's pill 96 px tall until its page
 * loaded, drawn over the bar as a large white box. The bar's state classes are `dk-` ones, or
 * classes the panel styles only in combination with its own.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HERE = import.meta.dir;
const ROOT = join(HERE, "..", "..", "..", "..", "..");

/** Classes the panel's stylesheet styles alone, wherever they are: a selector that is just `.name` (pseudo-classes allowed). */
function bareClasses(css: string): Set<string> {
  const out = new Set<string>();
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of text.matchAll(/([^{}]+)\{/g)) {
    for (const sel of m[1]!.split(",")) {
      const bare = /^\.([a-zA-Z][\w-]*)(?::[\w-]+(?:\([^)]*\))?)*$/.exec(sel.trim());
      if (bare) out.add(bare[1]!);
    }
  }
  return out;
}

/** The class names a component's `className` attributes can give: every quoted word in them. */
function classNames(tsx: string): Set<string> {
  const out = new Set<string>();
  for (const m of tsx.matchAll(/className=(\{`[^`]*`\}|"[^"]*")/g)) {
    const src = m[1]!.replace(/\$\{([^}]*)\}/g, (_all, expr: string) => ` ${[...expr.matchAll(/"([^"]*)"/g)].map((q) => q[1]).join(" ")} `);
    for (const w of src.replace(/^\{`|`\}$|^"|"$/g, "").split(/\s+/)) if (/^[a-zA-Z][\w-]*$/.test(w)) out.add(w);
  }
  return out;
}

test("the bar's classes are not ones the web panel styles on their own", () => {
  const panel = bareClasses(readFileSync(join(ROOT, "src", "web", "styles.css"), "utf8"));
  expect(panel.has("loading")).toBe(true);
  const bar = classNames(readFileSync(join(HERE, "TopBar.tsx"), "utf8"));
  expect(bar.has("dk-tab")).toBe(true);
  expect([...bar].filter((c) => panel.has(c))).toEqual([]);
});
