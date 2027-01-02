import { expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";

test("no preload brings the panel's code: it runs before its page has a document, and one error leaves the page without its bridge", async () => {
  const files = [...new Glob("*.ts").scanSync(import.meta.dir)].filter((f) => !f.endsWith(".test.ts"));
  expect(files.length).toBeGreaterThan(5);
  for (const f of files) {
    const built = await Bun.build({ entrypoints: [join(import.meta.dir, f)], target: "node", format: "cjs", external: ["electron"] });
    const code = await built.outputs[0]!.text();
    expect([f, /^\/\/ .*(?:src\/web\/|node_modules\/)/m.exec(code)?.[0]]).toEqual([f, undefined]);
  }
});
