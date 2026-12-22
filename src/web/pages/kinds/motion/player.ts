/**
 * The film player: the stage scaled to fit, each scene a frame on the film's clock (the runtime
 * in src/kinds/motion/runtime.ts seeks it), transitions, captions, a timeline with the scenes and
 * scrubbing, and the controls (play, frame step, scene jump, loop, speed, captions, full screen,
 * keyboard). Only scenes near the playhead are loaded. Used by the pages port's film page
 * (public.ts) and the app's viewer (index.ts), which adds comments through the hooks.
 */
import { captionsAt, clock, sceneAt, scenesAt, transitionLook, type Timed, type TimedScene } from "../../../../space/pages/kinds/motion/format.ts";
import { pressesControl } from "../../shared/keys.ts";
import { node, svgIcon } from "../../shared/panzoom.ts";
import "./motion.css";

export type PlayerText = {
  play: string; pause: string; back: string; forward: string; prevScene: string; nextScene: string; loop: string; speed: string;
  captions: string; fullscreen: string; link: string; alone: string; timeline: string; comment: string;
};

/** A comment's place on the timeline (film seconds). */
export type Marker = { key: string; t: number; open: boolean };

export type PlayerOptions = {
  host: HTMLElement;
  film: Timed;
  text: PlayerText;
  /** The frame of a scene, on the film's clock (`…/_k/scene/<id>?player`). */
  src(s: TimedScene): string;
  /** The scene alone, for its link. */
  aloneHref?(s: TimedScene): string;
  sandbox?: string;
  /** Room kept above the film (the public page's title chip). */
  top?: number;
  /** A thumbnail: the poster frame, no controls. */
  still?: boolean;
  t?: number;
  loop?: boolean;
  captions?: boolean;
  speed?: number;
  onLink?(t: number): void;
  /** A "comment on this scene" button (the app). */
  onComment?(s: TimedScene): void;
  /** The moment or the film's place on screen changed. */
  onTime?(): void;
  /** A press on the film: scene px and the scene's frame. True when the hook took it (comment mode); otherwise it plays or pauses. */
  onFilmPress?(s: TimedScene, x: number, y: number, win: Window | null): boolean;
  onFilmHover?(s: TimedScene | null, x: number, y: number, win: Window | null): void;
  /** A message from a scene's frame that is not the clock's own (the comment overlay's). */
  onFrameMessage?(s: TimedScene, data: Record<string, unknown>): void;
  /** A scene's frame was loaded (and can be told what to show) or dropped. */
  onFrames?(): void;
  onMarker?(key: string): void;
};

type Layer = { s: TimedScene; el: HTMLElement; frame: HTMLIFrameElement; ready: boolean; sent: number };

const ICON = {
  play: '<path d="M8 5.5v13l10.5-6.5z" fill="currentColor" stroke="none"/>',
  pause: '<rect x="7" y="5.5" width="3.4" height="13" rx="1" fill="currentColor" stroke="none"/><rect x="13.6" y="5.5" width="3.4" height="13" rx="1" fill="currentColor" stroke="none"/>',
  back: '<path d="M15 6l-6 6 6 6"/>',
  forward: '<path d="M9 6l6 6-6 6"/>',
  prev: '<path d="M7 6v12"/><path d="M18 6l-7.5 6 7.5 6z"/>',
  next: '<path d="M17 6v12"/><path d="M6 6l7.5 6L6 18z"/>',
  loop: '<path d="M4 11V9a3 3 0 0 1 3-3h11"/><path d="M15 3l3 3-3 3"/><path d="M20 13v2a3 3 0 0 1-3 3H6"/><path d="M9 21l-3-3 3-3"/>',
  cc: '<rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="M10.5 10.2a2.2 2.2 0 1 0 0 3.6M17 10.2a2.2 2.2 0 1 0 0 3.6"/>',
  full: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  alone: '<path d="M14 4h6v6M20 4l-8 8"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>',
  comment: '<path d="M5.5 4.5h13A2.5 2.5 0 0 1 21 7v8a2.5 2.5 0 0 1-2.5 2.5H13L8.5 21v-3.5h-3A2.5 2.5 0 0 1 3 15V7a2.5 2.5 0 0 1 2.5-2.5Z"/>',
};
const SPEEDS = [0.5, 1, 2];
/** A scene is loaded this long before it starts, and kept this long after it ends. */
const AHEAD = 2.5;
const AFTER = 0.25;

export class Player {
  readonly el: HTMLElement;
  readonly film: Timed;
  private view: HTMLElement;
  private box: HTMLElement;
  private cover: HTMLElement;
  private caps: HTMLElement;
  private big: HTMLButtonElement | null = null;
  private bar: HTMLElement | null = null;
  private track: HTMLElement | null = null;
  private head: HTMLElement | null = null;
  private tip: HTMLElement | null = null;
  private marks: HTMLElement | null = null;
  private segs: HTMLElement[] = [];
  private timeEl: HTMLElement | null = null;
  private sceneEl: HTMLElement | null = null;
  private btn: Record<string, HTMLButtonElement> = {};
  private alone: HTMLAnchorElement | null = null;
  private layers = new Map<string, Layer>();
  private t = 0;
  private playing = false;
  private fresh = true;
  loop: boolean;
  captions: boolean;
  speed: number;
  private raf = 0;
  private last = 0;
  private scale = 1;
  private at = { x: 0, y: 0 };
  private ro: ResizeObserver;
  private gone = false;
  private commenting = false;
  private scrubbing: { was: boolean } | null = null;

  constructor(private o: PlayerOptions) {
    const f = (this.film = o.film);
    this.loop = o.loop ?? false;
    this.captions = o.captions ?? true;
    this.speed = SPEEDS.includes(o.speed ?? 1) ? (o.speed ?? 1) : 1;
    this.el = node("div", `mo${o.still ? " still" : ""}`);
    // A thumbnail is the film edge to edge: what the frame leaves takes the film's ground.
    if (o.still) this.el.style.background = f.background;
    this.view = node("div", "mo-view");
    this.box = node("div", "mo-film");
    this.box.style.cssText = `width:${f.width}px;height:${f.height}px;background:${f.background}`;
    this.caps = node("div", "mo-caps");
    this.caps.style.setProperty("--cap", `${Math.round(Math.min(f.width, f.height) * 0.042)}px`);
    this.cover = node("div", "mo-cover");
    this.box.append(this.caps, this.cover);
    this.view.append(this.box);
    this.el.append(this.view);
    if (!o.still) this.controls();
    o.host.append(this.el);
    this.cover.addEventListener("pointerdown", this.onPress);
    this.cover.addEventListener("pointermove", this.onHover);
    this.cover.addEventListener("pointerleave", () => o.onFilmHover?.(null, 0, 0, null));
    window.addEventListener("message", this.onMessage);
    if (!o.still) document.addEventListener("keydown", this.onKey);
    document.addEventListener("fullscreenchange", this.layout);
    this.ro = new ResizeObserver(this.layout);
    this.ro.observe(o.host);
    this.t = this.clampT(o.t ?? f.poster);
    if (o.t !== undefined && o.t > 0) this.fresh = false;
    this.layout();
    this.draw();
  }

  destroy() {
    this.gone = true;
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    window.removeEventListener("message", this.onMessage);
    document.removeEventListener("keydown", this.onKey);
    document.removeEventListener("fullscreenchange", this.layout);
    this.el.remove();
  }

  // ------------------------------------------------------------ time

  get time() {
    return this.t;
  }

  get isPlaying() {
    return this.playing;
  }

  private clampT(t: number) {
    return Math.min(this.film.duration, Math.max(0, Number.isFinite(t) ? t : 0));
  }

  scene(id: string): TimedScene | undefined {
    return this.film.scenes.find((s) => s.id === id);
  }

  /** The scene the playhead is in (the incoming one during a transition). */
  current(): TimedScene {
    return sceneAt(this.film, this.t);
  }

  /** The scene is on screen now. */
  showing(id: string): boolean {
    return scenesAt(this.film, this.t).some((s) => s.id === id);
  }

  /** Seconds into a scene at the playhead (clamped to the scene). */
  local(s: TimedScene): number {
    return Math.min(s.duration, Math.max(0, this.t - s.start));
  }

  seek(t: number, pause = true) {
    if (pause) this.pause();
    this.fresh = false;
    this.t = this.clampT(t);
    this.draw();
  }

  play() {
    if (this.playing || this.o.still) return;
    if (this.t >= this.film.duration - 1e-6) this.t = 0;
    this.playing = true;
    this.fresh = false;
    this.last = performance.now();
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(this.tick);
    this.draw();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.draw();
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  /** One frame (at the film's fps) back or forward. */
  step(frames: number) {
    const fr = 1 / this.film.fps;
    const n = Math.round(this.t / fr);
    this.seek((n + frames) * fr);
  }

  /** The previous or next scene's start (back: to this scene's start first, unless just past it). */
  jump(dir: -1 | 1) {
    const list = this.film.scenes;
    const i = list.indexOf(this.current());
    if (dir > 0) {
      const n = list[i + 1];
      this.seek(n ? this.sceneStart(n) : this.film.duration);
    } else {
      const here = this.sceneStart(list[i]!);
      this.seek(this.t > here + 0.6 || i === 0 ? here : this.sceneStart(list[i - 1]!));
    }
  }

  /** Where a scene is first fully shown: past the transition into it. */
  sceneStart(s: TimedScene): number {
    const i = this.film.scenes.indexOf(s);
    const inn = i > 0 ? this.film.scenes[i - 1]!.transition.duration : 0;
    return s.start + inn;
  }

  private tick = (now: number) => {
    if (!this.playing || this.gone) return;
    const dt = Math.min(0.25, (now - this.last) / 1000);
    this.last = now;
    let t = this.t + dt * this.speed;
    const D = this.film.duration;
    if (t >= D) {
      if (this.loop && D > 0) t %= D;
      else {
        this.t = D;
        this.playing = false;
        this.draw();
        return;
      }
    }
    this.t = t;
    this.draw();
    this.raf = requestAnimationFrame(this.tick);
  };

  // ------------------------------------------------------------ where things are

  /** The scene's frame window, when loaded. */
  win(id: string): Window | null {
    return this.layers.get(id)?.frame.contentWindow ?? null;
  }

  /** The scenes loaded now. */
  loaded(): { s: TimedScene; win: Window | null; ready: boolean }[] {
    return [...this.layers.values()].map((l) => ({ s: l.s, win: l.frame.contentWindow, ready: l.ready }));
  }

  /** A box in film px, in the host's px. */
  toHost(r: { x: number; y: number; w: number; h: number }) {
    const z = this.scale;
    return { x: this.at.x + r.x * z, y: this.at.y + r.y * z, w: r.w * z, h: r.h * z };
  }

  /** The height the control bar takes at the bottom of the host, its margin included (0 when there is none). */
  barSpace(): number {
    return this.bar && this.bar.offsetParent ? this.bar.offsetHeight + 16 : 0;
  }

  /** The whole frame in the host's px. */
  frameRect() {
    return this.toHost({ x: 0, y: 0, w: this.film.width, h: this.film.height });
  }

  setCommenting(on: boolean) {
    this.commenting = on;
    this.el.classList.toggle("commenting", on);
    if (on) this.pause();
    this.draw();
  }

  setMarkers(list: Marker[]) {
    if (!this.marks) return;
    const D = this.film.duration || 1;
    this.marks.replaceChildren(...list.map((m) => {
      const b = node("button", `mo-mark${m.open ? " open" : ""}`);
      b.type = "button";
      b.tabIndex = -1;
      b.style.left = `${(m.t / D) * 100}%`;
      b.title = clock(m.t);
      b.addEventListener("pointerdown", (e) => e.stopPropagation());
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        this.seek(m.t);
        this.o.onMarker?.(m.key);
      });
      return b;
    }));
  }

  // ------------------------------------------------------------ drawing

  private layout = () => {
    if (this.gone) return;
    const W = this.o.host.clientWidth;
    const H = this.o.host.clientHeight;
    const f = this.film;
    const still = !!this.o.still;
    const pad = still ? 0 : W < 520 ? 8 : 16;
    const top = still ? 0 : Math.max(pad, this.o.top ?? pad);
    const bottom = still || !this.bar ? 0 : this.bar.offsetHeight + pad * 2;
    const aw = Math.max(10, W - pad * 2);
    const ah = Math.max(10, H - top - bottom);
    const z = Math.min(aw / f.width, ah / f.height);
    this.scale = z;
    this.at = { x: Math.round(pad + (aw - f.width * z) / 2), y: Math.round(top + (ah - f.height * z) / 2) };
    this.box.style.transform = `translate(${this.at.x}px, ${this.at.y}px) scale(${z})`;
    if (this.big) {
      this.big.style.left = `${this.at.x + (f.width * z) / 2}px`;
      this.big.style.top = `${this.at.y + (f.height * z) / 2}px`;
    }
    this.o.onTime?.();
  };

  /** Draws the moment at the playhead: frames, transitions, captions, the timeline and the controls. */
  private draw() {
    if (this.gone) return;
    const f = this.film;
    const t = this.t;
    const on = scenesAt(f, t);
    // Load what is on screen and what comes within a few seconds; drop the rest.
    const want = new Set(on.map((s) => s.id));
    if (!this.o.still) {
      for (const s of f.scenes) if (t >= s.start - AHEAD && t <= s.end + AFTER) want.add(s.id);
    }
    let changed = false;
    for (const [id, l] of this.layers) {
      if (!want.has(id)) {
        l.el.remove();
        this.layers.delete(id);
        changed = true;
      }
    }
    for (const id of want) {
      if (!this.layers.has(id)) {
        this.addLayer(this.scene(id)!);
        changed = true;
      }
    }
    for (const l of this.layers.values()) {
      const i = f.scenes.indexOf(l.s);
      const shown = on.includes(l.s);
      l.el.style.visibility = shown ? "" : "hidden";
      l.el.style.zIndex = String(i + 1);
      if (!shown) continue;
      let look = { opacity: 1, x: 0, clipRight: 0 };
      const next = f.scenes[i + 1];
      const prev = f.scenes[i - 1];
      if (next && l.s.transition.duration && t >= next.start) look = transitionLook(l.s.transition.type, (t - next.start) / l.s.transition.duration).out;
      else if (prev && prev.transition.duration && t < l.s.start + prev.transition.duration) look = transitionLook(prev.transition.type, (t - l.s.start) / prev.transition.duration).in;
      l.el.style.opacity = look.opacity === 1 ? "" : look.opacity.toFixed(3);
      l.el.style.transform = look.x ? `translateX(${(look.x * f.width).toFixed(1)}px)` : "";
      l.el.style.clipPath = look.clipRight ? `inset(0 ${(look.clipRight * 100).toFixed(2)}% 0 0)` : "";
      const local = this.local(l.s);
      if (l.ready && l.sent !== local) {
        l.sent = local;
        l.frame.contentWindow?.postMessage({ wpfilm: 1, type: "seek", t: local }, "*");
      }
    }
    const lines = this.captions ? captionsAt(f, t) : [];
    this.caps.replaceChildren(...lines.map((x) => node("span", "mo-cap", x)));
    this.caps.hidden = !lines.length;
    this.ui();
    if (changed) this.o.onFrames?.();
    this.o.onTime?.();
  }

  private addLayer(s: TimedScene) {
    const el = node("div", "mo-layer");
    el.dataset.scene = s.id;
    el.append(node("div", "mo-ph", s.title));
    const fr = document.createElement("iframe");
    fr.className = "mo-frame";
    fr.width = String(this.film.width);
    fr.height = String(this.film.height);
    fr.title = s.title;
    fr.tabIndex = -1;
    if (this.o.sandbox !== undefined) fr.setAttribute("sandbox", this.o.sandbox);
    fr.src = this.o.src(s);
    el.append(fr);
    this.box.insertBefore(el, this.caps);
    this.layers.set(s.id, { s, el, frame: fr, ready: false, sent: -1 });
  }

  private onMessage = (e: MessageEvent) => {
    const l = [...this.layers.values()].find((x) => x.frame.contentWindow && x.frame.contentWindow === e.source);
    if (!l) return;
    const m = e.data as Record<string, unknown> | null;
    if (!m || typeof m !== "object") return;
    if (m.wpfilm === 1) {
      if (m.type === "ready") {
        l.ready = true;
        l.sent = -1;
        l.el.classList.add("ready");
        this.draw();
      }
      return;
    }
    this.o.onFrameMessage?.(l.s, m);
  };

  // ------------------------------------------------------------ controls

  private button(key: keyof typeof ICON, label: string, run: () => void, cls = ""): HTMLButtonElement {
    const b = node("button", `mo-btn ${cls}`.trim());
    b.type = "button";
    b.title = label;
    b.setAttribute("aria-label", label);
    b.append(svgIcon(ICON[key]));
    b.addEventListener("click", run);
    return b;
  }

  private controls() {
    const x = this.o.text;
    const f = this.film;
    const bar = (this.bar = node("div", "pz-ui mo-bar"));
    const track = (this.track = node("div", "mo-track"));
    track.setAttribute("role", "slider");
    track.setAttribute("aria-label", x.timeline);
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", String(f.duration));
    track.tabIndex = 0;
    const D = f.duration || 1;
    this.segs = f.scenes.map((s, i) => {
      const end = f.scenes[i + 1]?.start ?? f.duration;
      const seg = node("div", "mo-seg");
      seg.style.left = `${(s.start / D) * 100}%`;
      seg.style.width = `${((end - s.start) / D) * 100}%`;
      seg.append(node("span", "mo-seg-t", s.title));
      return seg;
    });
    this.marks = node("div", "mo-marks");
    this.head = node("div", "mo-head");
    this.tip = node("div", "mo-tip");
    this.tip.hidden = true;
    track.append(...this.segs, this.marks, this.head, this.tip);
    const scrubAt = (e: PointerEvent) => {
      const r = track.getBoundingClientRect();
      return ((e.clientX - r.left) / Math.max(1, r.width)) * f.duration;
    };
    track.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      track.setPointerCapture(e.pointerId);
      this.scrubbing = { was: this.playing };
      this.seek(scrubAt(e));
    });
    track.addEventListener("pointermove", (e) => {
      const at = this.clampT(scrubAt(e));
      if (this.scrubbing) this.seek(at);
      if (e.pointerType === "mouse" || this.scrubbing) {
        const r = track.getBoundingClientRect();
        this.tip!.hidden = false;
        this.tip!.textContent = `${clock(at)} · ${sceneAt(f, at).title}`;
        this.tip!.style.left = `${Math.min(r.width - 8, Math.max(8, e.clientX - r.left))}px`;
      }
    });
    const end = () => {
      if (!this.scrubbing) return;
      const was = this.scrubbing.was;
      this.scrubbing = null;
      if (was && !this.commenting) this.play();
    };
    track.addEventListener("pointerup", end);
    track.addEventListener("pointercancel", end);
    track.addEventListener("pointerleave", () => {
      if (!this.scrubbing) this.tip!.hidden = true;
    });

    const row = node("div", "mo-row");
    this.btn.play = this.button("play", x.play, () => this.toggle(), "mo-play");
    this.btn.back = this.button("back", x.back, () => this.step(-1), "mo-wide");
    this.btn.forward = this.button("forward", x.forward, () => this.step(1), "mo-wide");
    this.btn.prev = this.button("prev", x.prevScene, () => this.jump(-1));
    this.btn.next = this.button("next", x.nextScene, () => this.jump(1));
    this.timeEl = node("span", "mo-time");
    this.sceneEl = node("span", "mo-scene");
    const speed = node("button", "mo-btn mo-speed");
    speed.type = "button";
    speed.title = x.speed;
    speed.setAttribute("aria-label", x.speed);
    speed.addEventListener("click", () => {
      this.speed = SPEEDS[(SPEEDS.indexOf(this.speed) + 1) % SPEEDS.length]!;
      this.ui();
    });
    this.btn.speed = speed;
    this.btn.loop = this.button("loop", x.loop, () => {
      this.loop = !this.loop;
      this.ui();
    });
    this.btn.cc = this.button("cc", x.captions, () => {
      this.captions = !this.captions;
      this.draw();
    });
    const tools: HTMLElement[] = [speed, this.btn.loop];
    if (f.captions.length || f.scenes.some((s) => s.captions.length)) tools.push(this.btn.cc);
    if (this.o.onComment) tools.push((this.btn.comment = this.button("comment", x.comment, () => this.o.onComment!(this.current()))));
    if (this.o.onLink) tools.push((this.btn.link = this.button("link", x.link, () => this.o.onLink!(Math.round(this.t * 100) / 100), "mo-wide")));
    if (this.o.aloneHref) {
      const a = (this.alone = node("a", "mo-btn mo-wide"));
      a.target = "_blank";
      a.rel = "noopener";
      a.title = x.alone;
      a.setAttribute("aria-label", x.alone);
      a.append(svgIcon(ICON.alone));
      tools.push(a);
    }
    if (document.fullscreenEnabled) {
      tools.push((this.btn.full = this.button("full", x.fullscreen, () => {
        if (document.fullscreenElement) void document.exitFullscreen();
        else void this.el.requestFullscreen?.();
      })));
    }
    const left = node("div", "mo-left");
    left.append(this.btn.play, this.btn.back, this.btn.forward, this.btn.prev, this.btn.next, this.timeEl);
    const right = node("div", "mo-right");
    right.append(...tools);
    row.append(left, this.sceneEl, right);
    bar.append(track, row);
    this.el.append(bar);
    const big = (this.big = node("button", "mo-big"));
    big.type = "button";
    big.title = x.play;
    big.setAttribute("aria-label", x.play);
    big.append(svgIcon(ICON.play));
    big.addEventListener("click", () => this.play());
    this.view.append(big);
  }

  private ui() {
    if (!this.bar) return;
    const f = this.film;
    const t = this.t;
    const D = f.duration || 1;
    const cur = this.current();
    this.head!.style.left = `${(t / D) * 100}%`;
    this.track!.setAttribute("aria-valuenow", t.toFixed(2));
    this.track!.setAttribute("aria-valuetext", `${clock(t)} · ${cur.title}`);
    this.segs.forEach((seg, i) => seg.classList.toggle("on", f.scenes[i] === cur));
    this.timeEl!.textContent = `${clock(t)} / ${clock(f.duration)}`;
    this.sceneEl!.textContent = cur.title;
    const p = this.btn.play!;
    const label = this.playing ? this.o.text.pause : this.o.text.play;
    if (p.title !== label) {
      p.title = label;
      p.setAttribute("aria-label", label);
      p.replaceChildren(svgIcon(this.playing ? ICON.pause : ICON.play));
    }
    this.btn.speed!.textContent = `${this.speed}×`;
    this.btn.loop!.setAttribute("aria-pressed", String(this.loop));
    this.btn.cc!.setAttribute("aria-pressed", String(this.captions));
    if (this.alone) this.alone.href = this.o.aloneHref!(cur);
    this.big!.hidden = !this.fresh || this.playing || this.commenting;
  }

  // ------------------------------------------------------------ input

  /** A pointer on the film in scene px, and the scene it falls in (the one on top). */
  private hit(e: PointerEvent): { s: TimedScene; x: number; y: number } {
    const r = this.box.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * this.film.width;
    const y = ((e.clientY - r.top) / r.height) * this.film.height;
    const on = scenesAt(this.film, this.t);
    return { s: on[on.length - 1] ?? this.current(), x, y };
  }

  private onPress = (e: PointerEvent) => {
    if (this.o.still || e.button !== 0) return;
    const h = this.hit(e);
    if (this.o.onFilmPress?.(h.s, h.x, h.y, this.win(h.s.id))) return;
    this.toggle();
  };

  private onHover = (e: PointerEvent) => {
    if (!this.o.onFilmHover || e.pointerType !== "mouse") return;
    const h = this.hit(e);
    this.o.onFilmHover(h.s, h.x, h.y, this.win(h.s.id));
  };

  private onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || !this.el.isConnected) return;
    const tgt = e.target as HTMLElement | null;
    if (tgt && (tgt.closest("input, textarea, select, [contenteditable]") || tgt.isContentEditable)) return;
    if (pressesControl(e)) return;
    const k = e.key;
    if (k === " " || k === "k") this.toggle();
    else if (k === "ArrowLeft") e.shiftKey ? this.seek(this.t - 1) : this.step(-1);
    else if (k === "ArrowRight") e.shiftKey ? this.seek(this.t + 1) : this.step(1);
    else if (k === "ArrowUp" || k === "PageUp") this.jump(-1);
    else if (k === "ArrowDown" || k === "PageDown") this.jump(1);
    else if (k === "Home") this.seek(0);
    else if (k === "End") this.seek(this.film.duration);
    else if (k === "f" && this.btn.full) this.btn.full.click();
    else return;
    e.preventDefault();
  };
}
