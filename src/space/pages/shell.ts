/**
 * The public viewer shell: the self-contained page a kind serves at a page's root on the pages
 * port (and in the preview). It brings the theme (light and dark from the browser, as `--sv-*`
 * colors), the title chip, a toast, and the kind's script and CSS bundled from its web entry and
 * inlined; the kind's data goes in as JSON (`#wp-data`, read with src/web/pages/shared/public.ts). Nothing
 * about comments or the app is in it.
 */
const bundles = new Map<string, Promise<{ js: string; css: string }>>();

/** Bundles a browser entry (and the CSS it imports) once per process. */
export function bundle(entry: URL): Promise<{ js: string; css: string }> {
  const key = entry.href;
  let hit = bundles.get(key);
  if (!hit) {
    hit = (async () => {
      const out = await Bun.build({ entrypoints: [Bun.fileURLToPath(entry)], target: "browser", minify: true });
      if (!out.success) throw new Error(`build of ${key} failed: ${out.logs.map(String).join("; ")}`);
      const js = out.outputs.find((o) => o.kind === "entry-point");
      if (!js) throw new Error(`build of ${key} has no script`);
      const css = await Promise.all(out.outputs.filter((o) => o.path.endsWith(".css")).map((o) => o.text()));
      return { js: await js.text(), css: css.join("\n") };
    })();
    hit.catch(() => bundles.delete(key));
    bundles.set(key, hit);
  }
  return hit;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** The theme every public viewer and the shared surfaces read (the app sets the same names in its own theme). */
export const SHELL_THEME = `:root{color-scheme:light dark;--sv-bg:#efefed;--sv-dot:#d4d4cf;--sv-ink:#1b1b1b;--sv-muted:#6b6b67;--sv-ui:#fff;--sv-line:rgba(0,0,0,.09);--sv-hover:rgba(0,0,0,.06);--sv-sel:rgba(0,0,0,.07);--sv-accent:#7c5cff}
@media (prefers-color-scheme:dark){:root{--sv-bg:#1c1c1d;--sv-dot:#2f2f31;--sv-ink:#ececea;--sv-muted:#9a9a96;--sv-ui:#2a2a2c;--sv-line:rgba(255,255,255,.10);--sv-hover:rgba(255,255,255,.08);--sv-sel:rgba(255,255,255,.10)}}`;

export async function shellHtml(input: { title: string; entry: URL; data: unknown }): Promise<string> {
  const { js, css } = await bundle(input.entry);
  const data = JSON.stringify(input.data).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(input.title)}</title>
<style>
${SHELL_THEME}
html,body{margin:0;height:100%;background:var(--sv-bg);overflow:hidden}
#app{position:fixed;inset:0}
#head{position:fixed;left:12px;top:12px;z-index:2;display:flex;align-items:baseline;gap:10px;max-width:calc(100% - 24px);padding:7px 12px;border-radius:12px;background:var(--sv-ui);
box-shadow:0 1px 2px rgba(0,0,0,.06),0 4px 16px rgba(0,0,0,.10),0 0 0 1px var(--sv-line);font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,"PingFang SC",sans-serif;color:var(--sv-ink)}
#head[hidden]{display:none}#head b{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}#head span{color:var(--sv-muted);white-space:nowrap}
#toast{position:fixed;left:50%;bottom:20px;transform:translate(-50%,20px);opacity:0;transition:.18s;padding:8px 14px;border-radius:10px;background:#1b1b1b;color:#fff;font:13px system-ui,sans-serif;pointer-events:none;z-index:3}
#toast.show{opacity:1;transform:translate(-50%,0)}
${css}
</style></head>
<body><div id="app"></div><div id="head" hidden><b></b><span></span></div><div id="toast" role="status"></div>
<script type="application/json" id="wp-data">${data}</script>
<script type="module">${js.replace(/<\/script/gi, "<\\/script")}</script>
</body></html>`;
}
