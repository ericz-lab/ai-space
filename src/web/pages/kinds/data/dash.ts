/**
 * A dashboard on screen: the head, the filters, the blocks in a 12-column grid, the sources panel,
 * tooltips, "show data" per block and its CSV. Used by the pages port's page (public.ts) and the
 * app's viewer (index.ts), which adds comment mode through `commenting`, `onPick` and `find`.
 * Everything a comment can pin to carries `data-key`: a block (its id) or a mark inside it
 * (`<block>|<series or column>|<category or row>`).
 */
import {
  blockRows, compute, dataView, defaultFilters, filterOptions, filterQuery, formatDate, formatNumber, formatValue, hydrate,
  isoDate, problemOf, toDate, type Computed, type DashData, type DateRange, type FilterState, type Lang, type Problem, type Table, type Value,
} from "../../../../space/pages/kinds/data/engine.ts";
import type { Block, Column, Dash, Filter } from "../../../../space/pages/kinds/data/format.ts";
import { barChart, color, lineChart, pieChart, scatterChart, sparkline, xLabel, type ChartText } from "./charts.ts";
import { markdown } from "./markdown.ts";
import "./data.css";

export type T = (key: string, vars?: Record<string, string | number>) => string;

export type DashOptions = {
  host: HTMLElement;
  data: DashData;
  lang: Lang;
  t: T;
  /** The address of a path of the page (`_k/source/<id>`). */
  href(path: string): string;
  /** The pages port's page: a print button, and the title is the document's. */
  standalone?: boolean;
  /** The view moved: scrolled, resized, drawn again. */
  onChange?(): void;
  /** A press outside comment mode. */
  onPress?(): void;
  /** Comment mode: something with a `data-key` was clicked, at x/y (fractions of its box). */
  onPick?(target: HTMLElement | SVGElement, x: number, y: number): void;
  /** Kept from the last view of this page. */
  previous?: Saved;
};

export type Saved = { filters: FilterState; scroll: number; showData: string[] };

type BlockState = { b: Block; el: HTMLElement; body: HTMLElement; tools: HTMLElement; caption: HTMLElement; showData: boolean; width: number; sort?: { col: number; dir: 1 | -1 } };

const ICON = {
  sources: '<path d="M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3Z"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6"/><path d="M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>',
  print: '<path d="M7 9V4h10v5"/><rect x="4" y="9" width="16" height="8" rx="2"/><path d="M7 14h10v6H7z"/>',
  table: '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 10h16M4 15h16M10 5v14"/>',
  chart: '<path d="M5 19V10M12 19V5M19 19v-7"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const icon = (p: string) => `<svg class="dk-ic" viewBox="0 0 24 24" aria-hidden="true">${p}</svg>`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", html = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  return e;
}

export class Dashboard {
  readonly root: HTMLElement;
  readonly scroller: HTMLElement;
  readonly dash: Dash;
  private tables = new Map<string, Table>();
  private blocks = new Map<string, BlockState>();
  private state: FilterState;
  private panel: HTMLElement;
  private tip: HTMLElement;
  private hl: HTMLElement;
  private filtersEl: HTMLElement;
  private ro: ResizeObserver;
  private commentingOn = false;
  private accent = "#8b5cf6";
  private redrawQueued = new Set<string>();
  private raf = 0;

  constructor(private o: DashOptions) {
    this.dash = o.data.dash;
    for (const [id, w] of Object.entries(o.data.sources)) this.tables.set(id, hydrate(w));
    this.state = { ...defaultFilters(this.dash), ...(o.previous?.filters ?? {}) };
    this.root = el("div", "dk-root");
    this.scroller = el("div", "dk");
    const page = el("div", "dk-page");
    page.append(this.head());
    this.filtersEl = el("div", "dk-filters");
    this.filtersEl.setAttribute("role", "group");
    this.filtersEl.setAttribute("aria-label", o.t("data.filters"));
    page.append(this.filtersEl);
    const grid = el("div", "dk-grid");
    page.append(grid);
    this.scroller.append(page);
    this.panel = el("aside", "dk-panel");
    this.panel.hidden = true;
    this.tip = el("div", "dk-tip");
    this.tip.hidden = true;
    this.hl = el("div", "dk-hl");
    this.hl.hidden = true;
    this.root.append(this.scroller, this.panel, this.tip, this.hl);
    o.host.append(this.root);

    this.ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        const id = (e.target as HTMLElement).dataset.body!;
        const bs = this.blocks.get(id);
        const w = Math.round(e.contentRect.width);
        if (bs && w !== bs.width) {
          bs.width = w;
          this.queue(id);
        }
      }
    });
    for (const b of this.dash.blocks) grid.append(this.blockShell(b, o.previous?.showData.includes(b.id) ?? false));
    this.renderFilters();
    for (const id of this.blocks.keys()) this.queue(id);

    this.scroller.addEventListener("scroll", () => {
      this.hideTip();
      this.hl.hidden = true;
      o.onChange?.();
    }, { passive: true });
    this.root.addEventListener("pointermove", (e) => this.move(e));
    this.root.addEventListener("pointerleave", () => {
      this.hideTip();
      this.hl.hidden = true;
    });
    this.root.addEventListener("click", (e) => this.click(e), true);
    if (o.previous) requestAnimationFrame(() => (this.scroller.scrollTop = o.previous!.scroll));
  }

  // ------------------------------------------------------------ head and filters

  private head(): HTMLElement {
    const { t, data } = this.o;
    const d = this.dash;
    const head = el("header", "dk-head");
    const text = el("div", "dk-head-text");
    text.append(el("h1", "dk-title", esc(d.title || "")));
    if (d.description) text.append(el("p", "dk-desc", esc(d.description)));
    const meta: string[] = [];
    if (d.asOf) meta.push(esc(t("data.asOf", { date: this.dateText(d.asOf) })));
    if (d.sources.length) {
      const rows = Object.values(data.sources).reduce((a, w) => a + w.rows.length, 0);
      meta.push(esc(`${d.sources.map((s) => s.title).join(", ")} · ${this.rowsText(rows)}`));
    }
    if (meta.length) text.append(el("p", "dk-meta", meta.join(" · ")));
    const tools = el("div", "dk-tools");
    if (d.sources.length) {
      const src = el("button", "dk-btn", `${icon(ICON.sources)}<span>${esc(t("data.sources"))}</span>`);
      src.type = "button";
      src.addEventListener("click", () => this.toggleSources());
      tools.append(src);
    }
    if (this.o.standalone) {
      const print = el("button", "dk-btn dk-icon-only", icon(ICON.print));
      print.type = "button";
      print.title = t("data.print");
      print.setAttribute("aria-label", t("data.print"));
      print.addEventListener("click", () => window.print());
      tools.append(print);
    }
    head.append(text, tools);
    return head;
  }

  private dateText(s: string): string {
    const ms = toDate(s);
    return ms === null ? s : formatDate(ms, undefined, this.o.lang);
  }

  private rowsText(n: number): string {
    return n === 1 ? this.o.t("data.rows.one") : this.o.t("data.rows", { n: formatNumber(n, "integer", this.o.lang) });
  }

  private renderFilters() {
    const { t } = this.o;
    const box = this.filtersEl;
    box.replaceChildren();
    box.hidden = !this.dash.filters.length;
    for (const f of this.dash.filters) {
      const table = this.tables.get(f.source);
      if (!table) continue;
      const col = table.columns.find((c) => c.name === f.column);
      const label = f.label || col?.label || f.column;
      const wrap = el("div", `dk-f dk-f-${f.type}`);
      wrap.append(el("span", "dk-f-label", esc(label)));
      wrap.append(this.filterControl(f, table, col, label));
      box.append(wrap);
    }
    const base = defaultFilters(this.dash);
    if (this.dash.filters.some((f) => JSON.stringify(this.state[f.id] ?? null) !== JSON.stringify(base[f.id] ?? null))) {
      const reset = el("button", "dk-reset", esc(t("data.reset")));
      reset.type = "button";
      reset.addEventListener("click", () => {
        this.state = defaultFilters(this.dash);
        this.renderFilters();
        this.redrawAll();
      });
      box.append(reset);
    }
  }

  private setFilter(f: Filter, v: FilterState[string], rerender = true) {
    this.state[f.id] = v;
    if (rerender) this.renderFilters();
    else {
      // Keep the control (focus, caret); only the reset button may appear.
      const hasReset = !!this.filtersEl.querySelector(".dk-reset");
      const base = defaultFilters(this.dash);
      const differs = this.dash.filters.some((x) => JSON.stringify(this.state[x.id] ?? null) !== JSON.stringify(base[x.id] ?? null));
      if (hasReset !== differs) this.renderFilters();
    }
    for (const [id, bs] of this.blocks) if (bs.b.source === f.source) this.queue(id);
  }

  private filterControl(f: Filter, table: Table, col: Column | undefined, label: string): HTMLElement {
    const { t, lang } = this.o;
    const v = this.state[f.id] ?? null;
    const optText = (x: Value) => (col?.type === "date" && typeof x === "number" ? formatDate(x, undefined, lang) : String(x));
    const optVal = (x: Value) => (col?.type === "date" && typeof x === "number" ? isoDate(x) : String(x));
    if (f.type === "select") {
      const s = el("select", "dk-select");
      s.setAttribute("aria-label", label);
      s.append(new Option(t("data.all"), ""));
      for (const x of filterOptions(f, table)) s.append(new Option(optText(x), optVal(x)));
      s.value = typeof v === "string" ? v : "";
      s.addEventListener("change", () => this.setFilter(f, s.value || null));
      return s;
    }
    if (f.type === "search") {
      const i = el("input", "dk-input");
      i.type = "search";
      i.placeholder = t("data.search");
      i.setAttribute("aria-label", label);
      i.value = typeof v === "string" ? v : "";
      let timer = 0;
      i.addEventListener("input", () => {
        clearTimeout(timer);
        timer = window.setTimeout(() => this.setFilter(f, i.value.trim() || null, false), 180);
      });
      return i;
    }
    if (f.type === "date") {
      const r = (v as DateRange | null) ?? { from: null, to: null };
      const opts = filterOptions(f, table).filter((x): x is number => typeof x === "number");
      const box = el("div", "dk-range");
      const mk = (which: "from" | "to") => {
        const i = el("input", "dk-input dk-date");
        i.type = "date";
        i.setAttribute("aria-label", `${label}: ${t(which === "from" ? "data.from" : "data.to")}`);
        if (opts.length) {
          i.min = isoDate(opts[0]!).slice(0, 10);
          i.max = isoDate(opts.at(-1)!).slice(0, 10);
        }
        const cur = r[which];
        i.value = cur === null ? "" : isoDate(cur).slice(0, 10);
        i.addEventListener("change", () => {
          if (i.value && !i.validity.valid) return;
          const now = (this.state[f.id] as DateRange | null) ?? { from: null, to: null };
          const next = { ...now, [which]: i.value ? toDate(i.value) : null };
          this.setFilter(f, next.from === null && next.to === null ? null : next, false);
        });
        return i;
      };
      box.append(mk("from"), el("span", "dk-range-sep", "–"), mk("to"));
      return box;
    }
    // multi: pills for a few values, a list with checkboxes for many.
    const opts = filterOptions(f, table);
    const chosen = new Set(Array.isArray(v) ? v : opts.map(optVal));
    const toggle = (val: string) => {
      const next = new Set(chosen);
      if (next.has(val)) next.delete(val);
      else next.add(val);
      this.setFilter(f, next.size === opts.length ? null : [...next]);
    };
    if (opts.length <= 6) {
      const seg = el("div", "dk-pills");
      for (const x of opts) {
        const p = el("button", "dk-pill", esc(optText(x)));
        p.type = "button";
        p.setAttribute("aria-pressed", String(chosen.has(optVal(x))));
        p.addEventListener("click", () => toggle(optVal(x)));
        seg.append(p);
      }
      return seg;
    }
    const det = el("details", "dk-multi");
    det.dataset.filter = f.id;
    const summary = el("summary", "dk-select");
    summary.textContent = chosen.size === opts.length ? t("data.all") : chosen.size === 1 ? optText(opts.find((x) => chosen.has(optVal(x))) ?? "") : t("data.nSelected", { n: chosen.size });
    det.append(summary);
    const list = el("div", "dk-multi-list");
    const allRow = el("div", "dk-multi-all");
    const all = el("button", "", esc(t("data.all")));
    all.type = "button";
    all.addEventListener("click", () => this.setFilter(f, null));
    const none = el("button", "", esc(t("data.none")));
    none.type = "button";
    none.addEventListener("click", () => this.setFilter(f, []));
    allRow.append(all, none);
    list.append(allRow);
    for (const x of opts) {
      const lab = el("label", "dk-check");
      const cb = el("input");
      cb.type = "checkbox";
      cb.checked = chosen.has(optVal(x));
      cb.addEventListener("change", () => {
        toggle(optVal(x));
        for (const d of this.filtersEl.querySelectorAll<HTMLDetailsElement>(".dk-multi")) if (d.dataset.filter === f.id) d.open = true;
      });
      lab.append(cb, document.createTextNode(optText(x)));
      list.append(lab);
    }
    det.append(list);
    return det;
  }

  // ------------------------------------------------------------ blocks

  private blockShell(b: Block, showData: boolean): HTMLElement {
    const s = el("section", `dk-block dk-t-${b.type}`);
    s.style.setProperty("--span", String(b.span));
    s.dataset.key = b.id;
    s.dataset.name = b.title || this.o.t(`data.type.${b.type}`);
    s.dataset.val = "";
    s.id = `block-${b.id}`;
    const head = el("div", "dk-bhead");
    if (b.title) head.append(el("h2", "dk-btitle", esc(b.title)));
    const tools = el("div", "dk-btools");
    head.append(tools);
    s.append(head);
    if (b.note && b.type !== "text") s.append(el("p", "dk-bnote", esc(b.note)));
    const body = el("div", "dk-body");
    body.dataset.body = b.id;
    s.append(body);
    const caption = el("p", "dk-caption");
    s.append(caption);
    const bs: BlockState = { b, el: s, body, tools, caption, showData, width: 0 };
    this.blocks.set(b.id, bs);
    this.ro.observe(body);
    return s;
  }

  private queue(id: string) {
    this.redrawQueued.add(id);
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      const ids = [...this.redrawQueued];
      this.redrawQueued.clear();
      for (const i of ids) this.draw(i);
      this.o.onChange?.();
    });
  }

  private redrawAll() {
    for (const id of this.blocks.keys()) this.queue(id);
  }

  private problemText(p: Problem): string {
    const { t } = this.o;
    const vars: Record<string, string> = { source: p.source ?? "", column: p.column ?? "", field: p.field ?? "", want: p.want ? t(`data.want.${p.want}`) : "" };
    return t(`data.p.${p.code}`, vars);
  }

  /** The words for what a block computes: "Weekly sales · sum of Revenue by Week". */
  private what(b: Block, t: Table): string {
    const { t: tr } = this.o;
    const label = (n?: string) => (n ? (t.columns.find((c) => c.name === n)?.label ?? n) : "");
    if (b.type === "table") return label(b.group?.[0]) ? tr("data.by", { what: tr("data.type.table"), x: b.group!.map(label).join(", ") }) : "";
    if (b.type === "scatter") return `${label(b.x)} × ${label(b.y[0])}`;
    const agg = b.agg ?? (b.y.length ? "sum" : "count");
    let what = b.per ? tr("data.agg.per", { col: label(b.y[0]), per: label(b.per) }) : tr(`data.agg.${agg}`, { col: b.y.map(label).join(", ") });
    if (b.x) what = tr("data.by", { what, x: label(b.x) });
    if (b.group?.length) what += ` · ${b.group.map(label).join(", ")}`;
    return what;
  }

  private chartText(b: Block, t: Table, c: Computed): ChartText {
    const { lang } = this.o;
    const yCol = t.columns.find((x) => x.name === b.y[0]);
    const counting = (b.agg ?? (b.y.length ? "sum" : "count")) === "count" && !b.per;
    const fmt = b.format ?? (counting ? "integer" : yCol?.format);
    const unit = counting ? undefined : (b.unit ?? yCol?.unit);
    const xCol = c.kind === "points" ? c.xCol : undefined;
    return {
      lang,
      other: this.o.t("data.other"),
      y: (v) => formatNumber(v, fmt, lang, unit),
      yTick: (v) => formatNumber(v, fmt && /^percent/.test(fmt) ? fmt.replace(/:\d$/, "") : fmt, lang, undefined, true),
      ...(xCol ? { x: (v: number) => formatNumber(v, xCol.format, lang, xCol.unit), xTick: (v: number) => formatNumber(v, xCol.format, lang, undefined, true) } : {}),
    };
  }

  private draw(id: string) {
    const bs = this.blocks.get(id);
    if (!bs) return;
    const { b, body, tools, caption } = bs;
    const { t } = this.o;
    tools.replaceChildren();
    caption.textContent = "";
    body.className = "dk-body";
    if (b.type === "text") {
      body.innerHTML = `<div class="dk-md">${markdown(b.text ?? "")}</div>`;
      return;
    }
    const table = this.tables.get(b.source ?? "");
    const problem = problemOf(b, this.dash, (s) => this.tables.get(s)?.columns);
    if (problem || !table) {
      body.classList.add("dk-broken");
      const cols = problem?.code === "column" && table ? `<p class="dk-cols">${esc(t("data.columns"))}: ${table.columns.map((c) => `<code>${esc(c.name)}</code>`).join(" ")}</p>` : "";
      body.innerHTML = `<div class="dk-problem" role="note"><b>${esc(t("data.broken"))}</b><p>${esc(problem ? this.problemText(problem) : "")}</p>${cols}</div>`;
      bs.el.dataset.val = problem ? this.problemText(problem) : "";
      return;
    }
    const src = this.dash.sources.find((s) => s.id === b.source)!;
    caption.textContent = t("data.caption", { source: src.title, what: this.what(b, table) }).replace(/ · $/, "");
    let c: Computed;
    let rows;
    try {
      rows = blockRows(b, this.dash, table, this.state);
      c = compute(b, table, rows);
    } catch (e) {
      body.innerHTML = `<div class="dk-problem"><b>${esc(t("data.broken"))}</b><p>${esc(t("data.p.failed", { error: (e as Error).message }))}</p></div>`;
      return;
    }
    // Tools: show the data / the chart, download the computed rows.
    if (b.type !== "table") {
      const sw = el("button", "dk-tool", icon(bs.showData ? ICON.chart : ICON.table));
      sw.type = "button";
      const label = t(bs.showData ? "data.showChart" : "data.showData");
      sw.title = label;
      sw.setAttribute("aria-label", label);
      sw.setAttribute("aria-pressed", String(bs.showData));
      sw.addEventListener("click", () => {
        bs.showData = !bs.showData;
        this.draw(id);
        this.o.onChange?.();
      });
      tools.append(sw);
    }
    const q = filterQuery(this.dash, this.state).toString();
    const dl = el("a", "dk-tool", icon(ICON.download));
    dl.href = this.o.href(`_k/block/${b.id}.csv${q ? `?${q}` : ""}`);
    dl.setAttribute("download", `${b.id}.csv`);
    dl.title = t("data.downloadCsv");
    dl.setAttribute("aria-label", t("data.downloadCsv"));
    tools.append(dl);

    const empty = rows.length === 0 && b.type !== "stat";
    if (empty) {
      body.innerHTML = `<div class="dk-empty">${esc(t("data.empty"))}</div>`;
      bs.el.dataset.val = "";
      return;
    }
    if (bs.showData && b.type !== "table") {
      body.classList.add("dk-showdata");
      body.innerHTML = this.dataTable(b, c, table);
      return;
    }
    const w = Math.max(160, bs.width || body.clientWidth || 300);
    const text = this.chartText(b, table, c);
    const title = b.title || t(`data.type.${b.type}`);
    if (c.kind === "stat") body.innerHTML = this.statHtml(b, c, text, w);
    else if (c.kind === "table") body.innerHTML = this.tableHtml(b, c, bs);
    else if (c.kind === "points") {
      const h = b.height ?? 280;
      const colors = c.groups.map((g, i) => (b.group?.length === 1 ? this.slot(b.source!, b.group[0]!, g) : undefined) ?? i);
      body.innerHTML = this.legend(b, c.groups.map((g, i) => ({ key: g, name: g, i: colors[i]! })).filter((g) => g.key !== "")) + scatterChart(c, { b, w, h, text, title, colors });
    } else if (b.type === "pie") {
      const h = b.height ?? 220;
      const side = w >= 440;
      const size = side ? Math.min(h, w * 0.45) : Math.min(h, w);
      const colors = c.xs.map((x, i) => (typeof x === "string" || typeof x === "number" ? this.slot(b.source!, b.x!, c.xCol.type === "date" && typeof x === "number" ? isoDate(x) : String(x)) : undefined) ?? i);
      const pie = pieChart(c, { b, w: size, h: size, text, title, colors });
      const s = c.series[0];
      const items = c.xs.map((x, i) => {
        const v = s?.values[i] ?? null;
        const pct = pie.total && v ? new Intl.NumberFormat(this.o.lang === "zh" ? "zh-CN" : "en-US", { style: "percent", maximumFractionDigits: 1 }).format(Math.max(0, v) / pie.total) : "";
        const name = xLabel(x, c.xCol.type === "date", b.interval, text);
        const key = `${b.id}|${s?.key ?? ""}|${x === null ? "" : typeof x === "number" && c.xCol.type === "date" ? isoDate(x, b.interval) : x === "\u0000other" ? "other" : String(x)}`;
        return `<li class="dk-pl" data-key="${esc(key)}" data-name="${esc(name)}" data-val="${esc(`${text.y(v)}${pct ? ` (${pct})` : ""}`)}"><i style="background:${x === "\u0000other" ? "var(--dk-other)" : color(colors[i]!)}"></i><span class="dk-pl-name">${esc(name)}</span><span class="dk-pl-v">${esc(text.y(v))}</span><span class="dk-pl-p">${esc(pct)}</span></li>`;
      });
      body.innerHTML = `<div class="dk-pie${side ? " side" : ""}">${pie.svg}<ul class="dk-pie-legend">${items.join("")}</ul></div>`;
    } else {
      const h = b.height ?? 260;
      const colors = c.series.map((s, i) => (b.group?.length === 1 && b.y.length <= 1 ? this.slot(b.source!, b.group[0]!, s.key) : undefined) ?? i);
      const legend = c.series.length > 1 ? this.legend(b, c.series.map((s, i) => ({ key: s.key, name: s.name, i: colors[i]! }))) : "";
      body.innerHTML = legend + (b.type === "bar" ? barChart(c, { b, w, h: b.horizontal ? (b.height ?? Math.max(120, c.xs.length * (c.series.length > 1 && !b.stacked ? 20 * c.series.length + 12 : 38) + 30)) : h, text, title, colors }) : lineChart(c, { b, w, h, text, title, colors }));
    }
  }

  private slots = new Map<string, Map<string, number>>();

  /** A category's palette slot, the same in every chart: its place among the column's values (when there are at most 8). */
  private slot(source: string, column: string, value: string): number | undefined {
    const k = `${source}\u0001${column}`;
    let m = this.slots.get(k);
    if (!m) {
      m = new Map();
      const t = this.tables.get(source);
      const col = t?.columns.find((c) => c.name === column);
      if (t && col) {
        const vals = filterOptions({ column } as Filter, t);
        if (vals.length <= 8) vals.forEach((v, i) => m!.set(col.type === "date" && typeof v === "number" ? isoDate(v) : String(v), i));
      }
      this.slots.set(k, m);
    }
    return m.get(value);
  }

  private legend(b: Block, items: { key: string; name: string; i: number }[]): string {
    if (!items.length) return "";
    return `<div class="dk-legend">${items.map((s) => `<span class="dk-lg" data-key="${esc(`${b.id}|${s.key}`)}" data-name="${esc(s.name)}" data-val=""><i style="background:${color(s.i)}"></i>${esc(s.name)}</span>`).join("")}</div>`;
  }

  private statHtml(b: Block, c: Extract<Computed, { kind: "stat" }>, text: ChartText, w: number): string {
    const { t, lang } = this.o;
    const value = text.y(c.value);
    let delta = "";
    if (c.prev !== null && c.value !== null && c.xs.length > 1) {
      const diff = c.value - c.prev;
      const pct = c.prev !== 0 ? diff / Math.abs(c.prev) : null;
      const good = b.good ? (diff === 0 ? "flat" : (diff > 0) === (b.good === "up") ? "good" : "bad") : "flat";
      const arrow = diff > 0 ? "▲" : diff < 0 ? "▼" : "■";
      const amount = pct !== null ? formatNumber(Math.abs(pct), "percent:1", lang) : text.y(Math.abs(diff));
      const prevX = c.xs.at(-2) ?? null;
      const period = xLabel(prevX, c.xCol?.type === "date", b.interval, text);
      delta = `<div class="dk-delta ${good}"><span>${arrow} ${esc(amount)}</span> <span class="dk-delta-vs">${esc(t("data.vsPrev", { period }))} · ${esc(text.y(c.prev))}</span></div>`;
    }
    let target = "";
    if (b.target !== undefined && c.value !== null) {
      const share = b.target ? c.value / b.target : 0;
      target = `<div class="dk-target"><div class="dk-target-bar"><i style="width:${Math.min(100, Math.max(0, share * 100)).toFixed(1)}%"></i></div><span>${esc(t("data.ofTarget", { pct: formatNumber(share, "percent", lang) }))} · ${esc(t("data.vsTarget", { value: text.y(b.target) }))}</span></div>`;
    }
    const period = c.xs.length ? `<div class="dk-period">${esc(xLabel(c.xs.at(-1) ?? null, c.xCol?.type === "date", b.interval, text))}</div>` : "";
    const spark = c.spark.length > 1 ? sparkline(c.spark, Math.min(w, 320), 34) : "";
    return `<div class="dk-stat"><div class="dk-value" data-key="${esc(`${b.id}|value`)}" data-name="${esc(b.title || t("data.type.stat"))}" data-val="${esc(value)}">${esc(value)}</div>${period}${delta}${target}${spark}</div>`;
  }

  private tableHtml(b: Block, c: Extract<Computed, { kind: "table" }>, bs: BlockState): string {
    const { t, lang } = this.o;
    let rows = c.rows;
    if (bs.sort) {
      const { col, dir } = bs.sort;
      rows = [...rows].sort((a, z) => {
        const x = a[col] ?? null;
        const y = z[col] ?? null;
        if (x === null) return 1;
        if (y === null) return -1;
        return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })) * dir;
      });
    }
    const maxes = c.columns.map((col, i) => (col.bar ? Math.max(0, ...rows.map((r) => (typeof r[i] === "number" ? Math.abs(r[i] as number) : 0))) : 0));
    const cell = (v: Value, i: number) => {
      const col = c.columns[i]!;
      return formatValue(v, col.type, col.format, lang, undefined, col.unit);
    };
    const head = c.columns
      .map((col, i) => {
        const sorted = bs.sort?.col === i ? (bs.sort.dir === 1 ? "ascending" : "descending") : "none";
        return `<th class="${col.type === "number" ? "num" : ""}" aria-sort="${sorted}"><button type="button" class="dk-th" data-sort="${i}">${esc(col.label)}<span class="dk-sort">${sorted === "ascending" ? "↑" : sorted === "descending" ? "↓" : ""}</span></button></th>`;
      })
      .join("");
    const body = rows
      .map((r) => {
        const rowKey = String(r[0] ?? "");
        const rowName = cell(r[0] ?? null, 0);
        return `<tr>${r
          .map((v, i) => {
            const col = c.columns[i]!;
            const txt = cell(v, i);
            const bar = col.bar && typeof v === "number" && maxes[i] ? `<span class="dk-cellbar" style="width:${((Math.abs(v) / maxes[i]!) * 100).toFixed(1)}%"></span>` : "";
            return `<td class="${col.type === "number" ? "num" : ""}${bar ? " has-bar" : ""}" data-key="${esc(`${b.id}|${col.key}|${rowKey}`)}" data-name="${esc(i === 0 ? rowName : `${rowName} · ${col.label}`)}" data-val="${esc(txt)}">${bar}<span>${esc(txt)}</span></td>`;
          })
          .join("")}</tr>`;
      })
      .join("");
    const foot = c.totals
      ? `<tfoot><tr>${c.totals.map((v, i) => `<td class="${c.columns[i]!.type === "number" ? "num" : ""}">${i === 0 && v === null ? esc(t("data.total")) : v === null ? "" : esc(formatValue(v, c.columns[i]!.type, c.columns[i]!.format, lang, undefined, c.columns[i]!.unit))}</td>`).join("")}</tr></tfoot>`
      : "";
    const more = c.count > rows.length ? `<p class="dk-more">${esc(t("data.rowsOf", { n: formatNumber(rows.length, "integer", lang), total: formatNumber(c.count, "integer", lang) }))}</p>` : "";
    return `<div class="dk-tablewrap"><table class="dk-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody>${foot}</table></div>${more}`;
  }

  private dataTable(b: Block, c: Computed, _t: Table): string {
    const { lang, t } = this.o;
    const v = dataView(b, c, t("data.other"));
    const head = v.header.map((h, i) => `<th class="${v.types[i] === "number" ? "num" : ""}">${esc(h)}</th>`).join("");
    const rows = v.rows.map((r) => `<tr>${r.map((x, i) => `<td class="${v.types[i] === "number" ? "num" : ""}">${esc(formatValue(x, v.types[i]!, v.formats[i], lang, v.interval))}</td>`).join("")}</tr>`).join("");
    return `<div class="dk-tablewrap dk-datawrap"><table class="dk-table dk-raw"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div><p class="dk-more">${esc(this.rowsText(v.rows.length))}</p>`;
  }

  // ------------------------------------------------------------ sources

  toggleSources(open = this.panel.hidden) {
    const { t, data } = this.o;
    this.panel.hidden = !open;
    this.root.classList.toggle("panel-open", open);
    if (!open) return;
    const head = el("div", "dk-panel-head", `<h2>${esc(t("data.sourcesTitle"))}</h2>`);
    const close = el("button", "dk-tool", icon(ICON.close));
    close.type = "button";
    close.title = t("data.close");
    close.setAttribute("aria-label", t("data.close"));
    close.addEventListener("click", () => this.toggleSources(false));
    head.append(close);
    const list = el("div", "dk-panel-body");
    for (const s of this.dash.sources) {
      const w = data.sources[s.id];
      const used = this.dash.blocks.filter((b) => b.source === s.id).map((b) => `<a href="#block-${esc(b.id)}" data-goto="${esc(b.id)}">${esc(b.title || b.id)}</a>`);
      const cols = (w?.columns ?? []).map((c) => `<li><code>${esc(c.name)}</code><span class="dk-ctype">${esc(c.type)}</span>${c.label && c.label !== c.name ? `<span class="dk-clabel">${esc(c.label)}</span>` : ""}</li>`).join("");
      const sec = el("section", "dk-src");
      sec.innerHTML =
        `<h3>${esc(s.title)}</h3>` +
        (s.note ? `<p class="dk-src-note">${esc(s.note)}</p>` : "") +
        `<p class="dk-src-meta"><code>${esc(s.file)}</code> · ${esc(this.rowsText(w?.rows.length ?? 0))}${s.updated ? ` · ${esc(t("data.updated", { date: this.dateText(s.updated) }))}` : ""}</p>` +
        `<div class="dk-src-links"><a class="dk-btn sm" href="${esc(this.o.href(`_k/source/${s.id}`))}" download>${icon(ICON.download)}<span>${esc(t("data.download"))}</span></a>` +
        (s.link ? `<a class="dk-btn sm" href="${esc(s.link)}" target="_blank" rel="noopener noreferrer">${icon(ICON.link)}<span>${esc(t("data.openLink"))}</span></a>` : "") +
        `</div><details><summary>${esc(t("data.columns"))} (${w?.columns.length ?? 0})</summary><ul class="dk-cols-list">${cols}</ul></details>` +
        (used.length ? `<p class="dk-src-used">${esc(t("data.usedBy"))}: ${used.join(", ")}</p>` : "");
      list.append(sec);
    }
    list.addEventListener("click", (e) => {
      const a = (e.target as Element).closest<HTMLElement>("[data-goto]");
      if (!a) return;
      e.preventDefault();
      if (window.matchMedia("(max-width: 720px)").matches) this.toggleSources(false);
      this.blocks.get(a.dataset.goto!)?.el.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    this.panel.replaceChildren(head, list);
    close.focus();
  }

  // ------------------------------------------------------------ pointer: tooltips, comment mode

  private markAt(target: EventTarget | null): HTMLElement | SVGElement | null {
    const e = target instanceof Element ? target : null;
    const m = e?.closest<HTMLElement | SVGElement>(".dk-grid [data-key]");
    return m ?? null;
  }

  private move(e: PointerEvent) {
    if (this.commentingOn) {
      this.hideTip();
      const m = this.markAt(e.target);
      if (!m) {
        this.hl.hidden = true;
        return;
      }
      const r = m.getBoundingClientRect();
      const base = this.root.getBoundingClientRect();
      Object.assign(this.hl.style, { left: `${r.left - base.left - 2}px`, top: `${r.top - base.top - 2}px`, width: `${r.width + 4}px`, height: `${r.height + 4}px`, borderColor: this.accent });
      this.hl.classList.toggle("block", m.classList.contains("dk-block"));
      this.hl.hidden = false;
      return;
    }
    const tipEl = (e.target instanceof Element ? e.target : null)?.closest<HTMLElement | SVGElement>("[data-tip]");
    if (!tipEl || e.pointerType === "touch") {
      if (e.pointerType !== "touch") this.hideTip();
      return;
    }
    this.showTip(tipEl, e.clientX, e.clientY);
  }

  private showTip(m: Element, cx: number, cy: number) {
    const lines = (m.getAttribute("data-tip") ?? "").split("\n");
    this.tip.innerHTML = `<b>${esc(lines[0] ?? "")}</b>${lines.slice(1).map((l) => `<span>${esc(l)}</span>`).join("")}`;
    this.tip.hidden = false;
    const base = this.root.getBoundingClientRect();
    const tw = this.tip.offsetWidth;
    const th = this.tip.offsetHeight;
    let x = cx - base.left + 14;
    let y = cy - base.top - th - 10;
    if (x + tw > base.width - 8) x = cx - base.left - tw - 14;
    if (y < 8) y = cy - base.top + 18;
    this.tip.style.transform = `translate(${Math.round(Math.max(8, x))}px, ${Math.round(y)}px)`;
    m.classList.add("dk-on");
    this.tipOn?.classList.remove("dk-on");
    if (this.tipOn !== m) this.tipOn = m;
  }

  private tipOn: Element | null = null;

  private hideTip() {
    this.tip.hidden = true;
    this.tipOn?.classList.remove("dk-on");
    this.tipOn = null;
  }

  private click(e: MouseEvent) {
    const target = e.target instanceof Element ? e.target : null;
    if (this.commentingOn) {
      const inGrid = target?.closest(".dk-grid");
      if (!inGrid) return;
      e.preventDefault();
      e.stopPropagation();
      const m = this.markAt(target);
      if (!m) return;
      const r = m.getBoundingClientRect();
      const fx = r.width ? Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) : 0.5;
      const fy = r.height ? Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) : 0.5;
      this.o.onPick?.(m, fx, fy);
      return;
    }
    const sortBtn = target?.closest<HTMLElement>("[data-sort]");
    if (sortBtn) {
      const id = sortBtn.closest<HTMLElement>(".dk-block")?.dataset.key;
      const bs = id ? this.blocks.get(id) : undefined;
      if (bs) {
        const col = Number(sortBtn.dataset.sort);
        bs.sort = bs.sort?.col === col ? (bs.sort.dir === -1 ? { col, dir: 1 } : undefined) : { col, dir: -1 };
        this.draw(bs.b.id);
        this.o.onChange?.();
      }
      return;
    }
    // A tap shows a mark's tooltip on touch screens.
    const tipEl = target?.closest("[data-tip]");
    if (tipEl && window.matchMedia("(hover: none)").matches) {
      this.showTip(tipEl, e.clientX, e.clientY);
      return;
    }
    if (!target?.closest("button, a, input, select, summary, label, details")) this.o.onPress?.();
  }

  set commenting(on: boolean) {
    this.commentingOn = on;
    this.root.classList.toggle("commenting", on);
    this.root.style.setProperty("--dk-accent", this.accent);
    if (!on) this.hl.hidden = true;
  }

  setAccent(c: string) {
    this.accent = c;
    this.root.style.setProperty("--dk-accent", c);
  }

  // ------------------------------------------------------------ for comments

  block(id: string): Block | undefined {
    return this.blocks.get(id)?.b;
  }

  /** The element of a key now on screen (a block or a mark), or null. */
  find(key: string): HTMLElement | SVGElement | null {
    for (const m of this.root.querySelectorAll<HTMLElement | SVGElement>(".dk-grid [data-key]")) if (m.dataset.key === key) return m;
    return null;
  }

  /** A block by its title (a block whose id changed). */
  byTitle(title: string): Block | undefined {
    return title ? this.dash.blocks.find((b) => b.title === title) : undefined;
  }

  blockEl(id: string): HTMLElement | undefined {
    return this.blocks.get(id)?.el;
  }

  sourceOf(b: Block) {
    return this.dash.sources.find((s) => s.id === b.source);
  }

  reveal(e: Element) {
    const r = e.getBoundingClientRect();
    const s = this.scroller.getBoundingClientRect();
    if (r.top >= s.top + 8 && r.bottom <= s.bottom - 8) return;
    this.scroller.scrollBy({ top: r.top - s.top - Math.max(24, (s.height - r.height) / 2), behavior: "smooth" });
  }

  save(): Saved {
    return { filters: { ...this.state }, scroll: this.scroller.scrollTop, showData: [...this.blocks.values()].filter((b) => b.showData).map((b) => b.b.id) };
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.root.remove();
  }
}
