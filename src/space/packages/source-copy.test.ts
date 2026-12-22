import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../testing.ts";
import { placeSource, sourceCondition } from "./source-copy.ts";

test("a package that brings a dependency directory gives an untouched copy, and a change in it is seen", async () => {
  const root = await mkdtemp(join(tmpdir(), "space-source-copy-"));
  try {
    const app = join(root, "app"), src = join(root, "src");
    const paths = ["space.yaml", "web/index.html", "node_modules/dep/index.js"];
    for (const path of paths) await Bun.write(join(app, path), `${path}\n`);
    const files = paths.map((path) => ({ path, size: 1, sha256: "a".repeat(64), executable: false }));
    await placeSource({ dir: app, index: { format: 1, target: { os: "any", arch: "any" }, sourceIncluded: true, files } }, src, "notes", "1.0.0");
    // What the owner's tools add beside it is still no change.
    await Bun.write(join(src, "node_modules", "other", "index.js"), "x");
    expect(await sourceCondition(src)).toEqual({ state: "pristine", version: "1.0.0" });
    await Bun.write(join(src, "node_modules", "dep", "index.js"), "changed");
    await rm(join(src, "web", "index.html"));
    expect(await sourceCondition(src)).toEqual({ state: "modified", version: "1.0.0", changed: ["node_modules/dep/index.js", "web/index.html"] });
  } finally {
    await removeTemp(root);
  }
});
