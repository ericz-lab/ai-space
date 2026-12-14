import { join } from "node:path";

/**
 * Local visual review of the Remote Desktop window only: the real components (DesktopViews.tsx)
 * over fixed fixtures (desktop-preview-fixtures.ts), no workspace, server or socket.
 *
 *   bun run preview:desktop      http://127.0.0.1:18938/?state=<state>&theme=dark|light&lang=en|zh&chrome=0
 *
 * `state` is one of PREVIEW_STATES; `chrome=0` hides the switcher, for screenshots. The width is
 * the browser window's.
 */

export const PREVIEW_STATES = [
  "home",
  "home-options",
  "home-howto",
  "home-empty",
  "home-loading",
  "home-error",
  "home-here",
  "connecting",
  "connecting-slow",
  "session",
  "session-display",
  "session-keyboard",
  "session-info",
  "session-toast",
  "session-reconnecting",
  "session-dropped",
  "session-collapsed",
  "session-source",
  "session-windows",
  "session-windows-empty",
  "session-window-closed",
  "closed",
  "closed-dropped",
  "passphrase",
] as const;
export type PreviewState = (typeof PREVIEW_STATES)[number];

export const previewState = (v: string | null): PreviewState => ((PREVIEW_STATES as readonly string[]).includes(v ?? "") ? (v as PreviewState) : "home");

export function desktopPreviewPage(url: URL): string {
  const q = url.searchParams;
  const theme = q.get("theme") === "light" ? "light" : "dark";
  const lang = q.get("lang") === "zh" ? "zh" : "en";
  const state = previewState(q.get("state"));
  const chrome = q.get("chrome") !== "0";
  const link = (patch: Record<string, string>) => {
    const u = new URLSearchParams({ state, theme, lang, ...patch });
    return `?${u.toString()}`;
  };
  const options = PREVIEW_STATES.map((s) => `<option value="${link({ state: s })}"${s === state ? " selected" : ""}>${s}</option>`).join("");
  const bar = chrome
    ? `<nav class="dp-bar" aria-label="Preview">
    <select aria-label="State" onchange="location.search = this.value">${options}</select>
    <a href="${link({ theme: theme === "dark" ? "light" : "dark" })}">${theme === "dark" ? "Light" : "Dark"}</a>
    <a href="${link({ lang: lang === "zh" ? "en" : "zh" })}">${lang === "zh" ? "English" : "中文"}</a>
  </nav>`
    : "";
  const json = JSON.stringify({ lang, state }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="${lang}" data-theme="${theme}" style="color-scheme: ${theme}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ai-space desktop preview</title>
  <link rel="stylesheet" href="/styles.css">
  <style>
    .dp-bar { position: fixed; right: 12px; bottom: 12px; z-index: 100; display: flex; gap: 8px; align-items: center; padding: 6px 10px; border-radius: 999px; background: var(--panel); border: 1px solid var(--hairline); box-shadow: var(--shadow); font-size: 13px; }
    .dp-bar a { color: var(--link); }
    .dp-bar select { font: inherit; font-size: 13px; }
  </style>
</head>
<body>
  <div class="aurora" aria-hidden="true"><i></i><i></i><i></i></div>
  <div id="root"></div>
  ${bar}
  <script type="application/json" id="preview-data">${json}</script>
  <script type="module" src="/preview.js"></script>
</body>
</html>`;
}

async function bundleClient(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "desktop-preview-client.tsx")],
    target: "browser",
    format: "esm",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  if (!result.success) throw new Error(`preview client build failed: ${result.logs.map((l) => l.message).join("; ")}`);
  return result.outputs[0]!.text();
}

if (import.meta.main) {
  const js = await bundleClient();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(process.env.DESKTOP_PREVIEW_PORT ?? 18938),
    routes: {
      "/styles.css": () => new Response(Bun.file(join(import.meta.dir, "..", "styles.css")), { headers: { "cache-control": "no-store" } }),
      "/preview.js": () => new Response(js, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } }),
    },
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/") return new Response("Not found", { status: 404 });
      return new Response(desktopPreviewPage(url), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    },
  });
  console.log(`Desktop preview: ${server.url}`);
}
