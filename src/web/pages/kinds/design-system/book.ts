/**
 * A design system as a brand book: cover, guidelines, colour (palettes, roles, contrast), type,
 * space and shape, motion, live component previews, assets and how to use it. Used by the pages
 * port's page (public.ts) and the app's viewer (index.ts). The book's own chrome reads the --sv-*
 * theme; what shows the system (swatches, specimens, previews) uses the system's values in the
 * system's own mode, set as its CSS properties on the book, apart from the chrome.
 *
 * Every pickable thing carries `data-key` (a token path, `asset.<file>`, `contrast.<text>.<bg>`,
 * `guide`); components are parts, each a frame of `_k/component/<id>`.
 */
import type { SystemView } from "../../../../space/pages/kinds/design-system/index.ts";
import { allTokens, contrast, describeToken, level, type Asset, type Component, type Token, type TypeStyle } from "../../../../space/pages/kinds/design-system/format.ts";
import { cover } from "../../shared/cover.ts";
import "./design-system.css";
import { markdown } from "./markdown.ts";

export type Mode = "light" | "dark";
export type Item = { key: string; label: string; detail: string; data: Record<string, unknown> };

export type BookOptions = {
  host: HTMLElement;
  sys: SystemView;
  t(key: string, vars?: Record<string, string | number>): string;
  /** A file of the page (an asset). */
  url(file: string): string;
  /** A path under the page's `_k/` (tokens.css, a font, a component's preview). */
  kUrl(path: string): string;
  /** Where a component's frame loads `_k/<path>` from (the app: the sandboxed preview, with the overlay); kUrl when unset. */
  frameUrl?(path: string): string;
  /** The frames' sandbox (the app); none on the pages port. */
  sandbox?: string;
  /** Covers over the frames while commenting (the app). */
  covers?: boolean;
  /** A print button (the pages port). */
  print?: boolean;
  mode?: Mode;
  width?: string;
  scroll?: number;
  tools?(c: Component): HTMLElement[];
  onView?(): void;
  /** Something with a key was pressed while commenting; fx/fy where in its box. */
  onPick?(item: Item, fx: number, fy: number): void;
  /** A component's head was pressed while commenting. */
  onPickPart?(id: string): void;
  /** A press outside comment mode. */
  onPress?(): void;
  onCoverClick?(id: string, x: number, y: number): void;
  onCoverHover?(id: string | null, x: number, y: number): void;
  /** A component's frame (re)loads: nothing is known about its elements until it is ready. */
  onFrameLoad?(id: string): void;
};

type Frame = { c: Component; card: HTMLElement; stage: HTMLElement; frame: HTMLIFrameElement; w: number; h: number; s: number };

const SVG = (d: string) => `<svg class="ds-ic" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const ICON_SUN = '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>';
const ICON_MOON = '<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5Z"/>';
const ICON_ALONE = '<path d="M14 4h6v6M20 4l-8 8"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>';
const ICON_PRINT = '<path d="M7 9V3h10v6"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M7 14h10v7H7z"/>';
const ICON_DOWN = '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>';
const ICON_COPY = '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>';

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const IMAGE = /\.(svg|png|jpe?g|gif|webp|avif)$/i;
const SECTIONS = ["cover", "guide", "colors", "type", "space", "motion", "components", "assets", "use"] as const;
type Section = (typeof SECTIONS)[number];

export class Book {
  readonly root: HTMLElement;
  readonly main: HTMLElement;
  mode: Mode;
  width: string;
  private items = new Map<string, Item>();
  private frames = new Map<string, Frame>();
  private fontStyle: HTMLStyleElement;
  private ro: ResizeObserver;
  private toastEl: HTMLElement;
  private toastTimer = 0;
  private commenting = false;
  private sectionsShown: Section[] = [];
  private navLinks = new Map<Section, HTMLAnchorElement>();
  /** The cover's logo, and the logo for dark grounds when the assets have one. */
  private logo: { img: HTMLImageElement; light: Asset; dark: Asset } | null = null;

  constructor(private o: BookOptions) {
    this.mode = o.mode ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const widths = this.widths();
    this.width = o.width && widths.includes(o.width) ? o.width : "fill";
    this.root = h("div", "ds");
    this.main = h("main", "ds-main");
    this.toastEl = h("div", "ds-toast");
    this.toastEl.setAttribute("role", "status");
    this.fontStyle = h("style");
    this.fontStyle.textContent = this.fontFaces();
    document.head.append(this.fontStyle);
    this.build();
    o.host.append(this.root);
    this.applyMode();
    this.main.addEventListener("scroll", () => {
      this.spy();
      o.onView?.();
    }, { passive: true });
    this.main.addEventListener("click", this.onClick);
    window.addEventListener("message", this.onMessage);
    this.ro = new ResizeObserver(() => {
      this.layoutFrames();
      o.onView?.();
    });
    this.ro.observe(this.main);
    if (o.scroll) requestAnimationFrame(() => (this.main.scrollTop = o.scroll!));
  }

  destroy() {
    this.ro.disconnect();
    window.removeEventListener("message", this.onMessage);
    this.fontStyle.remove();
    this.root.remove();
  }

  get scroll() {
    return this.main.scrollTop;
  }

  item(key: string): Item | undefined {
    return this.items.get(key);
  }

  /** The element of a key; with `data`, a token of the same group and value (renamed), or an asset of the same title. */
  find(key: string, data?: Record<string, unknown>): HTMLElement | null {
    const el = this.main.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
    if (el || !data) return el;
    const same = [...this.items.values()].filter((i) => {
      if (i.key === key) return false;
      if (typeof data.group === "string" && i.data.group === data.group) {
        if (data.group === "asset") return data.title !== undefined && i.data.title === data.title;
        return data.value !== undefined && i.data.value === data.value && (data.dark ?? null) === (i.data.dark ?? null);
      }
      return false;
    });
    // Several of the same value (a role and the palette colour it names): the one written in the same place first.
    const best = same.find((i) => i.data.where === data.where) ?? same[0];
    return best ? this.main.querySelector<HTMLElement>(`[data-key="${CSS.escape(best.key)}"]`) : null;
  }

  setCommenting(on: boolean, accent: string) {
    this.commenting = on;
    this.root.classList.toggle("commenting", on);
    this.root.style.setProperty("--ds-pick", accent || "var(--sv-accent)");
  }

  /** The component frames shown now. */
  frameList(): Frame[] {
    return [...this.frames.values()];
  }

  frameOf(id: string): Frame | undefined {
    return this.frames.get(id);
  }

  reveal(el: Element) {
    el.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  // ---------------------------------------------------------------- building

  private t(key: string, vars?: Record<string, string | number>) {
    return this.o.t(`design-system.${key}`, vars);
  }

  private widths(): string[] {
    const bps = this.o.sys.breakpoints.map((b) => parseFloat(b.value)).filter((n) => n >= 240 && n <= 2400);
    const list = bps.length ? bps : [375, 768, 1280];
    return ["fill", ...[...new Set(list.map((n) => String(Math.round(n))))]];
  }

  private fontFaces(): string {
    return this.o.sys.families
      .flatMap((f) => f.files.map((x) => `@font-face{font-family:"${x.family}";src:url("${this.o.kUrl(`font/${x.src}`)}");font-weight:${x.weight};font-style:${x.style};font-display:swap}`))
      .join("\n");
  }

  private register(el: HTMLElement, item: Item) {
    el.dataset.key = item.key;
    el.tabIndex = 0;
    this.items.set(item.key, item);
  }

  private token(el: HTMLElement, t: Token) {
    el.title = `var(${t.css}) · ${this.t("copyHint")}`;
    el.dataset.copy = `var(${t.css})`;
    const data: Record<string, unknown> = { group: t.group, name: t.name, value: t.value, where: t.at.slice(0, t.at.lastIndexOf(".")) };
    if (t.dark) data.dark = t.dark;
    this.register(el, { key: t.path, label: `${this.t(`g.${t.group}`)} · ${t.name}`, detail: describeToken(t), data });
  }

  private build() {
    const s = this.o.sys;
    const nav = h("nav", "ds-nav");
    nav.setAttribute("aria-label", this.t("nav"));
    const brand = h("div", "ds-brand", s.name);
    const links = h("div", "ds-links");
    const tools = h("div", "ds-navtools");
    const seg = h("div", "ds-seg");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", this.t("mode"));
    for (const m of ["light", "dark"] as const) {
      const b = h("button", "ds-segb");
      b.type = "button";
      b.dataset.mode = m;
      b.innerHTML = `${SVG(m === "light" ? ICON_SUN : ICON_MOON)}<span>${this.t(m)}</span>`;
      b.addEventListener("click", () => this.setMode(m));
      seg.append(b);
    }
    tools.append(seg);
    if (this.o.print) {
      const p = h("button", "ds-iconb");
      p.type = "button";
      p.title = this.t("print");
      p.setAttribute("aria-label", this.t("print"));
      p.innerHTML = SVG(ICON_PRINT);
      p.addEventListener("click", () => window.print());
      tools.append(p);
    }
    nav.append(brand, links, tools);

    const add = (id: Section, el: HTMLElement | null) => {
      if (!el) return;
      el.id = `ds-${id}`;
      el.classList.add("ds-section");
      this.main.append(el);
      this.sectionsShown.push(id);
      const a = h("a", "ds-link", this.t(`s.${id}`));
      a.href = `#ds-${id}`;
      a.addEventListener("click", (e) => {
        e.preventDefault();
        el.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      this.navLinks.set(id, a);
      links.append(a);
    };
    add("cover", this.cover());
    add("guide", s.guideText?.trim() ? this.guide() : null);
    add("colors", s.palettes.length || s.roles.length ? this.colors() : null);
    add("type", s.families.length || s.styles.length ? this.type() : null);
    add("space", s.spacing.length || s.radii.length || s.shadows.length || s.breakpoints.length ? this.space() : null);
    add("motion", s.durations.length || s.easings.length ? this.motion() : null);
    add("components", s.components.length ? this.components() : null);
    add("assets", s.assets.length ? this.assets() : null);
    add("use", this.use());
    this.root.append(nav, this.main, this.toastEl);
    this.spy();
  }

  private head(title: string, note?: string): HTMLElement {
    const hd = h("header", "ds-shead");
    hd.append(h("h2", "ds-h2", title));
    if (note) hd.append(h("p", "ds-note", note));
    return hd;
  }

  private sub(title: string): HTMLElement {
    return h("h3", "ds-h3", title);
  }

  private cover(): HTMLElement {
    const s = this.o.sys;
    const sec = h("section", "ds-cover sys");
    const logos = s.assets.filter((a) => /logo|mark|brand|标志/i.test(`${a.group} ${a.title} ${a.file}`) && IMAGE.test(a.file));
    const reversed = (a: Asset) => /revers|inverse|dark|white|反白/i.test(`${a.title} ${a.file}`);
    const light = logos.find((a) => !reversed(a)) ?? logos[0];
    if (light) {
      const img = h("img", "ds-cover-logo");
      img.alt = light.title;
      this.logo = { img, light, dark: logos.find(reversed) ?? light };
      sec.append(img);
    }
    const display = s.styles[0];
    const title = h("h1", "ds-cover-title", s.name);
    if (display) title.style.font = `var(${display.css})`;
    if (display) title.style.letterSpacing = `var(${display.css}-tracking)`;
    if (display) title.style.fontSize = `min(${display.size}, 11vw)`;
    sec.append(title);
    if (s.description) sec.append(h("p", "ds-cover-desc", s.description));
    const meta = h("p", "ds-cover-meta", this.t("count", { colors: s.palettes.reduce((n, p) => n + p.tokens.length, 0) + s.roles.length, styles: s.styles.length, components: s.components.length }));
    if (s.version) meta.textContent = `${s.version} · ${meta.textContent}`;
    sec.append(meta);
    const strip = h("div", "ds-strip");
    const colors = s.roles.length ? s.roles : s.palettes.flatMap((p) => p.tokens);
    for (const c of colors.slice(0, 16)) {
      const b = h("span", "ds-strip-c");
      b.style.background = `var(${c.css})`;
      b.title = c.name;
      strip.append(b);
    }
    sec.append(strip);
    return sec;
  }

  private guide(): HTMLElement {
    const sec = h("section");
    sec.append(this.head(this.t("s.guide")));
    const body = h("div", "ds-md ds-card");
    body.innerHTML = markdown(this.o.sys.guideText ?? "");
    this.register(body, { key: "guide", label: this.t("g.guide"), detail: `the guidelines file ${this.o.sys.guide}`, data: { group: "guide" } });
    sec.append(body);
    return sec;
  }

  private swatch(t: Token, big = false): HTMLElement {
    const el = h("div", big ? "ds-role" : "ds-sw");
    const chip = h("div", "ds-sw-chip");
    if (t.dark) {
      const l = h("span", "ds-sw-half");
      l.style.background = t.value;
      const d = h("span", "ds-sw-half");
      d.style.background = t.dark;
      chip.append(l, d);
      chip.classList.add("split");
    } else chip.style.background = t.value;
    const name = h("div", "ds-sw-name", t.name);
    const val = h("div", "ds-sw-val", t.dark ? `${t.value} · ${t.dark}` : t.value);
    el.append(chip, name, val);
    if (big && t.ref) el.append(h("div", "ds-sw-ref", t.ref));
    if (big && t.usage) el.append(h("div", "ds-sw-use", t.usage));
    this.token(el, t);
    return el;
  }

  private colors(): HTMLElement {
    const s = this.o.sys;
    const sec = h("section");
    sec.append(this.head(this.t("s.colors")));
    if (s.palettes.length) {
      sec.append(this.sub(this.t("palettes")));
      for (const p of s.palettes) {
        const row = h("div", "ds-palette");
        row.append(h("div", "ds-palette-name", p.name));
        const sws = h("div", "ds-sws");
        for (const t of p.tokens) sws.append(this.swatch(t));
        row.append(sws);
        sec.append(row);
      }
    }
    if (s.roles.length) {
      sec.append(this.sub(this.t("roles")));
      const grid = h("div", "ds-roles");
      for (const t of s.roles) grid.append(this.swatch(t, true));
      sec.append(grid);
    }
    const byName = new Map(allTokens(s).filter((t) => t.group === "color").map((t) => [t.name, t]));
    const pairs = s.pairs.filter((p) => byName.has(p.text) && byName.has(p.bg));
    if (pairs.length) {
      sec.append(this.sub(this.t("contrast")), h("p", "ds-note", this.t("contrast.note")));
      const table = h("div", "ds-contrast ds-card");
      for (const p of pairs) {
        const tx = byName.get(p.text)!;
        const bg = byName.get(p.bg)!;
        const row = h("div", "ds-crow");
        row.append(h("div", "ds-cname", this.t("contrast.pair", { text: p.text, bg: p.bg })));
        const res: string[] = [];
        for (const m of ["light", "dark"] as const) {
          const fg = m === "dark" ? (tx.dark ?? tx.value) : tx.value;
          const ground = m === "dark" ? (bg.dark ?? bg.value) : bg.value;
          const cell = h("div", "ds-ccell");
          const sample = h("span", "ds-csample", "Aa");
          sample.style.color = fg;
          sample.style.background = ground;
          const r = contrast(fg, ground);
          const lv = r === null ? null : level(r);
          const badge = h("span", `ds-badge ${lv ?? "na"}`, lv === null ? this.t("na") : lv === "AA18" ? this.t("aa18") : lv === "fail" ? this.t("fail") : lv);
          cell.append(h("span", "ds-cmode", this.t(m)), sample, h("b", "ds-cratio", r === null ? "–" : `${r.toFixed(2)}:1`), badge);
          row.append(cell);
          res.push(`${m} ${fg} on ${ground}: ${r === null ? "not computable" : `${r.toFixed(2)}:1 (${lv})`}`);
        }
        this.register(row, {
          key: `contrast.${p.text}.${p.bg}`,
          label: `${this.t("g.contrast")} · ${this.t("contrast.pair", { text: p.text, bg: p.bg })}`,
          detail: `contrast of color.${p.text} on color.${p.bg}: ${res.join("; ")}`,
          data: { group: "contrast", text: p.text, bg: p.bg },
        });
        table.append(row);
      }
      sec.append(table);
    }
    return sec;
  }

  private type(): HTMLElement {
    const s = this.o.sys;
    const sec = h("section");
    sec.append(this.head(this.t("s.type")));
    if (s.families.length) {
      sec.append(this.sub(this.t("families")));
      const grid = h("div", "ds-fams");
      for (const f of s.families) {
        const card = h("div", "ds-fam ds-card sys");
        const aa = h("div", "ds-fam-aa", "Aa 永");
        aa.style.fontFamily = `var(${f.css})`;
        card.append(aa, h("div", "ds-fam-name", f.name), h("code", "ds-fam-stack", f.value));
        if (f.files.length) card.append(h("div", "ds-fam-files", f.files.map((x) => `${x.src.split("/").pop()} · ${x.weight}${x.style === "italic" ? " italic" : ""}`).join("\n")));
        if (f.usage) card.append(h("div", "ds-sw-use", f.usage));
        this.token(card, f);
        grid.append(card);
      }
      sec.append(grid);
    }
    if (s.styles.length) {
      sec.append(this.sub(this.t("styles")));
      const list = h("div", "ds-styles ds-card sys");
      for (const st of s.styles) list.append(this.typeRow(st));
      sec.append(list);
    }
    return sec;
  }

  private typeRow(st: TypeStyle): HTMLElement {
    const row = h("div", "ds-trow");
    const meta = h("div", "ds-tmeta");
    meta.append(h("b", "", st.name), h("span", "", `${st.size} / ${st.lineHeight} · ${st.weight}${st.tracking !== "0em" && st.tracking !== "0" ? ` · ${st.tracking}` : ""}`), h("span", "", st.family));
    if (st.usage) meta.append(h("span", "ds-tuse", st.usage));
    const samples = h("div", "ds-tsamples");
    for (const text of [this.t("sample"), this.t("sampleZh")]) {
      const p = h("p", "ds-tsample", text);
      p.style.font = `var(${st.css})`;
      p.style.letterSpacing = `var(${st.css}-tracking)`;
      // Large styles shrink on phones so a word fits.
      p.style.fontSize = `min(${st.size}, 9vw)`;
      samples.append(p);
    }
    row.append(meta, samples);
    this.token(row, st);
    return row;
  }

  private space(): HTMLElement {
    const s = this.o.sys;
    const sec = h("section");
    sec.append(this.head(this.t("s.space")));
    if (s.spacing.length) {
      sec.append(this.sub(this.t("spacing")));
      const list = h("div", "ds-card ds-steps");
      for (const t of s.spacing) {
        const row = h("div", "ds-step");
        const bar = h("span", "ds-bar");
        bar.style.width = `min(100%, var(${t.css}))`;
        row.append(h("b", "", t.name), h("span", "ds-step-val", t.value), h("span", "ds-bar-track"));
        row.lastElementChild!.append(bar);
        this.token(row, t);
        list.append(row);
      }
      sec.append(list);
    }
    if (s.radii.length) {
      sec.append(this.sub(this.t("radii")));
      const grid = h("div", "ds-tiles");
      for (const t of s.radii) {
        const tile = h("div", "ds-tile");
        const box = h("div", "ds-radius");
        box.style.borderRadius = `var(${t.css})`;
        tile.append(box, h("b", "", t.name), h("span", "", t.value));
        this.token(tile, t);
        grid.append(tile);
      }
      sec.append(grid);
    }
    if (s.shadows.length) {
      sec.append(this.sub(this.t("shadows")));
      const grid = h("div", "ds-tiles ds-shadows sys");
      for (const t of s.shadows) {
        const tile = h("div", "ds-tile");
        const box = h("div", "ds-shadow");
        box.style.boxShadow = `var(${t.css})`;
        tile.append(box, h("b", "", t.name), h("code", "", t.dark && this.mode === "dark" ? t.dark : t.value));
        this.token(tile, t);
        grid.append(tile);
      }
      sec.append(grid);
    }
    if (s.breakpoints.length) {
      sec.append(this.sub(this.t("breakpoints")));
      const ruler = h("div", "ds-card ds-ruler");
      const max = Math.max(...s.breakpoints.map((b) => parseFloat(b.value) || 0), 1);
      for (const t of s.breakpoints) {
        const row = h("div", "ds-bp");
        const bar = h("span", "ds-bp-bar");
        bar.style.width = `${Math.max(4, ((parseFloat(t.value) || 0) / max) * 100)}%`;
        row.append(h("b", "", t.name), h("span", "ds-step-val", t.value), h("span", "ds-bar-track"));
        row.lastElementChild!.append(bar);
        this.token(row, t);
        ruler.append(row);
      }
      sec.append(ruler);
    }
    return sec;
  }

  private motion(): HTMLElement {
    const s = this.o.sys;
    const sec = h("section");
    sec.append(this.head(this.t("s.motion")));
    const ease = s.easings[0]?.css;
    const mid = s.durations[Math.floor(s.durations.length / 2)]?.css;
    const row = (t: Token, duration: string, easing: string) => {
      const el = h("div", "ds-mrow");
      const track = h("span", "ds-mtrack");
      const dot = h("span", "ds-mdot");
      dot.style.setProperty("--d", duration);
      dot.style.setProperty("--e", easing);
      track.append(dot);
      const play = h("button", "ds-iconb ds-play");
      play.type = "button";
      play.title = this.t("play");
      play.setAttribute("aria-label", `${this.t("play")}: ${t.name}`);
      play.innerHTML = SVG('<path d="M8 5v14l11-7z"/>');
      const go = () => {
        track.classList.remove("go");
        void track.offsetWidth;
        track.classList.add("go");
      };
      play.addEventListener("click", (e) => {
        e.stopPropagation();
        go();
      });
      el.addEventListener("pointerenter", () => {
        if (!this.commenting) go();
      });
      el.append(h("b", "", t.name), h("code", "ds-step-val", t.value), track, play);
      this.token(el, t);
      return el;
    };
    if (s.durations.length) {
      sec.append(this.sub(this.t("durations")));
      const list = h("div", "ds-card ds-steps");
      for (const t of s.durations) list.append(row(t, `var(${t.css})`, ease ? `var(${ease})` : "ease"));
      sec.append(list);
    }
    if (s.easings.length) {
      sec.append(this.sub(this.t("easings")));
      const list = h("div", "ds-card ds-steps");
      for (const t of s.easings) list.append(row(t, mid ? `max(400ms, var(${mid}))` : "600ms", `var(${t.css})`));
      sec.append(list);
    }
    return sec;
  }

  private components(): HTMLElement {
    const sec = h("section");
    const hd = this.head(this.t("s.components"));
    const seg = h("div", "ds-seg ds-widths");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", this.t("width"));
    for (const w of this.widths()) {
      const b = h("button", "ds-segb", w === "fill" ? this.t("fill") : w);
      b.type = "button";
      b.dataset.width = w;
      b.setAttribute("aria-pressed", String(w === this.width));
      b.addEventListener("click", () => {
        this.width = w;
        for (const x of seg.querySelectorAll<HTMLElement>(".ds-segb")) x.setAttribute("aria-pressed", String(x.dataset.width === w));
        this.layoutFrames();
        this.o.onView?.();
      });
      seg.append(b);
    }
    hd.append(seg);
    sec.append(hd);
    for (const c of this.o.sys.components) sec.append(this.component(c));
    return sec;
  }

  private frameSrc(c: Component, alone = false) {
    const p = `component/${c.id}`;
    return `${alone || !this.o.frameUrl ? this.o.kUrl(p) : this.o.frameUrl(p)}?theme=${this.mode}`;
  }

  private component(c: Component): HTMLElement {
    const card = h("article", "ds-comp ds-card");
    const head = h("div", "ds-comp-head");
    head.dataset.part = c.id;
    const titles = h("div", "ds-comp-titles");
    titles.append(h("h3", "ds-comp-title", c.title), h("code", "ds-comp-id", c.id));
    if (c.description) titles.append(h("p", "ds-note", c.description));
    const tools = h("div", "ds-comp-tools");
    for (const x of this.o.tools?.(c) ?? []) tools.append(x);
    const alone = h("a", "ds-iconb");
    alone.href = this.frameSrc(c, true);
    alone.target = "_blank";
    alone.rel = "noopener";
    alone.title = this.t("alone");
    alone.setAttribute("aria-label", `${this.t("alone")}: ${c.title}`);
    alone.innerHTML = SVG(ICON_ALONE);
    tools.append(alone);
    head.append(titles, tools);
    const stage = h("div", "ds-comp-stage");
    const box = h("div", "ds-comp-box");
    const frame = h("iframe", "ds-comp-frame");
    if (this.o.sandbox) frame.setAttribute("sandbox", this.o.sandbox);
    frame.title = c.title;
    frame.loading = "lazy";
    frame.src = this.frameSrc(c);
    box.append(frame);
    if (this.o.covers) {
      const cv = cover(c.id);
      const at = (e: PointerEvent | MouseEvent) => {
        const f = this.frames.get(c.id)!;
        const r = box.getBoundingClientRect();
        return { x: (e.clientX - r.left) / f.s, y: (e.clientY - r.top) / f.s };
      };
      cv.addEventListener("click", (e) => {
        const p = at(e);
        this.o.onCoverClick?.(c.id, p.x, p.y);
      });
      cv.addEventListener("pointermove", (e) => {
        if (e.pointerType !== "mouse") return;
        const p = at(e);
        this.o.onCoverHover?.(c.id, p.x, p.y);
      });
      cv.addEventListener("pointerleave", () => this.o.onCoverHover?.(null, 0, 0));
      box.append(cv);
    }
    stage.append(box);
    card.append(head, stage);
    const notes = this.o.sys.notes[c.id];
    if (notes?.trim()) {
      const md = h("div", "ds-md ds-comp-notes");
      md.innerHTML = markdown(notes);
      card.append(md);
    }
    this.frames.set(c.id, { c, card, stage, frame, w: 0, h: c.height ?? 240, s: 1 });
    frame.addEventListener("load", () => this.o.onFrameLoad?.(c.id));
    return card;
  }

  private layoutFrames() {
    for (const f of this.frames.values()) {
      const avail = Math.max(1, f.stage.clientWidth);
      const w = this.width === "fill" ? avail : Number(this.width);
      f.w = Math.round(w);
      f.s = Math.min(1, avail / w);
      const box = f.frame.parentElement!;
      box.style.width = `${w}px`;
      box.style.height = `${f.h}px`;
      box.style.transform = f.s < 1 ? `scale(${f.s})` : "";
      f.frame.style.width = `${w}px`;
      f.frame.style.height = `${f.h}px`;
      f.stage.style.height = `${Math.ceil(f.h * f.s)}px`;
      f.stage.classList.toggle("narrow", this.width !== "fill" && f.s >= 1);
    }
  }

  private assets(): HTMLElement {
    const sec = h("section");
    sec.append(this.head(this.t("s.assets")));
    const groups = new Map<string, Asset[]>();
    for (const a of this.o.sys.assets) groups.set(a.group, [...(groups.get(a.group) ?? []), a]);
    for (const [g, list] of groups) {
      if (g) sec.append(this.sub(g));
      const grid = h("div", "ds-assets");
      for (const a of list) {
        const tile = h("figure", "ds-asset ds-card");
        const pic = h("div", "ds-asset-pic");
        if (/revers|inverse|dark|white|反白/i.test(`${a.title} ${a.file}`)) pic.classList.add("on-dark");
        if (IMAGE.test(a.file)) {
          const img = h("img");
          img.src = this.o.url(a.file);
          img.alt = a.title;
          img.loading = "lazy";
          pic.append(img);
        } else pic.append(h("span", "ds-asset-ext", (a.file.split(".").pop() ?? "").toUpperCase()));
        const cap = h("figcaption");
        const dl = h("a", "ds-iconb");
        dl.href = this.o.url(a.file);
        dl.download = a.file.split("/").pop() ?? "";
        dl.title = this.t("download");
        dl.setAttribute("aria-label", `${this.t("download")}: ${a.title}`);
        dl.innerHTML = SVG(ICON_DOWN);
        const words = h("div", "ds-asset-words");
        words.append(h("b", "", a.title), h("code", "", a.file));
        if (a.note) words.append(h("span", "ds-sw-use", a.note));
        cap.append(words, dl);
        tile.append(pic, cap);
        this.register(tile, {
          key: `asset.${a.file}`,
          label: `${this.t("g.asset")} · ${a.title}`,
          detail: `asset ${a.file} ("${a.title}"${a.group ? `, group ${a.group}` : ""})${a.note ? `; note: ${a.note}` : ""}; listed in design-system.json assets`,
          data: { group: "asset", title: a.title },
        });
        grid.append(tile);
      }
      sec.append(grid);
    }
    return sec;
  }

  private use(): HTMLElement {
    const sec = h("section");
    sec.append(this.head(this.t("s.use"), this.t("use.lead")));
    const abs = (p: string) => new URL(this.o.kUrl(p), location.href).href;
    const css = abs("tokens.css");
    const first = this.o.sys.roles[0] ?? this.o.sys.palettes[0]?.tokens[0];
    const body = this.o.sys.styles.find((x) => x.name === "body") ?? this.o.sys.styles[0];
    const snippet = [
      `<link rel="stylesheet" href="${css}">`,
      `<style>`,
      `  body { ${[
        this.o.sys.roles.find((r) => /^(background|bg)$/.test(r.name)) ? `background: var(--color-${this.o.sys.roles.find((r) => /^(background|bg)$/.test(r.name))!.name});` : "",
        this.o.sys.roles.find((r) => /^(text|fg|ink)$/.test(r.name)) ? `color: var(--color-${this.o.sys.roles.find((r) => /^(text|fg|ink)$/.test(r.name))!.name});` : first ? `color: var(${first.css});` : "",
        body ? `font: var(${body.css});` : "",
      ].filter(Boolean).join(" ")} }`,
      `</style>`,
    ].join("\n");
    const card = h("div", "ds-card ds-use");
    const block = (label: string, text: string, href?: string) => {
      const wrap = h("div", "ds-use-row");
      const top = h("div", "ds-use-top");
      const l = href ? h("a", "ds-use-label", label) : h("span", "ds-use-label", label);
      if (href && l instanceof HTMLAnchorElement) {
        l.href = href;
        l.target = "_blank";
        l.rel = "noopener";
      }
      const b = h("button", "ds-iconb");
      b.type = "button";
      b.title = this.t("copy");
      b.setAttribute("aria-label", `${this.t("copy")}: ${label}`);
      b.innerHTML = SVG(ICON_COPY);
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        this.copy(text, label);
      });
      top.append(l, b);
      wrap.append(top, h("pre", "ds-code", text));
      return wrap;
    };
    card.append(block(this.t("use.css"), css, css), block("HTML", snippet), block(this.t("use.json"), abs("tokens.json"), abs("tokens.json")));
    sec.append(card);
    return sec;
  }

  // ---------------------------------------------------------------- state and events

  setMode(m: Mode) {
    if (m === this.mode) return;
    this.mode = m;
    this.applyMode();
    for (const f of this.frames.values()) {
      this.o.onFrameLoad?.(f.c.id);
      f.frame.src = this.frameSrc(f.c);
      const alone = f.card.querySelector<HTMLAnchorElement>(".ds-comp-tools a.ds-iconb:last-child");
      if (alone) alone.href = this.frameSrc(f.c, true);
    }
    this.o.onView?.();
  }

  /** The system's values for the mode, as its own CSS properties on the book. */
  private applyMode() {
    const st = this.root.style;
    for (const t of allTokens(this.o.sys)) {
      if (t.group === "type") {
        const ts = t as TypeStyle;
        st.setProperty(t.css, t.value);
        st.setProperty(`${t.css}-tracking`, ts.tracking);
      } else st.setProperty(t.css, this.mode === "dark" ? (t.dark ?? t.value) : t.value);
    }
    const role = (names: string[]) => this.o.sys.roles.find((r) => names.includes(r.name));
    const pick = (names: string[]) => {
      const r = role(names);
      return r ? `var(${r.css})` : "";
    };
    st.setProperty("--sys-bg", pick(["background", "bg", "canvas", "page"]) || pick(["surface"]) || (this.mode === "dark" ? "#151515" : "#fff"));
    st.setProperty("--sys-surface", pick(["surface", "surface-raised", "card"]) || "var(--sys-bg)");
    st.setProperty("--sys-fg", pick(["text", "fg", "ink", "foreground"]) || (this.mode === "dark" ? "#eee" : "#111"));
    st.setProperty("--sys-muted", pick(["text-muted", "muted", "text-secondary", "fg-muted"]) || "var(--sys-fg)");
    st.setProperty("--sys-line", pick(["border", "line", "divider", "outline"]) || "rgba(127,127,127,.25)");
    st.setProperty("--sys-accent", pick(["accent", "primary", "brand"]) || "var(--sys-fg)");
    const body = this.o.sys.styles.find((x) => x.name === "body");
    st.setProperty("--sys-font", body ? `var(--font-${body.family})` : this.o.sys.families[0] ? `var(${this.o.sys.families[0].css})` : "inherit");
    this.root.dataset.mode = this.mode;
    if (this.logo) {
      const src = this.o.url((this.mode === "dark" ? this.logo.dark : this.logo.light).file);
      if (this.logo.img.getAttribute("src") !== src) this.logo.img.src = src;
    }
    for (const b of this.root.querySelectorAll<HTMLElement>(".ds-nav .ds-segb")) b.setAttribute("aria-pressed", String(b.dataset.mode === this.mode));
    for (const sh of this.root.querySelectorAll<HTMLElement>(".ds-shadows .ds-tile")) {
      const t = this.o.sys.shadows.find((x) => x.path === sh.dataset.key);
      const code = sh.querySelector("code");
      if (t && code) code.textContent = this.mode === "dark" ? (t.dark ?? t.value) : t.value;
    }
  }

  /** The nav marks the section in view. */
  private spy() {
    const top = this.main.getBoundingClientRect().top + 80;
    let cur: Section = this.sectionsShown[0] ?? "cover";
    for (const id of this.sectionsShown) {
      const el = document.getElementById(`ds-${id}`);
      if (el && el.getBoundingClientRect().top <= top) cur = id;
    }
    for (const [id, a] of this.navLinks) a.toggleAttribute("aria-current", id === cur);
  }

  private copy(text: string, shown = text) {
    const done = () => this.toast(this.o.t("design-system.copied", { text: shown }));
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, () => this.toast(text));
    else this.toast(text);
  }

  toast(text: string) {
    this.toastEl.textContent = text;
    this.toastEl.classList.add("show");
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toastEl.classList.remove("show"), 1600);
  }

  private onClick = (e: MouseEvent) => {
    const target = e.target as Element;
    if (target.closest("button, a, .wp-cover")) return;
    const keyed = target.closest<HTMLElement>("[data-key]");
    const part = target.closest<HTMLElement>("[data-part]");
    if (this.commenting) {
      if (keyed) {
        const item = this.items.get(keyed.dataset.key!);
        if (!item) return;
        const r = keyed.getBoundingClientRect();
        const fx = Math.min(1, Math.max(0, Math.round(((e.clientX - r.left) / Math.max(1, r.width)) * 1000) / 1000));
        const fy = Math.min(1, Math.max(0, Math.round(((e.clientY - r.top) / Math.max(1, r.height)) * 1000) / 1000));
        this.o.onPick?.(item, fx, fy);
      } else if (part) this.o.onPickPart?.(part.dataset.part!);
      return;
    }
    if (keyed?.dataset.copy && !window.getSelection()?.toString()) this.copy(keyed.dataset.copy);
    this.o.onPress?.();
  };

  private onMessage = (e: MessageEvent) => {
    const m = e.data as { wpagesDs?: number; h?: number };
    if (!m || m.wpagesDs !== 1 || typeof m.h !== "number") return;
    const f = [...this.frames.values()].find((x) => x.frame.contentWindow === e.source);
    if (!f || f.c.height) return;
    const hgt = Math.max(60, Math.min(4000, Math.round(m.h)));
    if (hgt === f.h) return;
    f.h = hgt;
    this.layoutFrames();
    this.o.onView?.();
  };
}
