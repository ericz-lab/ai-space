/**
 * The client's settings inside the new shell's Settings page (docs/electron-desktop.md#settings-in-the-shell).
 * The page belongs to a Space, which may be another machine's, so it gets the sections' names and icons
 * and nothing of what is in them: a view of the client's own is laid over the page's content area
 * (src/main/settings-view.ts). Here: what the two say to each other in attributes of the page's
 * document (src/web/shell/client-settings.ts has the page's side), what is believed of it, where
 * the view goes, and when a press in it counts. Pure.
 */
import { fieldsOrNull } from "../../../../src/space/decode.ts";
import type { Rect } from "./app-view.ts";
import { type ClientSection, isClientSection } from "./client-settings.ts";
import type { Platform } from "./platform.ts";

const GIVEN_ATTR = "data-client-settings";
const PLACE_ATTR = "data-client-settings-place";
const EDGE_ATTR = "data-client-settings-edge";

export type SectionItem = { id: ClientSection; title: string; icon: string };
/** What the page is told: the group's title, its sections, and the one the view shows now. */
export type GivenSettings = { title: string; items: SectionItem[]; shown: ClientSection | null };

/** The sections as the window's page names them (their icons are its drawings), checked. */
export function readItems(raw: unknown): SectionItem[] | null {
  if (!Array.isArray(raw) || raw.length > 24) return null;
  const items = raw.filter((x): x is SectionItem => !!x && isClientSection(x.id) && typeof x.title === "string" && x.title.length <= 60 && typeof x.icon === "string" && x.icon.length <= 8192);
  return items.length === raw.length && items.length > 0 ? items.map(({ id, title, icon }) => ({ id, title, icon })) : null;
}

/** Tells the page; at the start of a document, as soon as it has a root. */
export const givenScript = (given: GivenSettings) => `(() => { const v = ${JSON.stringify(JSON.stringify(given))};
  const put = () => { const r = document.documentElement; if (!r) return false; if (r.getAttribute("${GIVEN_ATTR}") !== v) r.setAttribute("${GIVEN_ATTR}", v); return true; };
  if (!put()) new MutationObserver((_, o) => { if (put()) o.disconnect(); }).observe(document, { childList: true }); })()`;

/** Answers with what the page says of the place, in a list, as soon as it is not `was`. */
export const placeScript = (was: string | null) => `new Promise((done) => { const r = document.documentElement, was = ${JSON.stringify(was)};
  const look = () => { const now = r.getAttribute("${PLACE_ATTR}"); if (now === was) return; seen.disconnect(); done([now]); };
  const seen = new MutationObserver(look); seen.observe(r, { attributes: true, attributeFilter: ["${PLACE_ATTR}"] }); look(); })`;

/** Puts the page's focus on the stop at one end of the place, for the Tab that leaves the view to go on from there. */
export const edgeScript = (edge: "start" | "end") => `document.querySelector('[${EDGE_ATTR}="${edge}"]')?.focus({ preventScroll: true })`;

/** The place as a page says it: px of the page from its edges. */
export type SettingsPlace = { section: ClientSection; left: number; top: number; right: number; bottom: number; focus: number; end: boolean };
/** `hosts`: the page has a place for the client's settings at all (an older Server's has none); `place`: where, while a section is open. */
export type PlaceSay = { hosts: boolean; place: SettingsPlace | null };

const PLACE_MAX = 300;
const edge = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 20_000;

/** The page's word, taken only in its shape: anything else is a page with no section open. */
export function readPlace(raw: unknown): PlaceSay {
  if (typeof raw !== "string") return { hosts: false, place: null };
  if (!raw || raw.length > PLACE_MAX) return { hosts: true, place: null };
  try {
    const { section, left, top, right, bottom, focus, end } = fieldsOrNull(JSON.parse(raw)) ?? {};
    if (!isClientSection(section) || !edge(left) || !edge(top) || !edge(right) || !edge(bottom)) return { hosts: true, place: null };
    return { hosts: true, place: { section, left, top, right, bottom, focus: Number.isSafeInteger(focus) ? Number(focus) : 0, end: end === true } };
  } catch {
    return { hosts: true, place: null };
  }
}

/** Smaller than this (px of the window) the view is not shown: too little of it would be seen to know what a press does. */
export const LEAST = { width: 320, height: 200 };

/**
 * The view's rectangle in the window: the page's own (`page`, in the window's px) less the edges it
 * named, at the page's `zoom`. It is never outside the page's, and it is the whole view: nothing of it is cut off or drawn under something.
 */
export function placeRect(p: Pick<SettingsPlace, "left" | "top" | "right" | "bottom">, page: Rect, zoom: number): Rect | null {
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const x = Math.round(p.left * z);
  const y = Math.round(p.top * z);
  const width = page.width - x - Math.round(p.right * z);
  const height = page.height - y - Math.round(p.bottom * z);
  return width >= LEAST.width && height >= LEAST.height ? { x: page.x + x, y: page.y + y, width, height } : null;
}

/** How long after the view came, moved or changed its section on the page's word a press in it does nothing. */
export const STILL_MS = 350;

/**
 * Whether an input in the view is dropped: a press, or a key that presses, right after the page
 * brought the view under the pointer, so a page cannot lead a click meant for itself onto a setting.
 */
export function dropsInput(input: { type: string; key?: string }, sinceMoved: number): boolean {
  if (sinceMoved >= STILL_MS) return false;
  if (input.type === "mouseDown" || input.type === "mouseUp") return true;
  return input.type === "keyDown" && (input.key === "Enter" || input.key === " ");
}

/** The place changed on the page's word, not by the window's size: another section or other edges. */
export const moved = (a: SettingsPlace | null, b: SettingsPlace | null) => !a || !b || a.section !== b.section || a.left !== b.left || a.top !== b.top || a.right !== b.right || a.bottom !== b.bottom;

/** What the view is told to show; no section: nothing at all, the page under it seen through it. `turn` comes back once it is drawn; `narrow`: the shell has its phone layout. */
export type SettingsShow = { section: ClientSection | null; turn: number; narrow: boolean };

export type ShellKey = "k" | "b";
/** Mod+K and Mod+B are the page's own around the view: its Search, and its rail made narrow. */
export function shellKey(input: { type: string; key: string; meta: boolean; control: boolean; alt: boolean; shift: boolean }, platform: Platform): ShellKey | null {
  if (input.type !== "keyDown" || input.alt || input.shift) return null;
  const mod = platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
  const k = input.key.toLowerCase();
  return mod && (k === "k" || k === "b") ? k : null;
}
