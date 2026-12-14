/**
 * The reading view of a document, the same on the pages port and in the app's viewer: tabs, an
 * outline with scroll-spy, deep links (`#<tab>` and `#<tab>/<heading>`), code blocks with copy,
 * tables that scroll sideways, print. Nothing about comments: the app's kind (index.ts) adds
 * those on top through `blockEl`, `show` and the scroller.
 */
import { dirOf, joinPath, slugify, type DocView } from "../../../../space/pages/kinds/docs/format.ts";
import { renderMarkdown, type MdBlock, type MdHeading } from "../../../../space/pages/kinds/docs/markdown.ts";
import "./docs.css";

export type ReaderOptions = {
  host: HTMLElement;
  doc: DocView;
  text(key: string): string;
  /** A file of the page (an image, a linked file) by its path in the page. */
  fileUrl(path: string): string;
  /** A tab's Markdown source (`_k/md/<tab>`). */
  mdUrl(tab: string): string;
  /** The address to share for a hash (`#tab/slug`). */
  linkUrl(hash: string): string;
  print(): void;
  /** A short notice; without it the reader shows its own. */
  toast?(text: string): void;
  /** Where to start: a tab, its scroll positions by tab, or a hash. */
  tab?: string;
  scroll?: Record<string, number>;
  hash?: string;
  /** What is on screen moved (scroll, another tab, a resize, an image loaded). */
  onView?(): void;
  /** The reader moved to a tab or heading (to keep the address's hash). */
  onNavigate?(hash: string): void;
};

export type TabView = { id: string; title: string; file: string; el: HTMLElement; blocks: MdBlock[]; headings: MdHeading[] };

const ICONS = {
  list: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  print: '<path d="M7 9V4h10v5M7 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2"/><path d="M7 14h10v6H7z"/>',
  download: '<path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19h14"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
};
const svg = (d: string) => `<svg class="dc-ic" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, html = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (html) e.innerHTML = html;
  return e;
}

/** `#tab/slug` -> its parts (decoded); undefined for an empty hash. */
export function parseHash(hash: string): { tab: string; slug?: string } | undefined {
  const s = hash.replace(/^#/, "");
  if (!s) return undefined;
  let d = s;
  try {
    d = decodeURIComponent(s);
  } catch {}
  const k = d.indexOf("/");
  return k < 0 ? { tab: d } : { tab: d.slice(0, k), slug: d.slice(k + 1) };
}

export class Reader {
  readonly root: HTMLElement;
  /** The scrolling column (the content). */
  readonly scroller: HTMLElement;
  readonly paper: HTMLElement;
  readonly tabs: TabView[] = [];
  tab: string;
  private scrolls: Record<string, number>;
  private tabList: HTMLElement;
  private strip: HTMLElement;
  private barTitle: HTMLElement;
  private frame = 0;
  private resize: ResizeObserver;
  private gone = false;

  constructor(private o: ReaderOptions) {
    const t = o.text;
    const doc = o.doc;
    this.scrolls = { ...(o.scroll ?? {}) };
    this.root = h("div", { class: "dk" });
    if (doc.tabs.length > 1) this.root.classList.add("dc-multi");

    // The side column: tabs with the open tab's outline under it, and the tools.
    const side = h("aside", { class: "dc-side", "aria-label": t("docs.contents") });
    const sideIn = h("div", { class: "dc-side-in" });
    const sideHead = h("div", { class: "dc-side-head" });
    sideHead.append(h("span", { class: "dc-side-title" }), h("button", { type: "button", class: "dc-btn dc-icon dc-close", "aria-label": t("docs.close"), title: t("docs.close") }, svg(ICONS.x)));
    sideHead.firstElementChild!.textContent = doc.tabs.length > 1 ? t("docs.tabs") : t("docs.contents");
    this.tabList = h("nav", { class: "dc-nav", "aria-label": t("docs.tabs") });
    const tools = h("div", { class: "dc-tools" });
    const dl = h("a", { class: "dc-btn", download: "" }, `${svg(ICONS.download)}<span>${esc(t("docs.download"))}</span>`);
    const pr = h("button", { type: "button", class: "dc-btn" }, `${svg(ICONS.print)}<span>${esc(t("docs.print"))}</span>`);
    pr.addEventListener("click", () => o.print());
    tools.append(dl, pr);
    sideIn.append(sideHead, this.tabList, tools);
    side.append(sideIn);

    // The content: a bar on narrow screens (contents button, tabs), then the paper.
    this.scroller = h("div", { class: "dc-main" });
    const bar = h("div", { class: "dc-bar" });
    const menu = h("button", { type: "button", class: "dc-btn dc-icon", "aria-label": t("docs.open"), title: t("docs.open") }, svg(ICONS.list));
    this.barTitle = h("span", { class: "dc-bar-title" });
    this.strip = h("div", { class: "dc-strip", role: "tablist", "aria-label": t("docs.tabs") });
    bar.append(menu, doc.tabs.length > 1 ? this.strip : this.barTitle);
    this.paper = h("article", { class: "dc-paper" });
    const head = h("header", { class: "dc-head" });
    head.append(h("h1", { class: "dc-title" }));
    head.firstElementChild!.textContent = doc.title;
    if (doc.subtitle) head.append(Object.assign(h("p", { class: "dc-sub" }), { textContent: doc.subtitle }));
    const meta = [doc.author, doc.date].filter(Boolean).join(" · ");
    if (meta) head.append(Object.assign(h("p", { class: "dc-meta" }), { textContent: meta }));
    this.barTitle.textContent = doc.title;
    this.paper.append(head);
    this.scroller.append(bar, this.paper);
    const scrim = h("div", { class: "dc-scrim" });
    this.root.append(side, this.scroller, scrim);

    const open = (on: boolean) => this.root.classList.toggle("dc-drawer", on);
    menu.addEventListener("click", () => open(true));
    sideHead.querySelector(".dc-close")!.addEventListener("click", () => open(false));
    scrim.addEventListener("click", () => open(false));

    const files = new Map(doc.tabs.map((x) => [x.file, x.id]));
    for (const tab of doc.tabs) {
      const base = dirOf(tab.file);
      const r = renderMarkdown(tab.md, {
        tab: tab.id,
        link: (href, image) => {
          const [path, frag] = splitHref(href);
          const p = joinPath(base, decode(path));
          if (p === null) return null;
          if (!image && files.has(p)) return { href: `#${files.get(p)}${frag ? `/${slugify(decode(frag))}` : ""}` };
          return { href: o.fileUrl(p), external: !image };
        },
      });
      const el = h("section", { class: "dc-tab", "data-tab": tab.id });
      el.hidden = true;
      el.append(Object.assign(h("h1", { class: "dc-print-tab" }), { textContent: tab.title }));
      const body = h("div", { class: "dc-body" });
      body.innerHTML = r.html || `<p class="dc-empty">${esc(t("docs.empty"))}</p>`;
      el.append(body);
      this.paper.append(el);
      this.tabs.push({ id: tab.id, title: tab.title, file: tab.file, el, blocks: r.blocks, headings: r.headings });
      this.decorate(tab.id, body);
    }

    for (const tv of this.tabs) {
      const b = h("button", { type: "button", class: "dc-tabbtn", role: "tab", "data-tab": tv.id });
      b.textContent = tv.title;
      b.addEventListener("click", () => this.go(`#${tv.id}`));
      this.strip.append(b);
    }

    this.root.addEventListener("click", this.onClick);
    this.scroller.addEventListener("scroll", this.onScroll, { passive: true });
    this.paper.addEventListener("load", () => o.onView?.(), true);
    this.resize = new ResizeObserver(() => this.view());
    this.resize.observe(this.scroller);
    this.resize.observe(this.paper);
    o.host.append(this.root);

    const at = o.hash ? parseHash(o.hash) : undefined;
    const first = at && this.tabs.some((x) => x.id === at.tab) ? at.tab : o.tab && this.tabs.some((x) => x.id === o.tab) ? o.tab : this.tabs[0]!.id;
    this.tab = "";
    this.downloadLink = dl;
    this.show(first, { slug: at?.slug, keep: !at?.slug });
  }

  private downloadLink: HTMLAnchorElement;

  private updateTools() {
    const tv = this.current();
    this.downloadLink.href = this.o.mdUrl(tv.id);
    this.downloadLink.setAttribute("download", tv.file.split("/").pop()!);
  }

  private toastTimer = 0;
  private toast(text: string) {
    if (this.o.toast) return this.o.toast(text);
    let el = this.root.querySelector<HTMLElement>(".dc-toast");
    if (!el) {
      el = h("div", { class: "dc-toast", role: "status" });
      this.root.append(el);
    }
    el.textContent = text;
    el.classList.add("show");
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => el!.classList.remove("show"), 1600);
  }

  current(): TabView {
    return this.tabs.find((x) => x.id === this.tab) ?? this.tabs[0]!;
  }

  /** A block's element in a tab by its address. */
  blockEl(tab: string, addr: string): HTMLElement | null {
    const tv = this.tabs.find((x) => x.id === tab);
    if (!tv) return null;
    for (const e of tv.el.querySelectorAll<HTMLElement>("[data-b]")) if (e.dataset.b === addr) return e;
    return null;
  }

  /** Copy buttons on code, links on headings, words in callouts. */
  private decorate(tab: string, body: HTMLElement) {
    const t = this.o.text;
    for (const bar of body.querySelectorAll<HTMLElement>(".dc-code-bar")) {
      const b = h("button", { type: "button", class: "dc-btn dc-copy", title: t("docs.copy") }, `${svg(ICONS.copy)}<span>${esc(t("docs.copy"))}</span>`);
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        const code = bar.parentElement!.querySelector("pre")!.textContent ?? "";
        void copy(code).then((ok) => {
          if (!ok) return;
          b.classList.add("done");
          b.querySelector("span")!.textContent = t("docs.copied");
          setTimeout(() => {
            b.classList.remove("done");
            b.querySelector("span")!.textContent = t("docs.copy");
          }, 1400);
        });
      });
      bar.append(b);
    }
    for (const hd of body.querySelectorAll<HTMLElement>("h1[data-slug],h2[data-slug],h3[data-slug],h4[data-slug]")) {
      const b = h("button", { type: "button", class: "dc-hlink", "aria-label": t("docs.link"), title: t("docs.link") }, svg(ICONS.link));
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        const hash = `#${tab}/${hd.dataset.slug}`;
        this.go(hash);
        const url = this.o.linkUrl(hash);
        void copy(url).then((ok) => this.toast(ok ? t("docs.linkCopied") : url));
      });
      hd.append(b);
    }
    for (const p of body.querySelectorAll<HTMLElement>(".dc-alert-t")) if (!p.textContent) p.textContent = t(`docs.alert.${p.dataset.alert}`);
    for (const a of body.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) this.inDoc(a, a.getAttribute("href")!);
  }

  /** A link inside the document: followed here, while its address (new tab, copy) is the page's own. */
  private inDoc(a: HTMLAnchorElement, hash: string) {
    a.dataset.hash = hash;
    a.href = this.o.linkUrl(hash);
  }

  /** Follow a `#tab` or `#tab/slug` link. */
  go(hash: string) {
    const at = parseHash(hash);
    if (!at || !this.tabs.some((x) => x.id === at.tab)) return;
    this.root.classList.remove("dc-drawer");
    this.show(at.tab, { slug: at.slug, smooth: at.tab === this.tab, keep: !at.slug });
    this.o.onNavigate?.(at.slug ? `#${at.tab}/${at.slug}` : `#${at.tab}`);
  }

  /** Show a tab (keeping each tab's scroll), optionally at a heading or note. */
  show(tab: string, opts: { slug?: string; smooth?: boolean; keep?: boolean } = {}) {
    if (tab !== this.tab) {
      if (this.tab) this.scrolls[this.tab] = this.scroller.scrollTop;
      this.tab = tab;
      for (const tv of this.tabs) tv.el.hidden = tv.id !== tab;
      for (const b of this.strip.children) b.setAttribute("aria-selected", String((b as HTMLElement).dataset.tab === tab));
      this.renderNav();
      this.updateTools();
      this.scroller.scrollTop = opts.keep ? (this.scrolls[tab] ?? 0) : 0;
      (this.strip.querySelector('[aria-selected="true"]') as HTMLElement | null)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
    if (opts.slug) {
      const target = this.current().el.querySelector<HTMLElement>(`[data-slug="${cssEsc(opts.slug)}"]`);
      if (target) this.scrollTo(target, opts.smooth ? "smooth" : "auto", "top");
    }
    this.spy();
    this.view();
  }

  /** Scroll the content so an element is in view (at the top for headings, in the middle for blocks). */
  scrollTo(el: HTMLElement, behavior: ScrollBehavior = "auto", where: "top" | "center" = "center") {
    const box = this.scroller.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const bar = (this.scroller.querySelector(".dc-bar") as HTMLElement).offsetHeight;
    const top = this.scroller.scrollTop + r.top - box.top;
    const y = where === "top" ? top - bar - 20 : top - (box.height - r.height) / 2;
    this.scroller.scrollTo({ top: Math.max(0, y), behavior });
  }

  /** Each tab, and under the open one its outline. */
  private renderNav() {
    const multi = this.tabs.length > 1;
    this.tabList.replaceChildren();
    for (const tv of this.tabs) {
      const open = tv.id === this.tab;
      if (multi) {
        const a = h("a", { class: "dc-navtab" });
        this.inDoc(a, `#${tv.id}`);
        a.textContent = tv.title;
        if (open) a.setAttribute("aria-current", "page");
        this.tabList.append(a);
      }
      if (!open) continue;
      const hs = outline(tv.headings);
      if (!hs.length) continue;
      const ul = h("ul", { class: `dc-outline${multi ? " in-tab" : ""}` });
      const min = Math.min(...hs.map((x) => x.level));
      for (const x of hs) {
        const li = h("li", { class: `lv${x.level - min}` });
        const a = h("a", { "data-slug": x.slug });
        this.inDoc(a, `#${tv.id}/${x.slug}`);
        a.textContent = x.text;
        li.append(a);
        ul.append(li);
      }
      this.tabList.append(ul);
    }
  }

  private onClick = (e: MouseEvent) => {
    if (e.defaultPrevented) return;
    const a = (e.target as Element).closest?.("a[data-hash]") as HTMLAnchorElement | null;
    if (!a || !this.root.contains(a) || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    this.go(a.dataset.hash!);
  };

  private onScroll = () => {
    this.view();
    if (!this.frame) this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.spy();
    });
  };

  private view() {
    if (!this.gone) this.o.onView?.();
  }

  /** Mark the outline entry of the heading the reader is in. */
  private spy() {
    const tv = this.current();
    const box = this.scroller.getBoundingClientRect();
    const bar = (this.scroller.querySelector(".dc-bar") as HTMLElement).offsetHeight;
    let at = "";
    for (const hd of tv.el.querySelectorAll<HTMLElement>("[data-slug]")) {
      if (!/^H[1-6]$/.test(hd.tagName)) continue;
      if (hd.getBoundingClientRect().top - box.top <= bar + Math.min(160, box.height / 4)) at = hd.dataset.slug!;
      else break;
    }
    const end = this.scroller.scrollTop + this.scroller.clientHeight >= this.scroller.scrollHeight - 4;
    const links = [...this.tabList.querySelectorAll<HTMLElement>(".dc-outline a")];
    if (end && links.length) at = links[links.length - 1]!.dataset.slug!;
    for (const a of links) a.classList.toggle("on", a.dataset.slug === at);
  }

  scrollState(): Record<string, number> {
    return { ...this.scrolls, [this.tab]: this.scroller.scrollTop };
  }

  destroy() {
    this.gone = true;
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    this.root.remove();
  }
}

/** The headings the outline lists: levels 1 to 3, without a tab's lone top title. */
function outline(hs: MdHeading[]): MdHeading[] {
  const ones = hs.filter((x) => x.level === 1);
  const list = ones.length === 1 && hs[0]?.level === 1 && hs.length > 1 ? hs.slice(1) : hs;
  return list.filter((x) => x.level <= 3);
}

function splitHref(href: string): [string, string] {
  const k = href.indexOf("#");
  const path = (k < 0 ? href : href.slice(0, k)).replace(/\?.*$/, "");
  return [path, k < 0 ? "" : href.slice(k + 1)];
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function cssEsc(s: string): string {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&");
}

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
