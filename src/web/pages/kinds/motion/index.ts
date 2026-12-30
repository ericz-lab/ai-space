/**
 * The motion kind in the app's viewer: the film player (player.ts) with comments on moments. A
 * comment is on a moment of a scene (an item anchor: key `<scene>@<seconds>`, plus the element or
 * the point of the frame that was clicked at that moment) or on a whole scene (a part). Its pin
 * shows while the playhead is at that moment (or in that scene) and a dot marks it on the
 * timeline; opening the thread from the list seeks there. On a new version the moment is found by
 * scene id and time; when the scene got shorter, at the nearest time in it; the element by the
 * overlay (selector, then tag and text). A scene that is gone docks the pin as detached.
 */
import { copyText } from "../../../copy-text.ts";
import { clock, type Timed, type TimedScene } from "../../../../space/pages/kinds/motion/format.ts";
import { hoverAt, pickAt } from "../../shared/cover.ts";
import type { Chip, Rect } from "../../types.ts";
import type { Tracked, WebKind } from "../types.ts";
import { Player } from "./player.ts";
import { STRINGS } from "./strings.ts";

const ICON_FILM = '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M10 9.2v5.6l4.8-2.8z"/>';
/** A moment's pin shows while the playhead is this close to it (seconds). */
const NEAR = 0.5;

type Moment = { scene: string; t: number; film?: number; selector?: string; tag?: string; text?: string; box?: Rect };

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const r2 = (v: number) => Math.round(v * 100) / 100;

/** The moment an anchor is on, from its data (key as a fallback). */
export function momentOf(a: Chip): Moment | null {
  const d = (a.data ?? {}) as Record<string, unknown>;
  let scene = typeof d.scene === "string" ? d.scene : a.part;
  let t = typeof d.t === "number" ? d.t : undefined;
  if ((!scene || t === undefined) && a.key) {
    const m = /^([A-Za-z0-9_-]{1,40})@(\d+(?:\.\d+)?)/.exec(a.key);
    if (m) {
      scene ??= m[1];
      t ??= Number(m[2]);
    }
  }
  if (!scene || t === undefined) return null;
  const out: Moment = { scene, t };
  if (typeof d.selector === "string" && d.selector) out.selector = d.selector;
  if (typeof d.tag === "string") out.tag = d.tag;
  if (typeof d.text === "string") out.text = d.text;
  const b = d.box as Rect | undefined;
  if (b && [b.x, b.y, b.w, b.h].every((v) => typeof v === "number")) out.box = b;
  return out;
}

/** The time a moment shows on this version: its own, or the nearest the scene still has. */
export function placeMoment(film: Timed, m: Moment): { s: TimedScene; t: number } | null {
  const s = film.scenes.find((x) => x.id === m.scene);
  return s ? { s, t: Math.min(Math.max(0, m.t), s.duration) } : null;
}

export const motion: WebKind = {
  id: "motion",
  marker: "film.json",
  tag: "motion.tag",
  icon: ICON_FILM,
  strings: STRINGS,
  mount(ctx) {
    const film = ctx.data as Timed;
    const kept = (ctx.previous ?? {}) as { t?: number; loop?: boolean; captions?: boolean; speed?: number };
    let commenting = false;
    let accent = "";
    let list: Tracked[] = [];
    /** Where the overlay of each scene's frame found the tracked elements (scene px), by tracked key. */
    const found = new Map<string, Record<string, Rect | null>>();
    let shownSig = "";
    /** The player is built (its first draw reports frames before the constant is set). */
    let built = false;
    const w = (k: string, vars?: Record<string, string | number>) => ctx.t(`motion.${k}`, vars);

    /** What a scene's overlay should watch: the tracked elements in that scene. */
    const tracking = (scene: string) =>
      list.flatMap(({ key, anchor }) => {
        if (anchor.kind !== "item") return [];
        const m = momentOf(anchor);
        return m && m.scene === scene && m.selector ? [{ key, selector: m.selector, ...(m.tag && m.text ? { tag: m.tag, text: m.text } : {}) }] : [];
      });
    const tell = (scene: string, win: Window | null) => {
      win?.postMessage({ wpages: 1, type: "mode", on: commenting, accent }, "*");
      win?.postMessage({ wpages: 1, type: "track", anchors: tracking(scene) }, "*");
    };
    const tellAll = () => {
      for (const l of player.loaded()) tell(l.s.id, l.win);
    };

    /** A pick in a scene's frame at the playhead: an item anchor on that moment. */
    const pickMoment = (s: TimedScene, m: Record<string, unknown>) => {
      const t = r2(player.local(s));
      const filmT = r2(s.start + t);
      const point = m.type === "pickNone";
      const fx = (v: unknown, size: number) => Math.min(1, Math.max(0, Math.round(((v as number) / size) * 1000) / 1000));
      const data: Record<string, unknown> = { scene: s.id, t, film: filmT };
      let label: string;
      let what: string;
      let x: number | undefined;
      let y: number | undefined;
      if (point) {
        if (typeof m.x !== "number" || typeof m.y !== "number") return;
        x = fx(m.x, film.width);
        y = fx(m.y, film.height);
        label = w("at", { time: `+${t.toFixed(1)} s`, what: w("point") });
        what = `the point at x ${Math.round(x * 100)}%, y ${Math.round(y * 100)}% of the frame (no element there)`;
      } else {
        if (typeof m.selector !== "string") return;
        const tag = typeof m.tag === "string" ? m.tag : "element";
        const text = typeof m.text === "string" ? m.text : "";
        data.selector = cut(m.selector, 300);
        data.tag = tag;
        if (text) data.text = cut(text, 200);
        const rect = m.rect as Rect | undefined;
        if (rect) data.box = rect;
        if (typeof m.x === "number" && typeof m.y === "number") {
          x = m.x;
          y = m.y;
        }
        label = w("at", { time: `+${t.toFixed(1)} s`, what: `<${tag}>${text ? ` ${cut(text, 24)}` : ""}` });
        const html = typeof m.html === "string" ? m.html : "";
        what = `the element \`${cut(m.selector, 300)}\` (<${tag}>${text ? ` "${cut(text, 120)}"` : ""}) as it is at that moment${html ? `: ${cut(html, 700)}` : ""}`;
      }
      const detail = `At ${t.toFixed(2)} s into the scene "${s.title}" (id \`${s.id}\`, file ${s.file}, ${s.duration} s long), ${filmT.toFixed(2)} s into the film (${clock(filmT, 2)}): ${what}.`;
      const key = `${s.id}@${t.toFixed(2)}${point ? ` ${x},${y}` : ` ${cut(m.selector as string, 240)}`}`;
      const c: Chip = { kind: "item", path: `/${s.file}`, selector: "", part: s.id, partTitle: s.title, key, label, detail, data };
      if (x !== undefined && y !== undefined) {
        c.x = x;
        c.y = y;
      }
      ctx.events.pick(c);
    };

    /** Each tracked anchor's place now (stage px), or undefined while the playhead is elsewhere; null when this version has no such scene. */
    const where = (a: Chip, key: string): Rect | null | undefined => {
      if (a.kind === "part") {
        const s = a.part ? player.scene(a.part) : undefined;
        if (!s) return null;
        return player.showing(s.id) ? player.frameRect() : undefined;
      }
      if (a.kind !== "item") return null;
      const m = momentOf(a);
      const p = m && placeMoment(film, m);
      if (!m || !p) return null;
      if (!player.showing(p.s.id) || Math.abs(player.local(p.s) - p.t) > NEAR) return undefined;
      if (!m.selector) {
        // A point in the frame (no element there): marked where it was clicked, not the whole frame outlined.
        const f = player.frameRect();
        return a.x !== undefined && a.y !== undefined ? { x: f.x + f.w * a.x, y: f.y + f.h * a.y, w: 0, h: 0 } : f;
      }
      const r = found.get(p.s.id)?.[key];
      const box = r ?? m.box;
      return box ? player.toHost(box) : player.frameRect();
    };

    const markers = () =>
      player.setMarkers(list.flatMap(({ key, anchor }) => {
        const open = key.startsWith("c");
        if (anchor.kind === "part") {
          const s = anchor.part ? player.scene(anchor.part) : undefined;
          return s ? [{ key, t: player.sceneStart(s), open }] : [];
        }
        const m = anchor.kind === "item" ? momentOf(anchor) : null;
        const p = m && placeMoment(film, m);
        return p ? [{ key, t: p.s.start + p.t, open }] : [];
      }));

    const player: Player = new Player({
      host: ctx.host,
      film,
      t: kept.t ?? film.poster,
      ...(kept.loop !== undefined ? { loop: kept.loop } : {}),
      ...(kept.captions !== undefined ? { captions: kept.captions } : {}),
      ...(kept.speed !== undefined ? { speed: kept.speed } : {}),
      text: {
        play: w("play"), pause: w("pause"), back: w("back"), forward: w("forward"), prevScene: w("prevScene"), nextScene: w("nextScene"),
        loop: w("loop"), speed: w("speed"), captions: w("captions"), fullscreen: w("fullscreen"), link: w("link"), alone: w("alone"),
        timeline: w("timeline"), comment: w("comment"),
      },
      src: (s) => `${ctx.previewUrl(`_k/scene/${s.id}`)}?player`,
      aloneHref: (s) => ctx.publicUrl(`_k/scene/${s.id}`),
      sandbox: ctx.sandbox,
      ...(ctx.readOnly ? {} : { onComment: (s: TimedScene) => ctx.events.commentPart(s.id) }),
      onMarker: (key) => ctx.events.open(key),
      onLink: (t) => void copyText(`${ctx.site.url}#t=${t}`),
      onFrames: () => built && tellAll(),
      onTime: () => {
        // Pins are placed again when the moment shown changes what is on screen, and every frame while one shows.
        if (!built || !list.length) return;
        const sig = list.map(({ key, anchor }) => (where(anchor, key) ? key : "")).join(",");
        if (sig !== shownSig || sig.replace(/,/g, "") || !player.isPlaying) ctx.events.changed();
        shownSig = sig;
      },
      onFilmPress: (_s, x, y, win) => {
        if (!commenting) {
          ctx.events.press();
          return false;
        }
        pickAt(win, x, y);
        return true;
      },
      onFilmHover: (s, x, y, win) => {
        if (!commenting) return;
        for (const l of player.loaded()) if (!s || l.s.id !== s.id) hoverAt(l.win);
        if (s) hoverAt(win, x, y);
      },
      onFrameMessage: (s, m) => {
        if (m.wpages !== 1) return;
        if (m.type === "ready") {
          tell(s.id, player.win(s.id));
        } else if (m.type === "rects" && m.rects && typeof m.rects === "object") {
          found.set(s.id, m.rects as Record<string, Rect | null>);
          ctx.events.changed();
        } else if (m.type === "escape") ctx.events.escape();
        else if ((m.type === "pick" || m.type === "pickNone") && commenting) pickMoment(s, m);
      },
    });

    built = true;
    return {
      tipKey: "motion.tip",
      part: (id) => {
        const s = player.scene(id);
        return s ? { id: s.id, title: s.title, file: s.file, w: film.width, h: film.height } : undefined;
      },
      track: (next) => {
        list = next;
        const keys = new Set(next.map((x) => x.key));
        for (const [scene, rects] of found) found.set(scene, Object.fromEntries(Object.entries(rects).filter(([k]) => keys.has(k))));
        tellAll();
        markers();
      },
      rect: where,
      reveal: (a) => {
        if (a.kind === "part") {
          const s = a.part ? player.scene(a.part) : undefined;
          if (s && !player.showing(s.id)) player.seek(player.sceneStart(s));
          else player.pause();
          return;
        }
        const m = a.kind === "item" ? momentOf(a) : null;
        const p = m && placeMoment(film, m);
        if (p) player.seek(p.s.start + p.t);
      },
      setCommenting: (on, color) => {
        commenting = on;
        accent = color;
        player.setCommenting(on);
        tellAll();
        if (!on) for (const l of player.loaded()) hoverAt(l.win);
      },
      // A pin opened however (its pin, the list, a timeline marker): the player goes to that moment.
      opened: (a) => {
        const m = a.kind === "item" ? momentOf(a) : null;
        const p = m && placeMoment(film, m);
        if (p) {
          player.seek(p.s.start + p.t);
          player.pause();
        }
      },
      insets: () => ({ bottom: player.barSpace() }),
      save: () => ({ t: player.time, loop: player.loop, captions: player.captions, speed: player.speed }),
      destroy: () => player.destroy(),
    };
  },
};
