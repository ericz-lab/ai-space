/**
 * Slide decks: deck.json at the root lists the slides in order, and each slide is its own HTML
 * file drawn at the deck's fixed size (format in format.ts). src/web/pages/kinds/slides/ is its app viewer
 * and public page: stage, filmstrip, overview, notes, present mode and print.
 */
import type { Kind } from "../types.ts";
import { DECK_FILE, parseDeck, type Deck } from "./format.ts";

const cache = new Map<string, Deck>();

/** The deck of a version's files, cached by deck.json's content and the file list it was checked against. */
async function read(files: Record<string, { sha: string }>, readFile: (p: string) => Promise<Uint8Array | null>): Promise<Deck | null> {
  const entry = files[DECK_FILE];
  if (!entry) return null;
  const key = `${entry.sha}:${Object.keys(files).length}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const bytes = await readFile(DECK_FILE);
  if (!bytes) return null;
  const deck = parseDeck(new TextDecoder().decode(bytes), (p) => p in files);
  if (cache.size > 200) cache.clear();
  cache.set(key, deck);
  return deck;
}

export const slides: Kind = {
  id: "slides",
  name: "slide deck",
  marker: DECK_FILE,
  precedence: 20,
  rootFiles: "deck.json and the slide files",
  partNoun: "slide",
  errors: {
    slides_invalid: "deck.json is not valid",
    slides_file_missing: "a slide in deck.json names a file the page does not have",
    slides_duplicate_id: "two slides in deck.json have the same id",
    slides_bad_size: 'deck.json size must be "16:9" or "4:3"',
  },
  validate(files) {
    parseDeck(new TextDecoder().decode(files.get(DECK_FILE)!), (p) => files.has(p));
  },
  async serveRoot(ctx) {
    let deck: Deck | null = null;
    try {
      deck = await read(ctx.files, ctx.readFile);
    } catch (e) {
      console.error(`[pages] deck of ${ctx.site.name}`, e);
    }
    if (!deck) return ctx.notice(502, "This deck cannot be shown right now", "这份幻灯片暂时显示不了");
    return ctx.page({ title: deck.title || ctx.site.name, entry: new URL("../../../../web/pages/kinds/slides/public.ts", import.meta.url), data: deck });
  },
  viewData: (ctx) => read(ctx.files, ctx.readFile),
  // `/_k/slide/<id>`: one slide alone, its file as the browser would show it (a link that keeps working if the file is renamed).
  async serveExtra(ctx) {
    const id = /^slide\/([A-Za-z0-9_-]{1,64})$/.exec(ctx.path)?.[1];
    if (!id) return null;
    const deck = await read(ctx.files, ctx.readFile).catch(() => null);
    const s = deck?.slides.find((x) => x.id === id);
    if (!s) return null;
    return new Response(null, { status: 302, headers: { location: `../../${s.file.split("/").map(encodeURIComponent).join("/")}`, "cache-control": "no-cache" } });
  },
  agentNote:
    'This page is a slide deck: deck.json at its root lists the slides in order (id, title, file, optional notes and section; size "16:9" = 1920×1080 or "4:3" = 1440×1080), and each slide is its own complete HTML file drawn at exactly that size (shared styles in a CSS file the slides link relatively). Change the slide files the request is about; edit deck.json only to add, remove, reorder or retitle slides or to change speaker notes, and keep slide ids (comments are pinned to them). Elements with data-step="1", "2", ... appear one click at a time when presenting. The publish-page skill\'s kinds/slides.md has the format.',
};
