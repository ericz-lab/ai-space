/**
 * Slide decks: a page whose root has `deck.json` shows a deck instead of an index.html. Each slide
 * is one ordinary HTML file of the page, drawn at the deck's fixed size and scaled to fit.
 *
 * ```json
 * {
 *   "title": "Q3 review",
 *   "size": "16:9",
 *   "slides": [
 *     { "id": "cover", "title": "Q3 review", "file": "slides/cover.html", "notes": "Welcome everyone." },
 *     { "id": "revenue", "title": "Revenue", "section": "Numbers" }
 *   ]
 * }
 * ```
 *
 * Only `slides` is required, and of each slide only `id`; `file` defaults to `slides/<id>.html`,
 * `title` to the id. `size` is "16:9" (1920×1080, the default) or "4:3" (1440×1080). Builds are
 * written in the slide's HTML (`data-step="1"`, `"2"`, ...), not here. Pure: the server validates
 * with it and the viewers (pages port and app) read its result.
 */
import { PageError } from "../../errors.ts";

export type Slide = { id: string; title: string; file: string; notes?: string; section?: string };
export type Deck = { title: string; size: "16:9" | "4:3"; w: number; h: number; slides: Slide[] };

export const DECK_FILE = "deck.json";
export const MAX_SLIDES = 500;
export const MAX_NOTES = 8000;
export const SIZES = { "16:9": { w: 1920, h: 1080 }, "4:3": { w: 1440, h: 1080 } } as const;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

const bad = (detail: string) => new PageError("slides_invalid", 400, detail);
const str = (v: unknown, n: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);

/** A slide's file as a clean path inside the page: no leading `/`, no `..`, an HTML file. */
function slideFile(v: unknown, id: string): string {
  if (v === undefined) return `slides/${id}.html`;
  if (typeof v !== "string" || !v.trim()) throw bad(`slide ${id}: file`);
  const parts = v.trim().replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter((s) => s !== "" && s !== ".");
  if (!parts.length || parts.some((s) => s === "..")) throw bad(`slide ${id}: file ${v}`);
  const path = parts.join("/");
  if (!/\.html?$/i.test(path)) throw bad(`slide ${id}: ${path} is not an HTML file`);
  return path;
}

/** Reads and checks `deck.json`; `has` says whether the page has a file. Throws a `slides_*` PageError. */
export function parseDeck(text: string, has: (path: string) => boolean): Deck {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad(`not JSON: ${(e as Error).message}`.slice(0, 200));
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("not an object");
  const r = raw as Record<string, unknown>;
  let size: Deck["size"] = "16:9";
  if (r.size !== undefined) {
    const s = typeof r.size === "string" ? r.size.trim().replace(/\s/g, "") : "";
    if (s === "4:3" || s === "1440x1080" || s === "1440×1080") size = "4:3";
    else if (!(s === "16:9" || s === "1920x1080" || s === "1920×1080")) throw new PageError("slides_bad_size", 400, String(r.size));
  }
  if (!Array.isArray(r.slides) || !r.slides.length) throw bad("slides: a list of at least one slide");
  if (r.slides.length > MAX_SLIDES) throw bad(`slides: at most ${MAX_SLIDES}`);
  const slides: Slide[] = [];
  for (const [i, x] of (r.slides as unknown[]).entries()) {
    // A bare string is a slide id with every default.
    const o = (typeof x === "string" ? { id: x } : x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id : "";
    if (!ID.test(id)) throw bad(`slide ${i + 1}: id ${JSON.stringify(o.id ?? null)} (letters, digits, - and _, up to 64)`);
    if (slides.some((s) => s.id === id)) throw new PageError("slides_duplicate_id", 400, id);
    const file = slideFile(o.file, id);
    if (!has(file)) throw new PageError("slides_file_missing", 400, `${id}: ${file}`);
    if (o.notes !== undefined && typeof o.notes !== "string") throw bad(`slide ${id}: notes must be text`);
    const slide: Slide = { id, title: str(o.title, 160) ?? id, file };
    const notes = typeof o.notes === "string" ? o.notes.trim() : "";
    if (notes) slide.notes = notes.slice(0, MAX_NOTES);
    const section = str(o.section, 120);
    if (section) slide.section = section;
    slides.push(slide);
  }
  return { title: str(r.title, 200) ?? "", size, ...SIZES[size], slides };
}

/** Sections in order of first appearance, each with its slides; slides before any section go under "". */
export function sections(d: Deck): { name: string; slides: Slide[] }[] {
  const out: { name: string; slides: Slide[] }[] = [];
  let last: string | undefined;
  for (const s of d.slides) {
    const name = s.section ?? last ?? "";
    if (!out.length || out[out.length - 1]!.name !== name) out.push({ name, slides: [] });
    out[out.length - 1]!.slides.push(s);
    last = name;
  }
  return out;
}
