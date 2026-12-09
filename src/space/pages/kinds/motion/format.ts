/**
 * Motion pages: a page whose root has `film.json` is a short animated film. Each scene is an
 * ordinary HTML file of the page, drawn as a function of time: the player holds the clock and
 * seeks every scene to the exact moment it shows (src/kinds/motion/runtime.ts), so any time can be
 * shown again, frame for frame.
 *
 * ```json
 * {
 *   "title": "Launch day",
 *   "width": 1920, "height": 1080, "fps": 30, "background": "#0d1b2a",
 *   "scenes": [
 *     { "id": "open", "title": "Opening", "file": "scenes/open.html", "duration": 4, "transition": "fade",
 *       "captions": [{ "start": 0.5, "end": 3.5, "text": "Tuesday, 9:00" }] },
 *     { "id": "end", "title": "End card", "file": "scenes/end.html", "duration": 3 }
 *   ],
 *   "captions": [{ "start": 5, "end": 6.5, "text": "film-wide caption, in film time" }]
 * }
 * ```
 *
 * Time model: scenes follow each other; a transition into the next scene overlaps the two by its
 * duration (the next one starts that much before this one ends), so every scene always plays its
 * own 0..duration and the film is the sum of the durations minus the overlaps. Pure: the server
 * validates with it, the player (pages port and app) times with it.
 */
import { PageError } from "../../errors.ts";

export const FILM_FILE = "film.json";
export const TRANSITIONS = ["cut", "fade", "dip", "slide", "wipe"] as const;
export type TransitionType = (typeof TRANSITIONS)[number];
export type Transition = { type: TransitionType; duration: number };
export type Caption = { start: number; end: number; text: string };
export type Scene = { id: string; title: string; file: string; duration: number; transition: Transition; captions: Caption[] };
export type Film = { title: string; width: number; height: number; fps: number; background: string; poster?: number; scenes: Scene[]; captions: Caption[] };

/** A scene on the film's clock: it shows from `start` to `end` (film seconds). */
export type TimedScene = Scene & { start: number; end: number };
/** The film with its scenes placed in time; `duration` is the whole film, `poster` the frame shown before it plays. */
export type Timed = Omit<Film, "scenes" | "poster"> & { scenes: TimedScene[]; duration: number; poster: number };

export const SIZE_MIN = 160;
export const SIZE_MAX = 4096;
export const SCENE_MIN = 0.2;
export const SCENE_MAX = 600;
export const FILM_MAX = 3600;
export const MAX_SCENES = 100;
export const MAX_CAPTIONS = 600;
export const DEFAULT_TRANSITION = 0.5;
const ID = /^[A-Za-z0-9_-]{1,40}$/;
/** A CSS color without anything that could leave the declaration. */
const COLOR = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30}|(rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\([0-9a-zA-Z.,%/\s+-]{1,60}\))$/;

const bad = (detail: string) => new PageError("motion_invalid", 400, detail);
const badTime = (detail: string) => new PageError("motion_bad_time", 400, detail);
const str = (v: unknown, n: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/** Seconds kept to the millisecond. */
const ms = (v: number) => Math.round(v * 1000) / 1000;

/** A scene's file as a clean path inside the page: no leading `/`, no `..`, an HTML file. */
function sceneFile(v: unknown, id: string): string {
  if (typeof v !== "string" || !v.trim()) throw bad(`scene ${id}: file`);
  const parts = v.trim().replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter((s) => s !== "" && s !== ".");
  if (!parts.length || parts.some((s) => s === "..")) throw bad(`scene ${id}: file ${v}`);
  const path = parts.join("/");
  if (!/\.html?$/i.test(path)) throw bad(`scene ${id}: ${path} is not an HTML file`);
  if (path.startsWith("_k/")) throw bad(`scene ${id}: ${path}`);
  return path;
}

function captions(v: unknown, where: string, limit: number): Caption[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw bad(`${where}: captions is a list`);
  const out: Caption[] = [];
  for (const [i, c] of (v as unknown[]).entries()) {
    const o = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
    const text = str(o.text, 400);
    if (!text) throw bad(`${where}: caption ${i + 1} has no text`);
    if (!num(o.start) || !num(o.end) || o.start < 0 || o.end <= o.start || o.end > limit + 0.001) {
      throw badTime(`${where}: caption ${i + 1} "${text.slice(0, 30)}" runs ${String(o.start)}–${String(o.end)} s (within 0–${ms(limit)} s, end after start)`);
    }
    out.push({ start: ms(o.start), end: ms(Math.min(o.end, limit)), text });
  }
  return out.sort((a, b) => a.start - b.start);
}

function transition(v: unknown, id: string): Transition {
  if (v === undefined || v === null) return { type: "cut", duration: 0 };
  const o = (typeof v === "string" ? { type: v } : v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const type = o.type as TransitionType;
  if (!TRANSITIONS.includes(type)) throw bad(`scene ${id}: transition ${JSON.stringify(o.type ?? null)} (one of ${TRANSITIONS.join(", ")})`);
  if (type === "cut") return { type, duration: 0 };
  const d = o.duration === undefined ? DEFAULT_TRANSITION : o.duration;
  if (!num(d) || d < 0.1 || d > 3) throw badTime(`scene ${id}: transition duration ${String(o.duration)} (0.1–3 s)`);
  return { type, duration: ms(d) };
}

/** Reads and checks `film.json`; `has` says whether the page has a file. Throws a `motion_*` PageError. */
export function parseFilm(text: string, has: (path: string) => boolean): Film {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad(`not JSON: ${(e as Error).message}`.slice(0, 200));
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("not an object");
  const r = raw as Record<string, unknown>;
  const size = (v: unknown, d: number) => (v === undefined ? d : num(v) && v >= SIZE_MIN && v <= SIZE_MAX ? Math.round(v) : NaN);
  const width = size(r.width, 1920);
  const height = size(r.height, 1080);
  if (Number.isNaN(width) || Number.isNaN(height)) throw new PageError("motion_bad_size", 400, `${String(r.width)}×${String(r.height)} (${SIZE_MIN}–${SIZE_MAX})`);
  const fps = r.fps === undefined ? 30 : r.fps;
  if (!num(fps) || fps < 1 || fps > 120) throw bad(`fps ${String(r.fps)} (1–120)`);
  const background = r.background === undefined ? "#000000" : str(r.background, 80);
  if (!background || !COLOR.test(background)) throw bad(`background ${JSON.stringify(r.background)} (a CSS color such as #101820)`);
  if (!Array.isArray(r.scenes) || !r.scenes.length) throw bad("scenes: a list of at least one scene");
  if (r.scenes.length > MAX_SCENES) throw bad(`scenes: at most ${MAX_SCENES}`);
  const scenes: Scene[] = [];
  for (const [i, s] of (r.scenes as unknown[]).entries()) {
    const o = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id : "";
    if (!ID.test(id)) throw bad(`scene ${i + 1}: id ${JSON.stringify(o.id ?? null)} (letters, digits, - and _, up to 40)`);
    if (scenes.some((x) => x.id === id)) throw new PageError("motion_duplicate_scene", 400, id);
    const file = sceneFile(o.file, id);
    if (!has(file)) throw new PageError("motion_file_missing", 400, `${id}: ${file}`);
    const duration = o.duration;
    if (!num(duration) || duration < SCENE_MIN || duration > SCENE_MAX) throw badTime(`scene ${id}: duration ${String(o.duration)} (${SCENE_MIN}–${SCENE_MAX} s)`);
    scenes.push({ id, title: str(o.title, 120) ?? id, file, duration: ms(duration), transition: transition(o.transition, id), captions: captions(o.captions, `scene ${id}`, duration) });
  }
  // The last scene has nothing to go into.
  scenes[scenes.length - 1]!.transition = { type: "cut", duration: 0 };
  // A transition overlaps two scenes: a scene must hold its way in and its way out.
  for (const [i, s] of scenes.entries()) {
    const inn = i > 0 ? scenes[i - 1]!.transition.duration : 0;
    if (inn + s.transition.duration > s.duration + 0.0005) throw badTime(`scene ${s.id}: its transitions (${ms(inn + s.transition.duration)} s) are longer than the scene (${s.duration} s)`);
  }
  const total = scenes.reduce((sum, s) => sum + s.duration - s.transition.duration, 0);
  if (total > FILM_MAX) throw badTime(`the film runs ${ms(total)} s (at most ${FILM_MAX})`);
  const film: Film = {
    title: str(r.title, 200) ?? "", width, height, fps: Math.round(fps), background, scenes,
    captions: [],
  };
  film.captions = captions(r.captions, "film", total);
  if (r.poster !== undefined) {
    if (!num(r.poster) || r.poster < 0 || r.poster > total) throw badTime(`poster ${String(r.poster)} (0–${ms(total)} s)`);
    film.poster = ms(r.poster);
  }
  const caps = film.captions.length + scenes.reduce((n, s) => n + s.captions.length, 0);
  if (caps > MAX_CAPTIONS) throw bad(`captions: at most ${MAX_CAPTIONS}`);
  return film;
}

/** The film on its clock: each scene's start and end, the whole length and the poster frame. */
export function timeline(f: Film): Timed {
  let at = 0;
  const scenes: TimedScene[] = f.scenes.map((s) => {
    const start = ms(at);
    at = start + s.duration - s.transition.duration;
    return { ...s, start, end: ms(start + s.duration) };
  });
  const duration = scenes[scenes.length - 1]!.end;
  const first = scenes[0]!;
  const { poster, ...rest } = f;
  return { ...rest, scenes, duration, poster: poster ?? ms(Math.min(first.duration - first.transition.duration, first.duration / 2)) };
}

/** The scene the playhead is in at film time `t`: the last one started (during a transition, the incoming one). */
export function sceneAt(f: Timed, t: number): TimedScene {
  let hit = f.scenes[0]!;
  for (const s of f.scenes) if (s.start <= t + 1e-9) hit = s;
  return hit;
}

/** The scenes on screen at film time `t` (two during a transition), in order. */
export function scenesAt(f: Timed, t: number): TimedScene[] {
  const end = t >= f.duration;
  return f.scenes.filter((s, i) => s.start <= t + 1e-9 && (t < s.end - 1e-9 || (end && i === f.scenes.length - 1)));
}

/** The captions shown at film time `t`: the film's own and those of the scenes on screen. */
export function captionsAt(f: Timed, t: number): string[] {
  const out = f.captions.filter((c) => c.start <= t && t < c.end).map((c) => c.text);
  for (const s of scenesAt(f, t)) {
    const local = t - s.start;
    for (const c of s.captions) if (c.start <= local && local < c.end) out.push(c.text);
  }
  return out;
}

/**
 * How a scene is drawn at film time `t` during the transition into the next one: its opacity,
 * its shift (fractions of the frame's width) and how much of it is clipped from the right, plus
 * the same for the incoming scene. `p` is the progress through the transition (0..1).
 */
export type Look = { opacity: number; x: number; clipRight: number };
export function transitionLook(type: TransitionType, p: number): { out: Look; in: Look } {
  const q = Math.min(1, Math.max(0, p));
  const e = q < 0.5 ? 2 * q * q : 1 - (-2 * q + 2) ** 2 / 2;
  const still: Look = { opacity: 1, x: 0, clipRight: 0 };
  switch (type) {
    case "fade":
      return { out: still, in: { opacity: q, x: 0, clipRight: 0 } };
    case "dip":
      return { out: { opacity: Math.max(0, 1 - 2 * q), x: 0, clipRight: 0 }, in: { opacity: Math.max(0, 2 * q - 1), x: 0, clipRight: 0 } };
    case "slide":
      return { out: { opacity: 1, x: -e, clipRight: 0 }, in: { opacity: 1, x: 1 - e, clipRight: 0 } };
    case "wipe":
      return { out: still, in: { opacity: 1, x: 0, clipRight: 1 - e } };
    default:
      return { out: still, in: still };
  }
}

/** `0:12.4`, or `1:02:03.0` past an hour. */
export function clock(t: number, digits = 1): string {
  const f = 10 ** digits;
  const s = Math.round(Math.max(0, t) * f) / f;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = (s % 60).toFixed(digits).padStart(digits ? 3 + digits : 2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}
