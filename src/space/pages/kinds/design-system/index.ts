/**
 * Design-system pages: design-system.json at the root holds a brand's tokens, components and
 * assets (format.ts). The root shows the brand book (src/web/pages/kinds/design-system/); under `_k/` are
 * the derived `tokens.css` and `tokens.json`, the font files (with CORS, for sandboxed frames and
 * other origins) and each component's preview with the tokens linked (`_k/component/<id>`).
 */
import { injectOverlay, OVERLAY_PATH } from "../../overlay.ts";
import type { Files } from "../../store.ts";
import type { Kind } from "../types.ts";
import { parseSystem, SYSTEM_FILE, tokensCss, tokensJson, type System } from "./format.ts";

/** What the viewers get: the system and the Markdown texts it names. */
export type SystemView = System & { guideText?: string; notes: Record<string, string> };

const cache = new Map<string, SystemView>();
const dec = new TextDecoder();

async function read(files: Files, readFile: (p: string) => Promise<Uint8Array | null>): Promise<SystemView | null> {
  const entry = files[SYSTEM_FILE];
  if (!entry) return null;
  // The view holds other files' texts and checks the names of more, so every file of the version is in the key.
  const key = Object.keys(files).sort().map((p) => `${p}:${files[p]!.sha}`).join("|");
  const hit = cache.get(key);
  if (hit) return hit;
  const bytes = await readFile(SYSTEM_FILE);
  if (!bytes) return null;
  const sys = parseSystem(dec.decode(bytes), (p) => p in files);
  const text = async (p: string) => dec.decode((await readFile(p)) ?? new Uint8Array()).slice(0, 60_000);
  const view: SystemView = { ...sys, notes: {} };
  if (sys.guide) view.guideText = await text(sys.guide);
  for (const c of sys.components) if (c.notes) view.notes[c.id] = await text(c.notes);
  if (cache.size > 200) cache.clear();
  cache.set(key, view);
  return view;
}

const FONT_TYPES: Record<string, string> = { woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf", otf: "font/otf" };
const CORS = { "access-control-allow-origin": "*" };
const attr = (s: string) => s.replace(/[&"<>]/g, (c) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" })[c]!);

/**
 * A component's preview file made to render with the system: a base at its own folder (its
 * relative links keep working), tokens.css, the system's ground, text and body type under the
 * file's own styles, the mode asked for (`?theme=dark|light`) and a note of its height to the
 * viewer, which sizes the frame. `root` is the page's root path ("/p/name/").
 */
export function componentHtml(html: string, sys: System, file: string, root: string, theme: string | null): string {
  const dir = file.includes("/") ? `${file.slice(0, file.lastIndexOf("/") + 1)}` : "";
  const body = sys.styles.some((s) => s.name === "body") ? "font: var(--text-body); letter-spacing: var(--text-body-tracking);" : sys.families[0] ? `font-family: var(${sys.families[0].css});` : "";
  const role = (names: string[]) => sys.roles.find((r) => names.includes(r.name))?.css;
  const bg = role(["background", "bg", "canvas", "page", "surface"]);
  const fg = role(["text", "fg", "ink", "foreground"]);
  const head = [
    `<base href="${attr(root + dir.split("/").map(encodeURIComponent).join("/"))}">`,
    theme ? `<script>document.documentElement.setAttribute("data-theme",${JSON.stringify(theme)})</script>` : "",
    `<link rel="stylesheet" href="${attr(root)}_k/tokens.css">`,
    `<style>html{${bg ? `background:var(${bg});` : ""}${fg ? `color:var(${fg});` : ""}}body{margin:0;${body}}</style>`,
    `<script>(function(){var last=0;function s(){var h=Math.ceil(document.documentElement.getBoundingClientRect().height);if(h!==last){last=h;try{parent.postMessage({wpagesDs:1,h:h},"*")}catch(e){}}}function go(){s();try{new ResizeObserver(s).observe(document.body)}catch(e){}addEventListener("load",s)}if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",go);else go()})()</script>`,
  ].join("");
  const m = /<head(\s[^>]*)?>/i.exec(html) ?? /<html(\s[^>]*)?>/i.exec(html);
  if (m) return html.slice(0, m.index + m[0].length) + head + html.slice(m.index + m[0].length);
  const d = /^\s*<!doctype[^>]*>/i.exec(html);
  return d ? d[0] + head + html.slice(d[0].length) : head + html;
}

export const designSystem: Kind = {
  id: "design-system",
  name: "design system",
  marker: SYSTEM_FILE,
  precedence: 70,
  rootFiles: "design-system.json, the component preview files, Markdown notes, fonts and assets",
  partNoun: "component",
  errors: {
    design_system_invalid: "design-system.json is not valid",
    design_system_bad_token: "a token in design-system.json has a bad name or value",
    design_system_duplicate: "two tokens, components or assets in design-system.json have the same name",
    design_system_bad_ref: "design-system.json names a colour or font family it does not define",
    design_system_file_missing: "design-system.json names a file the page does not have",
  },
  validate(files) {
    parseSystem(dec.decode(files.get(SYSTEM_FILE)!), (p) => files.has(p));
  },
  async serveRoot(ctx) {
    let sys: SystemView | null = null;
    try {
      sys = await read(ctx.files, ctx.readFile);
    } catch (e) {
      console.error(`[pages] design system of ${ctx.site.name}`, e);
    }
    if (!sys) return ctx.notice(502, "This design system cannot be shown right now", "这个设计系统暂时显示不了");
    return ctx.page({ title: sys.name, entry: new URL("../../../../web/pages/kinds/design-system/public.ts", import.meta.url), data: sys });
  },
  viewData: (ctx) => read(ctx.files, ctx.readFile),
  async serveExtra(ctx) {
    const sys = await read(ctx.files, ctx.readFile).catch(() => null);
    if (!sys) return null;
    if (ctx.path === "tokens.css") return ctx.send(tokensCss(sys), "text/css; charset=utf-8", CORS);
    if (ctx.path === "tokens.json") return ctx.send(`${JSON.stringify(tokensJson(sys), null, 2)}\n`, "application/json; charset=utf-8", CORS);
    const font = /^font\/(.+)$/.exec(ctx.path)?.[1];
    if (font) {
      if (!sys.families.some((f) => f.files.some((x) => x.src === font))) return null;
      const bytes = await ctx.readFile(font);
      if (!bytes) return null;
      return ctx.send(bytes, FONT_TYPES[font.split(".").pop()!.toLowerCase()] ?? "application/octet-stream", { ...CORS, "cache-control": "public, max-age=300" });
    }
    const id = /^component\/([A-Za-z0-9_-]{1,40})$/.exec(ctx.path)?.[1];
    const comp = id ? sys.components.find((c) => c.id === id) : undefined;
    if (!comp) return null;
    const bytes = await ctx.readFile(comp.file);
    if (!bytes) return null;
    const url = new URL(ctx.req.url);
    const root = url.pathname.slice(0, url.pathname.lastIndexOf("/_k/") + 1);
    const theme = url.searchParams.get("theme");
    let html = componentHtml(dec.decode(bytes), sys, comp.file, root, theme === "dark" || theme === "light" ? theme : null);
    if (ctx.preview) html = injectOverlay(html, OVERLAY_PATH);
    return ctx.send(html, "text/html; charset=utf-8");
  },
  agentNote:
    "This page is a design system: design-system.json at its root holds the tokens (colors.palettes and colors.roles with optional dark values, typography.families and typography.styles, spacing, radii, shadows, motion.durations and motion.easings, breakpoints), the components (id, title, description, an HTML preview file, optional Markdown notes) and the assets. A comment on a token names its path (color.accent, type.body, space.4) and where it is written in design-system.json; change the value there. A comment on a component names its id and preview file; edit that file (it gets tokens.css linked when shown, so style it with the var(--...) properties). Keep token names and component ids unless asked to rename them: other pages link /_k/tokens.css and use the property names, and comments are pinned to them. Do not write tokens.css or tokens.json: W-Pages derives them. The publish-page skill's kinds/design-system.md has the format.",
};
