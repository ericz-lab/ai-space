/**
 * What each Space's panel says about itself (src/renderer/panel/host.ts): the page it shows (the
 * library or a screen, how many screens there are and what each holds) and its look (its scheme and the tokens it
 * paints). The bar draws the library entry, the Panel tab and its screens from it, and the window
 * takes the panel's look, so the bar, Preferences and the client's cards wear the panel's theme.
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

if (typeof window !== "undefined")
  window.addEventListener("message", (e: MessageEvent) => {
    const id = connOfUrl(`${e.origin}/`);
    if (!id || !e.data || typeof e.data !== "object" || (e.data as { type?: unknown }).type !== "aispace-panel") return;
    // From a panel frame of this page, and the one of that Space.
    const frame = [...document.querySelectorAll<HTMLIFrameElement>(".dk-frame iframe")].find((f) => f.contentWindow === e.source);
    if (!frame || connOfUrl(frame.src) !== id) return;
    const d = e.data as { page?: unknown; screens?: unknown; look?: unknown; mode?: unknown; preview?: unknown };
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
