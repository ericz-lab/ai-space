/**
 * Design pages: a page whose root has `canvas.json` shows an infinite canvas of boards instead of
 * an index.html. Each board is one ordinary HTML file of the page, drawn live at a fixed size.
 *
 * ```json
 * {
 *   "title": "Checkout",
 *   "pages": [{ "id": "flow", "name": "Flow" }, { "id": "parts", "name": "Parts" }],
 *   "boards": [
 *     { "id": "cart", "title": "Cart", "file": "cart.html", "w": 390, "h": 844, "section": "Mobile", "page": "flow" },
 *     { "id": "card", "file": "parts/card.html", "w": 360, "h": 220, "page": "parts", "x": 0, "y": 0 }
 *   ]
 * }
 * ```
 *
 * Only `boards` is required, and of each board `id`, `file`, `w` and `h`. Without `x`/`y` the
 * canvas lays boards out itself: per canvas page, by section in the order sections first appear,
 * left to right in rows that wrap. Pure: the server validates with it and the canvas (both the
 * pages port and the app's viewer) lays out with it.
 */
import { PageError } from "../../errors.ts";

export type CanvasPage = { id: string; name: string };
export type CanvasBoard = { id: string; title: string; file: string; w: number; h: number; page: string; section?: string; x?: number; y?: number };
export type Canvas = { title: string; pages: CanvasPage[]; boards: CanvasBoard[] };

export type PlacedBoard = CanvasBoard & { x: number; y: number };
/** A section's heading on the canvas, above its first row; `w` is the section's width. */
export type Heading = { page: string; text: string; x: number; y: number; w: number };
export type Placed = { title: string; pages: CanvasPage[]; boards: PlacedBoard[]; headings: Heading[] };

export const CANVAS_FILE = "canvas.json";
export const BOARD_MIN = 40;
export const BOARD_MAX = 8000;
export const MAX_BOARDS = 300;
const ID = /^[A-Za-z0-9_-]{1,40}$/;

/** Space between boards in a row, between rows, between sections, and kept above a row for its heading. */
export const GAP_X = 80;
export const GAP_Y = 120;
export const SECTION_GAP = 200;
export const HEADING_H = 150;
/** A row wraps past this width (or the widest board, when that is wider). */
export const ROW_MAX = 2800;

const bad = (detail: string) => new PageError("canvas_invalid", 400, detail);
const str = (v: unknown, n: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);

/** A board's file as a clean path inside the page: no leading `/`, no `..`, an HTML file. */
function boardFile(v: unknown, id: string): string {
  if (typeof v !== "string" || !v.trim()) throw bad(`board ${id}: file`);
  const parts = v.trim().replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter((s) => s !== "" && s !== ".");
  if (!parts.length || parts.some((s) => s === "..")) throw bad(`board ${id}: file ${v}`);
  const path = parts.join("/");
  if (!/\.html?$/i.test(path)) throw bad(`board ${id}: ${path} is not an HTML file`);
  return path;
}

/** Reads and checks `canvas.json`; `has` says whether the page has a file. Throws a `canvas_*` PageError. */
export function parseCanvas(text: string, has: (path: string) => boolean): Canvas {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad(`not JSON: ${(e as Error).message}`.slice(0, 200));
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("not an object");
  const r = raw as Record<string, unknown>;
  const pages: CanvasPage[] = [];
  if (r.pages !== undefined) {
    if (!Array.isArray(r.pages) || r.pages.length > 40) throw bad("pages: a list of at most 40");
    for (const p of r.pages as unknown[]) {
      const o = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
      const id = typeof o.id === "string" ? o.id : "";
      if (!ID.test(id)) throw bad(`page id ${JSON.stringify(o.id ?? null)}`);
      if (pages.some((x) => x.id === id)) throw bad(`page ${id} twice`);
      pages.push({ id, name: str(o.name, 80) ?? id });
    }
  }
  if (!pages.length) pages.push({ id: "main", name: "" });
  if (!Array.isArray(r.boards) || !r.boards.length) throw bad("boards: a list of at least one board");
  if (r.boards.length > MAX_BOARDS) throw bad(`boards: at most ${MAX_BOARDS}`);
  const boards: CanvasBoard[] = [];
  for (const [i, b] of (r.boards as unknown[]).entries()) {
    const o = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id : "";
    if (!ID.test(id)) throw bad(`board ${i + 1}: id ${JSON.stringify(o.id ?? null)} (letters, digits, - and _, up to 40)`);
    if (boards.some((x) => x.id === id)) throw new PageError("canvas_duplicate_board", 400, id);
    const file = boardFile(o.file, id);
    if (!has(file)) throw new PageError("canvas_file_missing", 400, `${id}: ${file}`);
    const size = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= BOARD_MIN && v <= BOARD_MAX;
    if (!size(o.w) || !size(o.h)) throw new PageError("canvas_bad_size", 400, `${id}: ${String(o.w)}×${String(o.h)} (${BOARD_MIN}–${BOARD_MAX})`);
    const page = o.page === undefined ? pages[0]!.id : String(o.page);
    if (!pages.some((p) => p.id === page)) throw new PageError("canvas_unknown_page", 400, `${id}: ${page}`);
    const board: CanvasBoard = { id, title: str(o.title, 120) ?? id, file, w: Math.round(o.w as number), h: Math.round(o.h as number), page };
    const section = str(o.section, 120);
    if (section) board.section = section;
    const hasX = o.x !== undefined;
    const hasY = o.y !== undefined;
    if (hasX || hasY) {
      const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e6;
      if (!num(o.x) || !num(o.y)) throw bad(`board ${id}: x and y go together, as numbers`);
      board.x = Math.round(o.x as number);
      board.y = Math.round(o.y as number);
    }
    boards.push(board);
  }
  return { title: str(r.title, 200) ?? "", pages, boards };
}

/** Where every board goes: given places stay; the rest flow by section in rows below them. */
export function place(c: Canvas): Placed {
  const boards: PlacedBoard[] = [];
  const headings: Heading[] = [];
  const at = new Map<string, PlacedBoard>();
  for (const page of c.pages) {
    const mine = c.boards.filter((b) => b.page === page.id);
    const fixed = mine.filter((b) => b.x !== undefined);
    for (const b of fixed) at.set(b.id, { ...b, x: b.x!, y: b.y! });
    let y = fixed.length ? Math.max(...fixed.map((b) => b.y! + b.h)) + SECTION_GAP : 0;
    const x0 = fixed.length ? Math.min(...fixed.map((b) => b.x!)) : 0;
    const groups = new Map<string, CanvasBoard[]>();
    for (const b of mine) if (b.x === undefined) groups.set(b.section ?? "", [...(groups.get(b.section ?? "") ?? []), b]);
    for (const [section, list] of groups) {
      const limit = Math.max(ROW_MAX, ...list.map((b) => b.w));
      const heading: Heading | null = section ? { page: page.id, text: section, x: x0, y, w: 0 } : null;
      if (heading) {
        headings.push(heading);
        y += HEADING_H;
      }
      let x = x0;
      let rowH = 0;
      let width = 0;
      for (const b of list) {
        if (x > x0 && x - x0 + b.w > limit) {
          y += rowH + GAP_Y;
          x = x0;
          rowH = 0;
        }
        at.set(b.id, { ...b, x, y });
        width = Math.max(width, x - x0 + b.w);
        x += b.w + GAP_X;
        rowH = Math.max(rowH, b.h);
      }
      if (heading) heading.w = width;
      y += rowH + SECTION_GAP;
    }
  }
  for (const b of c.boards) boards.push(at.get(b.id)!);
  return { title: c.title, pages: c.pages, boards, headings };
}

/** The box around a canvas page's boards and headings. */
export function bounds(p: Placed, page: string, only?: (b: PlacedBoard) => boolean): { x: number; y: number; w: number; h: number } | null {
  const bs = p.boards.filter((b) => b.page === page && (!only || only(b)));
  const hs = only ? [] : p.headings.filter((h) => h.page === page);
  if (!bs.length && !hs.length) return null;
  const xs = [...bs.map((b) => b.x), ...hs.map((h) => h.x)];
  const ys = [...bs.map((b) => b.y), ...hs.map((h) => h.y)];
  const x2 = [...bs.map((b) => b.x + b.w), ...hs.map((h) => h.x + h.w)];
  const y2 = [...bs.map((b) => b.y + b.h), ...hs.map((h) => h.y + 60)];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...x2) - x, h: Math.max(...y2) - y };
}
