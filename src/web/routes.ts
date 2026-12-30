import { join } from "node:path";
import index from "./index.html";
import type { buildPages } from "./bundle.ts";
import pagesView from "./pages/index.html";

/**
 * Routes for the web UI: the bundled page at `/`, `/next` and `/classic` (front.ts says what each
 * shows) and the few files the PWA shell and the pet need at fixed public paths. The page is the one the
 * Server built and packed as it started (bundle.ts); without one, Bun's HTML import bundles main.tsx and
 * styles.css, which is what reloads by itself under `SPACE_DEV=1`.
 */

const PUBLIC: Record<string, string> = {
  "/favicon.svg": "favicon.svg",
  "/settings.svg": "settings.svg",
  "/terminal.svg": "terminal.svg",
  "/desktop.svg": "desktop.svg",
  "/orders.svg": "orders.svg",
  "/develop.svg": "develop.svg",
  "/pages.svg": "pages.svg",
  "/inbox.svg": "inbox.svg",
  "/store.svg": "store.svg",
  "/shortcuts.svg": "shortcuts.svg",
  "/assistant.svg": "assistant.svg",
  "/manifest.webmanifest": "manifest.webmanifest",
  "/apple-touch-icon.png": "apple-touch-icon.png",
  "/icon-512.png": "icon-512.png",
  "/pet-claude.webp": "pet-claude.webp",
  "/pet-dog.webp": "pet-dog.webp",
  // A person's screen on an agent's browser task (docs/browser.md): the page alone, everything on it comes from guarded routes.
  "/browser": "browser.html",
  // The presets' backdrops (theme.ts `backdrop`), framed behind the page.
  "/backdrops/orbit.html": "backdrops/orbit.html",
  "/backdrops/northern.html": "backdrops/northern.html",
  "/backdrops/papercut.html": "backdrops/papercut.html",
  "/backdrops/prism.html": "backdrops/prism.html",
  "/backdrops/window.html": "backdrops/window.html",
  "/backdrops/contour.html": "backdrops/contour.html",
  "/backdrops/ribbons.html": "backdrops/ribbons.html",
};

type WebRoutes = Record<string, typeof index | ((req: Request) => Response)>;

export function createWebRoutes(built?: Awaited<ReturnType<typeof buildPages>>): WebRoutes {
  const panel = built?.panel.page ?? index;
  // W-Pages' own page (docs/pages.md#the-page), framed by the panel's window (Pages.tsx).
  const routes: WebRoutes = { "/": panel, "/next": panel, "/classic": panel, "/pages/": built?.pages.page ?? pagesView, ...built?.panel.files, ...built?.pages.files };
  for (const [path, file] of Object.entries(PUBLIC)) {
    // Backdrop URLs stay stable across artwork edits, so revalidate on every load.
    const cacheControl = file.endsWith(".html") ? "no-cache" : "public, max-age=86400";
    routes[path] = () => new Response(Bun.file(join(import.meta.dir, "public", file)), { headers: { "cache-control": cacheControl } });
  }
  return routes;
}
