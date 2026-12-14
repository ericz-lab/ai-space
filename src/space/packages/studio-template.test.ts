import { expect, test } from "bun:test";
import { YAML } from "bun";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fillTemplate } from "./studio.ts";

// The words people type for a new app reach space.yaml, a script and a page; each must still read.
const TEMPLATE = resolve(import.meta.dir, "..", "..", "..", "skills", "space-app", "package-template");
const v = { name: "board", title: `Mood: "board" #1 <b>`, description: "A canvas: click an item; it zooms. #tags & more" };

test("space.yaml keeps title and description with colons and hashes", async () => {
  const out = fillTemplate("space.yaml", await readFile(join(TEMPLATE, "space.yaml"), "utf8"), v);
  const m = YAML.parse(out) as { name: string; title: string; description: string };
  expect(m.name).toBe("board");
  expect(m.title).toBe(v.title);
  expect(m.description).toBe(v.description);
});

test("a script gets the title escaped for its string literal, a page HTML-escaped", async () => {
  const ts = fillTemplate("public/app.ts", await readFile(join(TEMPLATE, "public", "app.ts"), "utf8"), v);
  expect(ts).toContain(`title: "Mood: \\"board\\" #1 <b>"`);
  const html = fillTemplate("public/index.html", await readFile(join(TEMPLATE, "public", "index.html"), "utf8"), v);
  expect(html).toContain("<title>Mood: \"board\" #1 &lt;b&gt;</title>");
});
