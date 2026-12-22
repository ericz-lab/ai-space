/**
 * Motion pages: film.json at the root lists the scenes of a short animated film, each an HTML file
 * of the page drawn as a function of time (format in format.ts, the clock in runtime.ts). The pages
 * port answers the page's root with the player (src/web/pages/kinds/motion/public.ts) and each scene alone,
 * on the film's clock, at `_k/scene/<id>`; the app's viewer is src/web/pages/kinds/motion/index.ts.
 */
import { injectOverlay, OVERLAY_PATH } from "../../overlay.ts";
import type { Kind } from "../types.ts";
import { FILM_FILE, parseFilm, timeline, type Timed } from "./format.ts";
import { sceneHtml } from "./runtime.ts";

const timed = new Map<string, Timed>();

/** The film of a version's files on its clock, cached by film.json's content. */
async function read(files: Record<string, { sha: string }>, readFile: (p: string) => Promise<Uint8Array | null>): Promise<Timed | null> {
  const entry = files[FILM_FILE];
  if (!entry) return null;
  const hit = timed.get(entry.sha);
  if (hit) return hit;
  const bytes = await readFile(FILM_FILE);
  if (!bytes) return null;
  const film = timeline(parseFilm(new TextDecoder().decode(bytes), (p) => p in files));
  if (timed.size > 200) timed.clear();
  timed.set(entry.sha, film);
  return film;
}

export const motion: Kind = {
  id: "motion",
  name: "motion film",
  marker: FILM_FILE,
  precedence: 80,
  rootFiles: "film.json and the scene files",
  partNoun: "scene",
  errors: {
    motion_invalid: "film.json is not valid",
    motion_file_missing: "a scene in film.json names a file the page does not have",
    motion_bad_size: "the film's width and height must be numbers from 160 to 4096",
    motion_bad_time: "a duration, transition or caption time in film.json is out of range",
    motion_duplicate_scene: "two scenes in film.json have the same id",
  },
  validate(files) {
    parseFilm(new TextDecoder().decode(files.get(FILM_FILE)!), (p) => files.has(p));
  },
  async serveRoot(ctx) {
    let film: Timed | null = null;
    try {
      film = await read(ctx.files, ctx.readFile);
    } catch (e) {
      console.error(`[pages] film of ${ctx.site.name}`, e);
    }
    if (!film) return ctx.notice(502, "This film cannot be shown right now", "这部短片暂时显示不了");
    // In the app's preview the root is only a home card's thumbnail: the poster frame, no controls.
    return ctx.page({ title: film.title || ctx.site.name, entry: new URL("../../../../web/pages/kinds/motion/public.ts", import.meta.url), data: { film, still: ctx.preview } });
  },
  viewData: (ctx) => read(ctx.files, ctx.readFile),
  // `/_k/scene/<id>`: one scene on the film's clock (alone it loops; `#t=2.5` holds a moment; the player adds `?player`).
  async serveExtra(ctx) {
    const id = /^scene\/([A-Za-z0-9_-]{1,40})$/.exec(ctx.path)?.[1];
    if (!id) return null;
    const film = await read(ctx.files, ctx.readFile).catch(() => null);
    const scene = film?.scenes.find((s) => s.id === id);
    if (!scene) return null;
    const bytes = await ctx.readFile(scene.file);
    if (!bytes) return ctx.notice(502, "This scene cannot be shown right now", "这个场景暂时显示不了");
    const html = sceneHtml(new TextDecoder().decode(bytes), scene.file, { ...scene, width: film!.width, height: film!.height }, ctx.preview ? (h) => injectOverlay(h, OVERLAY_PATH) : undefined);
    return ctx.send(html, "text/html; charset=utf-8");
  },
  agentNote:
    "This page is a motion film: film.json at its root lists the scenes in order (id, title, file, duration in seconds, optional transition into the next and captions), and each scene is its own HTML file drawn as a function of time: CSS animations timed from the scene's start (the player pauses and seeks them), `--t`/`--p` on <html>, or `film.on((t, duration) => ...)` for hand-drawn work; never timers, requestAnimationFrame, Date or Math.random. A comment names a scene and a moment in it (seconds into the scene and into the film), sometimes an element or a point of the frame at that moment: change that scene's file around that moment; edit film.json only to retime, add, remove or reorder scenes, and keep scene ids (comments are pinned to them). The publish-page skill's kinds/motion.md has the format.",
};
