import { join } from "node:path";
import index from "./index.html";
import pagesView from "./pages/index.html";

/**
 * Routes for the web UI: the bundled page at `/`, `/next` and `/classic` (front.ts says what each
 * shows; Bun's HTML import bundles main.tsx and styles.css) and the few files the PWA shell and the pet need
 * at fixed public paths.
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
  // The presets' backdrops (theme.ts `backdrop`), framed behind the page.
  "/backdrops/orbit.html": "backdrops/orbit.html",
  "/backdrops/northern.html": "backdrops/northern.html",
  "/backdrops/papercut.html": "backdrops/papercut.html",
  "/backdrops/prism.html": "backdrops/prism.html",
  "/backdrops/window.html": "backdrops/window.html",
  "/backdrops/contour.html": "backdrops/contour.html",
  "/backdrops/ribbons.html": "backdrops/ribbons.html",
};

type WebRoutes = Record<string, typeof index | (() => Response)>;

export function createWebRoutes(): WebRoutes {
  // W-Pages' own page (docs/pages.md#the-page), framed by the panel's window (Pages.tsx).
  const routes: WebRoutes = { "/": index, "/next": index, "/classic": index, "/pages/": pagesView };
  for (const [path, file] of Object.entries(PUBLIC)) {
    // Backdrop URLs stay stable across artwork edits, so revalidate on every load.
    const cacheControl = path.startsWith("/backdrops/") ? "no-cache" : "public, max-age=86400";
    routes[path] = () => new Response(Bun.file(join(import.meta.dir, "public", file)), { headers: { "cache-control": cacheControl } });
  }
  return routes;
}
