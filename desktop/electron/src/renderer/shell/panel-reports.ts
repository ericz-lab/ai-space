/**
 * What each Space's panel says about itself (src/renderer/panel/host.ts): the built-in pages open in
 * it and the one in front (passed on to the main process, which draws their tabs: `pages.report`),
 * its look (its scheme and the tokens it paints), and its languages. The window takes the panel's
 * look, so the bar, Settings and the client's cards wear the panel's theme.
 *
 * A message counts only from a panel frame of this page, on that Space's own origin. A Space's last
 * look is kept (this page's storage), so the window has it before the panel loads again.
 */
import { useSyncExternalStore } from "react";
import { cleanLook, type PanelLook } from "../../shared/panel-look.ts";
import { connOfUrl } from "../../shared/scheme.ts";
import { space } from "./bridge.ts";

export type PanelReport = { look?: PanelLook };

const reports = new Map<string, PanelReport>();
const listeners = new Set<() => void>();
let version = 0;
const LOOK_KEY = (id: string) => `panel-look:${id.toLowerCase()}`;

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

/** Keeps a Space's look for the next start (one a view of the shell said, through the main process; a frame's is kept as it comes). */
export function keepLook(id: string, look: PanelLook): void {
  try {
    localStorage.setItem(LOOK_KEY(id), JSON.stringify(look));
  } catch {
    /* the next start waits for the panel instead */
  }
}

/** Each Space's panel's last voice language, as said. */
const lastVoiceLangs = new Map<string, string>();

if (typeof window !== "undefined")
  window.addEventListener("message", (e: MessageEvent) => {
    const id = connOfUrl(`${e.origin}/`);
    if (!id || !e.data || typeof e.data !== "object" || (e.data as { type?: unknown }).type !== "aispace-panel") return;
    // From a panel frame of this page, and the one of that Space.
    const frame = [...document.querySelectorAll<HTMLIFrameElement>(".dk-frame iframe")].find((f) => f.contentWindow === e.source);
    if (!frame || connOfUrl(frame.src) !== id) return;
    const d = e.data as { look?: unknown; mode?: unknown; pages?: unknown; front?: unknown; doc?: unknown; lang?: unknown; voiceLang?: unknown };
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
    reports.set(id, look ? { look } : {});
    if (look) keepLook(id, look);
    if (typeof d.mode === "string") void space.invoke("panel.mode", d.mode);
    // The panel's language and voice input language are the client's (one control each, in the panel's General).
    // The language is said once per change (host.ts), so each one said counts.
    if (d.lang === "zh" || d.lang === "en") void space.invoke("panel.lang", d.lang);
    if (typeof d.voiceLang === "string" && lastVoiceLangs.get(id) !== d.voiceLang) {
      lastVoiceLangs.set(id, d.voiceLang);
      if (["", "auto", "zh", "en", "ja", "ko"].includes(d.voiceLang)) void space.invoke("voice.set", { language: d.voiceLang as "" });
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
