/**
 * The new shell as a Space's panel in this window (docs/electron-desktop.md#a-space-with-the-new-shell): the Space's
 * own page, in a view of its session with no bridge, as an app's tab is. Here: which addresses are
 * that page, and what the client and the page tell each other without a bridge. The client runs a
 * script in the page, as DevTools would: the page's saved mode and language become the client's
 * (`takeScript`), and the page's look, mode and languages are read, once and at each change
 * (`watchScript`); what it says is checked here (`readSay`), as any page's word. Pure.
 */
import type { ClientMic } from "../../../../src/web/mic.ts";
import { origin, parseUrl, sameOrigin } from "../core/url.ts";
import { cleanLook, type PanelLook } from "./panel-look.ts";

/** The shell's view of a Space, where a tab's id is asked for. */
export const SHELL_TAB = "shell";

const SHELL_PATHS: ReadonlySet<string> = new Set(["", "/", "/index.html", "/next"]);
/** The old panel at its own address, one step away in the same page (src/web/front.ts). */
const CLASSIC_PATH = "/classic";

/** An address of the shell itself, on the Space's origin. */
export function isShellPage(url: string, space: string): boolean {
  return sameOrigin(url, space) && SHELL_PATHS.has(parseUrl(url)?.path ?? "?");
}

/** An address the shell's view stays on: the shell, or the classic panel its Settings lead to. */
export function isPanelAddress(url: string, space: string): boolean {
  return isShellPage(url, space) || (sameOrigin(url, space) && parseUrl(url)?.path === CLASSIC_PATH);
}

/** The shell's address with a fragment (`/app/notes`, `page=inbox`), none for the page it was left on. */
export const shellUrl = (space: string, hash?: string | null) => `${origin(space) ?? space}/next${hash ? `#${hash.replace(/^#/, "")}` : ""}`;

/** The fragment of an app's page inside the shell (src/web/shell/route.ts). */
export const appRoute = (id: string) => `/app/${encodeURIComponent(id)}`;

/** The fragment of a section of the shell's Settings, a Space's or the client's (`client:voice`). */
export const sectionRoute = (key: string) => `/settings/${encodeURIComponent(key)}`;

/**
 * The window around the page, given to it to draw its top (src/web/shell/client-window.ts, whose attributes these are):
 * the client's bar goes once the page says how high its own head is. Null takes it back.
 */
export type ShellWindow = { name: string; state: "ok" | "wait" | "warn" | "bad"; status: string; room: number; back: boolean; forward: boolean; phone?: true };
const WINDOW_ATTR = "data-client-window";
const HEAD_ATTR = "data-window-head";
export const windowScript = (w: ShellWindow | null) => `(() => { const r = document.documentElement, v = ${JSON.stringify(w && JSON.stringify(w))};
  if (v === null) r.removeAttribute("${WINDOW_ATTR}"); else if (r.getAttribute("${WINDOW_ATTR}") !== v) r.setAttribute("${WINDOW_ATTR}", v); })()`;

const MIC_ATTR = "data-client-mic";
/** Whether the system lets the client have the microphone, for the page's one message (src/web/mic.ts, whose attribute this is). */
export const micScript = (mic: ClientMic) => `document.documentElement.setAttribute("${MIC_ATTR}", ${JSON.stringify(mic)})`;

/** What a page of the shell says of itself. `appearance` and `boot` are its saved theme, as Quick Chat paints from it; `head` is the height in px of the window's top it draws, 0 for none. */
export type ShellSay = { look: PanelLook | null; mode: "system" | "light" | "dark"; lang: "zh" | "en" | null; voiceLang: string; appearance: string; boot: string; head: number };

const SAVED_MAX = 40_000;
const text = (v: unknown, max: number) => (typeof v === "string" && v.length <= max ? v : "");

export function readSay(raw: unknown): ShellSay | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const mode = r.mode === "light" || r.mode === "dark" ? r.mode : "system";
  const lang = r.lang === "zh" || r.lang === "en" ? r.lang : null;
  const voice = text(r.voiceLang, 8);
  return { look: cleanLook(r.look), mode, lang, voiceLang: ["auto", "zh", "en", "ja", "ko"].includes(voice) ? voice : "", appearance: text(r.appearance, SAVED_MAX), boot: text(r.boot, SAVED_MAX), head: typeof r.head === "number" && r.head >= 30 && r.head <= 200 ? r.head : 0 };
}

// The page's own keys (src/web/theme.ts, i18n.ts, voice.ts), as src/renderer/panel/host-rules.ts has them.
const SAY = `function say() {
  // The browser's own page for a load that failed has nothing to say.
  if (!/^https?:$/.test(location.protocol)) return null;
  const r = document.documentElement, vars = {};
  for (let i = 0; i < r.style.length; i++) { const k = r.style.item(i); if (k.startsWith("--")) vars[k] = r.style.getPropertyValue(k).trim(); }
  const kept = (k) => { try { return localStorage.getItem(k) || ""; } catch { return ""; } };
  let mode = "system";
  try { mode = (JSON.parse(kept("panel-appearance") || "null") || {}).mode || "system"; } catch {}
  const lang = kept("panel-lang") || (r.lang ? (/^zh\\b/i.test(r.lang) ? "zh" : "en") : null);
  return { look: { scheme: r.dataset.theme === "dark" ? "dark" : "light", vars }, mode, lang, voiceLang: kept("panel-voice-language"), appearance: kept("panel-appearance"), boot: kept("panel-appearance-boot"), head: Number(r.getAttribute("${HEAD_ATTR}")) || 0 };
}`;

/** Answers with what the page says as soon as it is not `was`, what it said last. */
export const watchScript = (was: unknown) => `new Promise((done) => { ${SAY};
  const was = ${JSON.stringify(JSON.stringify(was ?? null))}, root = document.documentElement;
  const mo = new MutationObserver(() => soon());
  let queued = false;
  const look = () => { queued = false; const now = say(); if (JSON.stringify(now) === was) return; mo.disconnect(); for (const e of ["change", "click"]) document.removeEventListener(e, soon, true); done(now); };
  const soon = () => { if (!queued) { queued = true; setTimeout(look, 0); } };
  mo.observe(root, { attributes: true, attributeFilter: ["lang", "style", "data-theme", "${HEAD_ATTR}"] });
  for (const e of ["change", "click"]) document.addEventListener(e, soon, true);
  look();
})`;

/**
 * The client's light/dark mode and language become the page's, saved as its own and painted at once (a
 * `storage` event, as when another tab saves). A page that saved no appearance follows the system's
 * scheme, which is the client's already; `lang` null leaves the page's own.
 */
export const takeScript = (o: { mode?: "system" | "light" | "dark"; lang?: "zh" | "en" | null }) => `(() => { try {
  const o = ${JSON.stringify(o)};
  const put = (k, v) => { if (localStorage.getItem(k) === v) return; localStorage.setItem(k, v); dispatchEvent(new StorageEvent("storage", { key: k })); };
  if (o.mode) for (const k of ["panel-appearance-boot", "panel-appearance"]) {
    const kept = JSON.parse(localStorage.getItem(k) || "null");
    if (kept && typeof kept === "object" && kept.mode !== o.mode) put(k, JSON.stringify({ ...kept, mode: o.mode }));
  }
  if (o.lang) put("panel-lang", o.lang);
} catch {} })()`;

/** The page's pet not drawn while the client's own walks on the desktop, or none is wanted (src/web/shell/ShellPet.tsx). */
export const NO_PET_CSS = ".pet { display: none !important; }";

/** Set in the shell's storage once the choices kept by the bundled panel were brought over. */
const CARRIED_KEY = "desktop-carried";
export const CARRIED_SCRIPT = `(() => { try { return localStorage.getItem(${JSON.stringify(CARRIED_KEY)}) !== null; } catch { return true; } })()`;

/** Kept for the client's own bookkeeping, or this device's name in the counts: not choices. */
const NOT_CARRIED = new Set(["desktop-lang-applied", "space-usage-device"]);

/** What the bundled panel's page keeps (`Object.entries(localStorage)`), as plain text values, bounded. */
export function keptChoices(raw: unknown): [string, string][] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is [string, string] => Array.isArray(x) && typeof x[0] === "string" && typeof x[1] === "string" && x[0].length <= 200 && x[1].length <= SAVED_MAX && !NOT_CARRIED.has(x[0]))
    .slice(0, 200);
}

/** Puts them where the shell has none of its own, once; its theme and language are painted at once, the rest is read as it is needed. */
export const carryScript = (kept: [string, string][]) => `(() => { try {
  if (localStorage.getItem(${JSON.stringify(CARRIED_KEY)}) !== null) return;
  for (const [k, v] of ${JSON.stringify(kept)}) if (localStorage.getItem(k) === null) { localStorage.setItem(k, v); dispatchEvent(new StorageEvent("storage", { key: k })); }
  localStorage.setItem(${JSON.stringify(CARRIED_KEY)}, "1");
} catch {} })()`;

/** Quick Chat's page takes the shell's saved theme: it paints from the same two records, on an origin of its own (src/renderer/quick-chat/quick-chat.html). */
export const themeScript = (say: Pick<ShellSay, "appearance" | "boot">) => `(() => { try {
  for (const [k, v] of ${JSON.stringify([["panel-appearance-boot", say.boot], ["panel-appearance", say.appearance]])}) {
    if ((localStorage.getItem(k) || "") === v) continue;
    if (v) localStorage.setItem(k, v); else localStorage.removeItem(k);
    dispatchEvent(new StorageEvent("storage", { key: k }));
  }
} catch {} })()`;
