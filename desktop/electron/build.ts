/**
 * `bun desktop/electron/build.ts`: the desktop client bundled into desktop/electron/dist, the
 * folder Electron runs (`electron .` here) and electron-builder packages (package.ts):
 *
 *   main.cjs                    the main process (src/main/index.ts; `electron` and the native
 *                               key hook `uiohook-napi` stay external, loaded from node_modules)
 *   preload.cjs                 the main window's bridge, run sandboxed (src/preload/index.ts)
 *   capsule-preload.cjs         the capsule's bridge (src/preload/capsule.ts)
 *   renderer/index.html         the main window's page, with its CSP (src/renderer/index.html)
 *   renderer/app.js             the React app (src/renderer/index.tsx)
 *   renderer/capsule.html       the capsule's page (src/renderer/capsule.html)
 *   renderer/capsule.js         its React app (src/renderer/capsule.tsx)
 *   renderer/capsule-worklet.js the microphone's AudioWorklet (src/renderer/capsule-worklet.ts)
 *   renderer/styles/*.css       the design's ui.css, flow.css, pages.css, thread.css, apps-glyph.css
 *                               and the client's client.css
 *
 * Electron is only the runtime: Bun bundles everything, no other build tool.
 */
import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

const HERE = import.meta.dir;
const DIST = join(HERE, "dist");

async function bundle(entry: string, outfile: string, opts: { target: "node" | "browser"; format: "cjs" | "iife" | "esm"; external?: string[]; minify?: boolean }): Promise<void> {
  const r = await Bun.build({
    entrypoints: [entry],
    target: opts.target,
    format: opts.format,
    external: opts.external ?? [],
    minify: opts.minify ?? false,
    sourcemap: "none",
    define: { "process.env.NODE_ENV": JSON.stringify(opts.minify ? "production" : "development") },
  });
  if (!r.success) throw new Error(`${entry}: ${r.logs.map((l) => l.message).join("\n")}`);
  await Bun.write(outfile, await r.outputs[0]!.text());
}

export async function buildElectron(opts: { minify?: boolean } = {}): Promise<string> {
  await rm(DIST, { recursive: true, force: true });
  await mkdir(join(DIST, "renderer", "styles"), { recursive: true });
  const src = join(HERE, "src");
  await bundle(join(src, "main", "index.ts"), join(DIST, "main.cjs"), { target: "node", format: "cjs", external: ["electron", "uiohook-napi"] });
  await bundle(join(src, "preload", "index.ts"), join(DIST, "preload.cjs"), { target: "node", format: "cjs", external: ["electron"] });
  await bundle(join(src, "preload", "capsule.ts"), join(DIST, "capsule-preload.cjs"), { target: "node", format: "cjs", external: ["electron"] });
  await bundle(join(src, "renderer", "index.tsx"), join(DIST, "renderer", "app.js"), { target: "browser", format: "iife", minify: opts.minify ?? true });
  await bundle(join(src, "renderer", "capsule.tsx"), join(DIST, "renderer", "capsule.js"), { target: "browser", format: "iife", minify: opts.minify ?? true });
  await bundle(join(src, "renderer", "capsule-worklet.ts"), join(DIST, "renderer", "capsule-worklet.js"), { target: "browser", format: "esm", minify: opts.minify ?? true });
  await cp(join(src, "renderer", "index.html"), join(DIST, "renderer", "index.html"));
  await cp(join(src, "renderer", "capsule.html"), join(DIST, "renderer", "capsule.html"));
  for (const css of ["ui.css", "flow.css", "pages.css", "thread.css", "apps-glyph.css", "client.css"]) await cp(join(src, "renderer", "styles", css), join(DIST, "renderer", "styles", css));
  console.error(`[electron] built → ${DIST}`);
  return DIST;
}

if (import.meta.main) await buildElectron({ minify: !process.argv.includes("--dev") });
