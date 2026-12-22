/**
 * Design pages: canvas.json at the root lists boards, each an HTML file of the page drawn live at
 * its own size on an infinite canvas (format and layout in format.ts). The reference for a kind
 * with its own viewer: src/web/pages/kinds/design/ is its app viewer and public page.
 */
import type { Kind } from "../types.ts";
import { CANVAS_FILE, parseCanvas, place, type Placed } from "./format.ts";

const placed = new Map<string, Placed>();

/** The laid-out canvas of a version's files, cached by canvas.json's content. */
async function read(files: Record<string, { sha: string }>, readFile: (p: string) => Promise<Uint8Array | null>): Promise<Placed | null> {
  const entry = files[CANVAS_FILE];
  if (!entry) return null;
  const hit = placed.get(entry.sha);
  if (hit) return hit;
  const bytes = await readFile(CANVAS_FILE);
  if (!bytes) return null;
  const doc = place(parseCanvas(new TextDecoder().decode(bytes), (p) => p in files));
  if (placed.size > 200) placed.clear();
  placed.set(entry.sha, doc);
  return doc;
}

export const design: Kind = {
  id: "design",
  name: "design",
  marker: CANVAS_FILE,
  precedence: 10,
  rootFiles: "canvas.json and the board files",
  partNoun: "board",
  errors: {
    canvas_invalid: "canvas.json is not valid",
    canvas_file_missing: "a board in canvas.json names a file the page does not have",
    canvas_bad_size: "a board's w and h must be numbers from 40 to 8000",
    canvas_duplicate_board: "two boards in canvas.json have the same id",
    canvas_unknown_page: "a board in canvas.json names a canvas page that is not in pages",
  },
  validate(files) {
    parseCanvas(new TextDecoder().decode(files.get(CANVAS_FILE)!), (p) => files.has(p));
  },
  async serveRoot(ctx) {
    let doc: Placed | null = null;
    try {
      doc = await read(ctx.files, ctx.readFile);
    } catch (e) {
      console.error(`[pages] canvas of ${ctx.site.name}`, e);
    }
    if (!doc) return ctx.notice(502, "This design cannot be shown right now", "这个设计暂时显示不了");
    return ctx.page({ title: doc.title || ctx.site.name, entry: new URL("../../../../web/pages/kinds/design/public.ts", import.meta.url), data: doc });
  },
  viewData: (ctx) => read(ctx.files, ctx.readFile),
  // `/_k/board/<id>`: one board alone, its file as the browser would show it (a link that keeps working if the file is renamed).
  async serveExtra(ctx) {
    const id = /^board\/([A-Za-z0-9_-]{1,40})$/.exec(ctx.path)?.[1];
    if (!id) return null;
    const doc = await read(ctx.files, ctx.readFile).catch(() => null);
    const b = doc?.boards.find((x) => x.id === id);
    if (!b) return null;
    return new Response(null, { status: 302, headers: { location: `../../${b.file.split("/").map(encodeURIComponent).join("/")}`, "cache-control": "no-cache" } });
  },
  agentNote:
    "This page is a design: canvas.json at its root lists the boards (id, title, file, w, h, optional section and page), and each board is its own HTML file shown at that size on a canvas. Change the board files the request is about; edit canvas.json only to add, remove, resize or reorder boards, and keep board ids (comments are pinned to them). The publish-page skill's kinds/design.md has the format.",
};
