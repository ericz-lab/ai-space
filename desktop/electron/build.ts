/**
 * `bun desktop/electron/build.ts [--dev]`: the desktop client bundled into desktop/electron/dist,
 * the folder Electron runs (`electron .` here) and electron-builder packages (package.ts):
 *
 *   main.cjs                  the main process (src/main/index.ts; `electron` and the native key
 *                             hook `uiohook-napi` stay external, loaded from node_modules)
 *   preload.cjs               the window's bridge, run sandboxed (src/preload/index.ts)
 *   quick-chat-preload.cjs    Quick Chat's window's bridge (src/preload/quick-chat.ts)
 *   renderer/shell/           the window's own page: index.html (with its CSP), shell.js, shell.css
 *                             (src/renderer/shell/), served at aispace-ui://shell/
 *   renderer/settings/        the client's settings as a view over the new shell (src/renderer/settings/),
 *                             served at aispace-ui://settings/
 *   renderer/shell/ball.*, pet.*  the desktop ornaments (src/renderer/overlay/), with overlay-preload.cjs
 *   renderer/panel/           the web panel (src/web/main.tsx and src/web/styles.css, unchanged):
 *                             panel.html, panel.js, panel.css, served at aispace-ui://space-<id>/
 *                             (the page) and /_desktop/ (its files), its backdrops/ (at /backdrops/,
 *                             the panel's own, not the Space's); quick-chat.html, .js, .css beside
 *                             them: Quick Chat's page, the panel's chat (src/renderer/quick-chat/)
 *   preview-pick.js           the Develop page's Preview picker, run by the main process in an isolated
 *                             world of a preview view (src/renderer/preview-pick/world.ts)
 *   browser-preload.cjs, renderer/browser/
 *                             the browser window's bar: its bridge and page (src/preload/browser.ts,
 *                             src/renderer/browser/), loaded from disk in a session of its own
 *   native/                   native/ as it is: what runs beside the client on one system (Windows'
 *                             foreground watch, native/win32/foreground.ps1)
 *   voice-overlay.cjs, renderer/voice/
 *                             the voice overlay's bridge and page (src/preload/voice-overlay.ts,
 *                             src/renderer/voice/), loaded from disk in a session of its own
 *   livedesk-overlay.cjs, renderer/livedesk/
 *                             Live Desk's overlay: its bridge and page (src/preload/livedesk-overlay.ts,
 *                             src/renderer/livedesk/), loaded from disk in a session of its own
 *   quick-order-preload.cjs, renderer/quick-order/
 *                             Quick Order's box: its bridge and page (src/preload/quick-order.ts,
 *                             src/renderer/quick-order/), loaded from disk in a session of its own
 *   shot-editor-preload.cjs, renderer/shot-editor/
 *                             Quick Order's screenshot editor: its bridge and page
 *                             (src/preload/shot-editor.ts, src/renderer/shot-editor/), loaded from
 *                             disk in the box's session
 *   permission-helper-preload.cjs, renderer/permission-helper/
 *                             the permission helper's panel (macOS): its bridge and page
 *                             (src/preload/permission-helper.ts, src/renderer/permission-helper/),
 *                             loaded from disk in a session of its own
 *
 * The panel's files import react, react-dom, @xterm, croner and katex from the repository's root; this folder has
 * its own node_modules, so those names resolve here (one React for the whole bundle). The version
 * is the repository's (root package.json). Electron is only the runtime: Bun bundles everything.
 */
import { cp, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { BunPlugin } from "bun";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "..", "..");
const DIST = join(HERE, "dist");

/** Those from this folder's node_modules, wherever the importing file is. */
const ownModules: BunPlugin = {
  name: "own-modules",
  setup(b) {
    b.onResolve({ filter: /^(react|react-dom|croner|katex|@xterm\/[a-z-]+)(\/.*)?$/ }, (args) => ({ path: Bun.resolveSync(args.path, HERE) }));
  },
};

type Opts = { target: "node" | "browser"; format: "cjs" | "iife" | "esm"; minify: boolean; version: string };

async function bundle(entry: string, outdir: string, name: string, o: Opts & { external?: string[]; loader?: Record<string, "text"> }): Promise<void> {
  const r = await Bun.build({
    entrypoints: [entry],
    outdir,
    naming: { entry: `${name}.[ext]`, asset: "[name]-[hash].[ext]" },
    target: o.target,
    format: o.format,
    external: o.external ?? [],
    minify: o.minify,
    sourcemap: "none",
    plugins: [ownModules],
    ...(o.loader ? { loader: o.loader } : {}),
    define: { "process.env.NODE_ENV": JSON.stringify(o.minify ? "production" : "development"), __VERSION__: JSON.stringify(o.version) },
  });
  if (!r.success) throw new Error(`${entry}: ${r.logs.map((l) => String(l)).join("\n")}`);
}

export async function buildElectron(opts: { minify?: boolean } = {}): Promise<string> {
  const minify = opts.minify ?? true;
  const version = ((await Bun.file(join(ROOT, "package.json")).json()) as { version: string }).version;
  await emptyDist();
  const src = join(HERE, "src");
  const shell = join(DIST, "renderer", "shell");
  const panel = join(DIST, "renderer", "panel");
  await mkdir(shell, { recursive: true });
  await mkdir(panel, { recursive: true });
  const o = { minify, version };
  await bundle(join(src, "main", "index.ts"), DIST, "main", { ...o, minify: false, target: "node", format: "cjs", external: ["electron", "uiohook-napi"] });
  await rename(DIST, "main.js", "main.cjs");
  await bundle(join(src, "preload", "index.ts"), DIST, "preload", { ...o, minify: false, target: "node", format: "cjs", external: ["electron"] });
  await rename(DIST, "preload.js", "preload.cjs");
  await bundle(join(src, "preload", "voice-overlay.ts"), DIST, "voice-overlay", { ...o, minify: false, target: "node", format: "cjs", external: ["electron"] });
  await rename(DIST, "voice-overlay.js", "voice-overlay.cjs");
  await bundle(join(src, "renderer", "voice", "overlay.tsx"), join(DIST, "renderer", "voice"), "overlay", { ...o, target: "browser", format: "iife" });
  await cp(join(src, "renderer", "voice", "overlay.html"), join(DIST, "renderer", "voice", "overlay.html"));
  await bundle(join(src, "preload", "livedesk-overlay.ts"), DIST, "livedesk-overlay", { ...o, minify: false, target: "node", format: "cjs", external: ["electron"] });
  await rename(DIST, "livedesk-overlay.js", "livedesk-overlay.cjs");
  await bundle(join(src, "renderer", "livedesk", "overlay.tsx"), join(DIST, "renderer", "livedesk"), "overlay", { ...o, target: "browser", format: "iife" });
  await cp(join(src, "renderer", "livedesk", "overlay.html"), join(DIST, "renderer", "livedesk", "overlay.html"));
  await bundle(join(src, "preload", "quick-order.ts"), DIST, "quick-order-preload", { ...o, minify: false, target: "node", format: "cjs", external: ["electron"] });
  await rename(DIST, "quick-order-preload.js", "quick-order-preload.cjs");
  await bundle(join(src, "renderer", "quick-order", "index.tsx"), join(DIST, "renderer", "quick-order"), "index", { ...o, target: "browser", format: "iife" });
  await cp(join(src, "renderer", "quick-order", "index.html"), join(DIST, "renderer", "quick-order", "index.html"));
  await bundle(join(src, "preload", "shot-editor.ts"), DIST, "shot-editor-preload", { ...o, minify: false, target: "node", format: "cjs", external: ["electron"] });
  await rename(DIST, "shot-editor-preload.js", "shot-editor-preload.cjs");
  await bundle(join(src, "renderer", "shot-editor", "index.tsx"), join(DIST, "renderer", "shot-editor"), "index", { ...o, target: "browser", format: "iife" });
  await cp(join(src, "renderer", "shot-editor", "index.html"), join(DIST, "renderer", "shot-editor", "index.html"));
  await bundle(join(src, "preload", "permission-helper.ts"), DIST, "permission-helper-preload", { ...o, minify: false, target: "node", format: "cjs", external: ["electron"] });
  await rename(DIST, "permission-helper-preload.js", "permission-helper-preload.cjs");
  await bundle(join(src, "renderer", "permission-helper", "index.tsx"), join(DIST, "renderer", "permission-helper"), "index", { ...o, target: "browser", format: "iife" });
  await cp(join(src, "renderer", "permission-helper", "index.html"), join(DIST, "renderer", "permission-helper", "index.html"));
  await bundle(join(src, "preload", "browser.ts"), DIST, "browser-preload", { ...o, minify: false, target: "node", format: "cjs", external: ["electron"] });
  await rename(DIST, "browser-preload.js", "browser-preload.cjs");
  await bundle(join(src, "renderer", "browser", "index.ts"), join(DIST, "renderer", "browser"), "index", { ...o, target: "browser", format: "iife" });
  await cp(join(src, "renderer", "browser", "index.html"), join(DIST, "renderer", "browser", "index.html"));
  await bundle(join(src, "renderer", "browser", "import.ts"), join(DIST, "renderer", "browser"), "import", { ...o, target: "browser", format: "iife" });
  await cp(join(src, "renderer", "browser", "import.html"), join(DIST, "renderer", "browser", "import.html"));
  await bundle(join(src, "preload", "quick-chat.ts"), DIST, "quick-chat-preload", { ...o, minify: false, target: "node", format: "cjs", external: ["electron"] });
  await rename(DIST, "quick-chat-preload.js", "quick-chat-preload.cjs");
  // The Develop page's Preview picker, run in an isolated world of a preview view (src/main/preview-views.ts); its stylesheet goes in as text.
  await bundle(join(src, "renderer", "preview-pick", "world.ts"), DIST, "preview-pick", { ...o, target: "browser", format: "iife", loader: { ".css": "text" } });
  await bundle(join(src, "renderer", "shell", "index.tsx"), shell, "shell", { ...o, target: "browser", format: "esm" });
  await bundle(join(src, "renderer", "settings", "index.tsx"), join(DIST, "renderer", "settings"), "settings", { ...o, target: "browser", format: "esm" });
  await cp(join(src, "renderer", "settings", "index.html"), join(DIST, "renderer", "settings", "index.html"));
  await bundle(join(src, "renderer", "panel", "entry.ts"), panel, "panel", { ...o, target: "browser", format: "esm" });
  await bundle(join(src, "renderer", "quick-chat", "index.tsx"), panel, "quick-chat", { ...o, target: "browser", format: "esm" });
  await cp(join(src, "renderer", "shell", "index.html"), join(shell, "index.html"));
  await cp(join(ROOT, "docs", "logo.svg"), join(shell, "logo.svg"));
  await cp(join(src, "renderer", "panel", "panel.html"), join(panel, "panel.html"));
  // The panel's backdrops are its own files, served from here as /backdrops/ (src/main/proxy.ts), never the Space's.
  await cp(join(ROOT, "src", "web", "public", "backdrops"), join(panel, "backdrops"), { recursive: true });
  await buildOverlays(src, shell, o);
  await cp(join(src, "renderer", "quick-chat", "quick-chat.html"), join(panel, "quick-chat.html"));
  // What the client runs beside itself on one system (native/: scripts, no binaries), unpacked from the asar by package.ts.
  await cp(join(HERE, "native"), join(DIST, "native"), { recursive: true });
  console.error(`[electron] built ${version} → ${DIST}`);
  return DIST;
}

/**
 * The desktop ornaments (src/renderer/overlay/: the floating ball, the desk pet), served beside the
 * shell's page at aispace-ui://shell/ball.html and pet.html, with their own preload
 * (overlay-preload.cjs) and the panel's pet sheet (src/web/public/pet-claude.webp).
 */
async function buildOverlays(src: string, shell: string, o: { minify: boolean; version: string }): Promise<void> {
  await bundle(join(src, "preload", "overlay.ts"), DIST, "overlay-preload", { ...o, minify: false, target: "node", format: "cjs", external: ["electron"] });
  await rename(DIST, "overlay-preload.js", "overlay-preload.cjs");
  for (const page of ["ball", "pet"]) {
    await bundle(join(src, "renderer", "overlay", `${page}.tsx`), shell, page, { ...o, target: "browser", format: "esm" });
    await cp(join(src, "renderer", "overlay", `${page}.html`), join(shell, `${page}.html`));
  }
  await cp(join(ROOT, "src", "web", "public", "pet-claude.webp"), join(shell, "pet-claude.webp"));
}

/**
 * Empties dist/ for a fresh build, except `dev-data`: the files of `bun run dev` (its sign-ins,
 * Preferences), which a client started from this folder may be using while another build runs.
 */
async function emptyDist(): Promise<void> {
  const { readdir } = await import("node:fs/promises");
  const names = await readdir(DIST).catch(() => [] as string[]);
  await Promise.all(names.filter((n) => n !== "dev-data").map((n) => rm(join(DIST, n), { recursive: true, force: true })));
}

async function rename(dir: string, from: string, to: string): Promise<void> {
  const { rename: mv } = await import("node:fs/promises");
  await mv(join(dir, from), join(dir, to));
}

if (import.meta.main) await buildElectron({ minify: !process.argv.includes("--dev") });
