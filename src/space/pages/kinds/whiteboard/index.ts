/**
 * Whiteboard pages: board.json at the root holds notes, text, shapes, frames, connectors, images
 * and pen strokes (format.ts), laid out by layout.ts and drawn as SVG by svg.ts on an infinite
 * board. The pages port shows it at the root and exports it at `_k/board.svg` (`_k/board-dark.svg`).
 */
import type { Kind, RootContext } from "../types.ts";
import { BOARD_FILE, imageFiles, imageSize, parseBoard } from "./format.ts";
import { type Placed, place } from "./layout.ts";
import { renderSvg } from "./svg.ts";

type Files = Record<string, { sha: string }>;
type Read = (p: string) => Promise<Uint8Array | null>;

const placed = new Map<string, Placed>();

/** The laid-out board of a version's files, cached by board.json's content and its images'. */
export async function readBoard(files: Files, readFile: Read): Promise<Placed | null> {
  const entry = files[BOARD_FILE];
  if (!entry) return null;
  const bytes = await readFile(BOARD_FILE);
  if (!bytes) return null;
  const board = parseBoard(new TextDecoder().decode(bytes), (p) => p in files);
  const images = imageFiles(board);
  const key = [entry.sha, ...images.map((f) => files[f]?.sha ?? "")].join(":");
  const hit = placed.get(key);
  if (hit) return hit;
  const sizes = new Map<string, { w: number; h: number } | null>();
  for (const f of images) {
    const b = await readFile(f);
    sizes.set(f, b ? imageSize(b) : null);
  }
  const doc = place(board, (f) => sizes.get(f) ?? null);
  if (placed.size > 200) placed.clear();
  placed.set(key, doc);
  return doc;
}

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", avif: "image/avif" };
/** Pictures go into an export as data, up to this much in all; past it they link to their files. */
const INLINE_MAX = 8 * 1024 * 1024;

/** The whole board as one SVG file, its pictures inside it. */
export async function exportSvg(doc: Placed, readFile: Read, theme: "light" | "dark"): Promise<string> {
  const data = new Map<string, string>();
  let total = 0;
  for (const it of doc.items) {
    if (it.type !== "image" || data.has(it.file)) continue;
    const b = await readFile(it.file);
    const ext = it.file.split(".").pop()!.toLowerCase();
    if (b && total + b.length <= INLINE_MAX) {
      total += b.length;
      data.set(it.file, `data:${MIME[ext] ?? "application/octet-stream"};base64,${Buffer.from(b).toString("base64")}`);
    }
  }
  const rel = (f: string) => `../${f.split("/").map(encodeURIComponent).join("/")}`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n${renderSvg(doc, { paint: theme, standalone: true, src: (f) => data.get(f) ?? rel(f) })}\n`;
}

async function load(ctx: RootContext): Promise<Placed | null> {
  try {
    return await readBoard(ctx.files, ctx.readFile);
  } catch (e) {
    console.error(`[pages] board of ${ctx.site.name}`, e);
    return null;
  }
}

export const whiteboard: Kind = {
  id: "whiteboard",
  name: "whiteboard",
  marker: BOARD_FILE,
  precedence: 60,
  rootFiles: "board.json (and any image files it names)",
  partNoun: "board",
  errors: {
    whiteboard_invalid: "board.json is not valid",
    whiteboard_duplicate_id: "two items in board.json have the same id",
    whiteboard_unknown_item: "a connector in board.json names an item that is not on the board",
    whiteboard_file_missing: "an image in board.json names a file the page does not have",
  },
  validate(files) {
    parseBoard(new TextDecoder().decode(files.get(BOARD_FILE)!), (p) => files.has(p));
  },
  editable: true,
  names: (files) => imageFiles(parseBoard(new TextDecoder().decode(files.get(BOARD_FILE)!), () => true)),
  title: (files) => parseBoard(new TextDecoder().decode(files.get(BOARD_FILE)!), () => true).title,
  async serveRoot(ctx) {
    const doc = await load(ctx);
    if (!doc) return ctx.notice(502, "This whiteboard cannot be shown right now", "这块白板暂时显示不了");
    return ctx.page({ title: doc.title || ctx.site.name, entry: new URL("../../../../web/pages/kinds/whiteboard/public.ts", import.meta.url), data: doc });
  },
  // `rev`: the board.json this was drawn from, which an edit names as its base (Store.edit).
  viewData: async ({ files, readFile }) => {
    const doc = await readBoard(files, readFile);
    return doc && { ...doc, rev: files[BOARD_FILE]!.sha };
  },
  // `/_k/board.svg` and `/_k/board-dark.svg`: the whole board as one picture.
  async serveExtra(ctx) {
    const m = /^board(-dark)?\.svg$/.exec(ctx.path);
    if (!m) return null;
    const doc = await load(ctx);
    if (!doc) return null;
    const name = (doc.title || ctx.site.name).replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "board";
    return ctx.send(await exportSvg(doc, ctx.readFile, m[1] ? "dark" : "light"), "image/svg+xml; charset=utf-8", {
      "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(`${name}.svg`)}`,
    });
  },
  agentNote:
    "This page is a whiteboard: board.json at its root lists the items (note, text, shape, frame, group, connector, image, stroke), each with an id. Frames and groups hold items and lay them out (layout grid, row, column or flow); items without x/y are placed automatically. Edit board.json: change the items the request is about, keep every id that stays (comments are pinned to ids), give new items new ids, and prefer layouts over hand-written coordinates. The publish-page skill's kinds/whiteboard.md has the format.",
};
