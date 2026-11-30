/**
 * What each Space's panel says about itself (src/renderer/panel/host.ts): the page it shows (the
 * library or a screen, how many screens there are and what each holds), the built-in pages open in
 * it and the one in front (passed on to the main process, which draws their tabs: `pages.report`),
 * and its look (its scheme and the tokens it paints). The bar draws the library entry, the Panel tab and its screens from it, and the window
 * takes the panel's look, so the bar, Settings and the client's cards wear the panel's theme.
 *
 * A message counts only from a panel frame of this page, on that Space's own origin. A Space's last
 * look is kept (this page's storage), so the window has it before the panel loads again.
 */
import { useSyncExternalStore } from "react";
import { connOfUrl } from "../../shared/scheme.ts";
import { space } from "./bridge.ts";

export type PanelLook = { scheme: "light" | "dark"; vars: Record<string, string> };
/** A screen's contents for the screen switcher (src/web/host-preview.ts): tiles' icons, widgets' frames. */
export type PreviewScreen = { name: string; tiles: { icon: string; title: string }[]; widgets: { w: number; h: number; title: string }[] };
export type PanelReport = { page: "library" | number | null; screens: number; look?: PanelLook; preview?: PreviewScreen[] };

const reports = new Map<string, PanelReport>();
const listeners = new Set<() => void>();
let version = 0;
const LOOK_KEY = (id: string) => `panel-look:${id.toLowerCase()}`;

const VAR = /^--[a-z0-9-]{1,40}$/;
/** A look as the panel sent it, or null: only custom properties with plain values. */
export function cleanLook(raw: unknown): PanelLook | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { scheme?: unknown; vars?: unknown };
  if (r.scheme !== "light" && r.scheme !== "dark") return null;
  const vars: Record<string, string> = {};
  if (r.vars && typeof r.vars === "object")
    for (const [k, v] of Object.entries(r.vars as Record<string, unknown>).slice(0, 80)) if (VAR.test(k) && typeof v === "string" && v.length < 120 && !/[;{}<>]|url\(/i.test(v)) vars[k] = v;
  return { scheme: r.scheme, vars };
}

/** The page a report names: "library", a screen's index, or null before the panel has its screens. */
export function cleanPage(raw: unknown): PanelReport["page"] {
  if (raw === "library") return "library";
  const n = typeof raw === "string" && /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
  return Number.isInteger(n) ? n : null;
}

/** A built-in page open in a panel (src/web/host-pages.ts), as its tab needs it. */
export type ReportedPage = { id: string; title: string; href: string };
const PAGE_ID = /^(?:builtin:[a-z]{1,16}|chat:[^\s#]{1,200})$/;
/** The pages a report names, bounded: at most 32, each with an id of a built-in or a chat, and its address on the panel's page. */
export function cleanPages(raw: unknown): ReportedPage[] {
  if (!Array.isArray(raw)) return [];
  const out: ReportedPage[] = [];
  for (const x of raw.slice(0, 32)) {
    const p = (x && typeof x === "object" ? x : {}) as { id?: unknown; title?: unknown; href?: unknown };
    if (typeof p.id !== "string" || !PAGE_ID.test(p.id) || out.some((o) => o.id === p.id)) continue;
    const href = typeof p.href === "string" && p.href.length <= 2000 && p.href.startsWith("/?page=") ? p.href : "";
    out.push({ id: p.id, title: str(p.title, 120), href });
  }
  return out;
}
const lastPages = new Map<string, string>();

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
const num = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo);
/** The screens' contents as the panel sent them, bounded: at most 100 screens, 24 tiles and 8 widgets each. */
export function cleanPreview(raw: unknown): PreviewScreen[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.slice(0, 100).map((x) => {
    const s = (x && typeof x === "object" ? x : {}) as { name?: unknown; tiles?: unknown; widgets?: unknown };
    const tiles = Array.isArray(s.tiles) ? s.tiles.slice(0, 24).map((t) => ({ icon: str((t as { icon?: unknown })?.icon, 2000), title: str((t as { title?: unknown })?.title, 120) })) : [];
    const widgets = Array.isArray(s.widgets) ? s.widgets.slice(0, 8).map((w) => ({ w: num((w as { w?: unknown })?.w, 0.1, 1), h: num((w as { h?: unknown })?.h, 60, 900), title: str((w as { title?: unknown })?.title, 120) })) : [];
    return { name: str(s.name, 80), tiles, widgets };
  });
}

function emit(): void {
  version++;
  for (const l of listeners) l();
}

export function lookOf(id: string | undefined): PanelLook | null {
  if (!id) return null;
  const r = reports.get(id.toLowerCase());
  if (r?.look) return r.look;
  try {
    return cleanLook(JSON.parse(localStorage.getItem(LOOK_KEY(id)) ?? "null"));
  } catch {
    return null;
  }
}

/** Each Space's panel's last language and voice language, as said (`lang voiceLang`). */
const lastLangs = new Map<string, string>();

if (typeof window !== "undefined")
  window.addEventListener("message", (e: MessageEvent) => {
    const id = connOfUrl(`${e.origin}/`);
    if (!id || !e.data || typeof e.data !== "object" || (e.data as { type?: unknown }).type !== "aispace-panel") return;
    // From a panel frame of this page, and the one of that Space.
    const frame = [...document.querySelectorAll<HTMLIFrameElement>(".dk-frame iframe")].find((f) => f.contentWindow === e.source);
    if (!frame || connOfUrl(frame.src) !== id) return;
    const d = e.data as { page?: unknown; screens?: unknown; look?: unknown; mode?: unknown; preview?: unknown; pages?: unknown; front?: unknown; doc?: unknown; lang?: unknown; voiceLang?: unknown };
    // The built-in pages open in it, once the panel has said: to the main process when they change (it draws their tabs).
    const pages = cleanPages(d.pages);
    const front = typeof d.front === "string" && pages.some((p) => p.id === d.front) ? d.front : null;
    const doc = typeof d.doc === "number" && Number.isFinite(d.doc) ? d.doc : 0;
    const said = JSON.stringify([pages, front, doc]);
    if (d.pages !== null && d.pages !== undefined && lastPages.get(id) !== said) {
      lastPages.set(id, said);
      void space.invoke("pages.report", id, pages, front, doc);
    }
    const look = cleanLook(d.look);
    const preview = cleanPreview(d.preview);
    reports.set(id, { page: cleanPage(d.page), screens: typeof d.screens === "number" && d.screens >= 0 && d.screens < 1000 ? Math.floor(d.screens) : 0, ...(look ? { look } : {}), ...(preview ? { preview } : {}) });
    if (look)
      try {
        localStorage.setItem(LOOK_KEY(id), JSON.stringify(look));
      } catch {
        /* the next start waits for the panel instead */
      }
    if (typeof d.mode === "string") void space.invoke("panel.mode", d.mode);
    // The panel's language and voice input language are the client's (one control each, in the panel's General).
    const said2 = `${String(d.lang)} ${String(d.voiceLang)}`;
    if (lastLangs.get(id) !== said2) {
      const first = !lastLangs.has(id);
      const was = lastLangs.get(id)?.split(" ") ?? [];
      lastLangs.set(id, said2);
      if ((d.lang === "zh" || d.lang === "en") && (first || was[0] !== d.lang)) void space.invoke("panel.lang", d.lang);
      if (typeof d.voiceLang === "string" && ["", "auto", "zh", "en", "ja", "ko"].includes(d.voiceLang) && (first || was[1] !== d.voiceLang)) void space.invoke("voice.set", { language: d.voiceLang as "" });
    }
    emit();
  });

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The selected Space's panel as it last said, re-rendering on every report. */
export function usePanelReport(id: string | undefined): PanelReport | undefined {
  useSyncExternalStore(subscribe, () => version);
  return id ? reports.get(id.toLowerCase()) : undefined;
}
