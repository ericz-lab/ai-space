/**
 * The interface document's rules without React (docs/interface.md): reading it, a change over it, what
 * it opens first, where its parts stand and what a notice says. What of it cannot be read (a newer
 * Server's value, a damaged field) is its default, so one wrong field never costs the page.
 */
import { type Decoder, array, choice, fields, lenient, nullable, number, object, oneOf, refine, string } from "../../space/decode.ts";
import { SCHEMES, isHex } from "../../space/interface/palette.ts";
import { THEME_IDS } from "../../space/interface/themes.ts";
import {
  CHANGED,
  type Change,
  type Changed,
  DEFAULT_INTERFACE,
  DENSITIES,
  type Interface,
  type InterfacePatch,
  type InterfaceView,
  type LayoutOf,
  type Look,
  PLACES,
  type Palette,
  type Part,
  type Place,
  RAIL_PARTS,
  SHORTCUTS,
  type Shortcut,
  TEXT_SIZES,
} from "../../space/interface/types.ts";
import { type Route, TOOLS } from "./route.ts";

// ------------------------------------------------------------------ reading it

const D = DEFAULT_INTERFACE;
/** A field that does not decode is `fallback`. */
const or = <T>(d: Decoder<T>, fallback: T): Decoder<T> => (raw, path) => lenient(d)(raw, path) ?? fallback;
/** A list without its items that do not decode. */
const rows = <T>(d: Decoder<T>): Decoder<T[]> => (raw, path) =>
  array((x, at) => ({ item: lenient(d)(x, at) }))(raw, path).flatMap(({ item }) => (item === undefined ? [] : [item]));
/** Within the bounds the Server holds it to. */
const between = (min: number, max: number): Decoder<number> => (raw, path) => Math.max(min, Math.min(max, Math.round(number(raw, path))));

export const RAIL_WIDTH = { min: 200, max: 420, step: 8 };
export const PART_HEIGHT = { min: 40, max: 480 };
/** What Settings offers; one asked for in a conversation may stand between them. */
export const CORNERS = [0, 8, 16, 28] as const;
export const HEIGHTS = [{ name: "low", px: 88 }, { name: "middle", px: 168 }, { name: "tall", px: 320 }] as const;
export const nearest = <T extends number>(of: readonly T[], n: number): T => of.reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a));

const hex = refine(string, isHex, "must be #rrggbb");
const palette: Decoder<Palette> = object({ ground: hex, sheet: hex, text: hex, accent: hex });
const look: Decoder<Look> = object({
  theme: or(nullable(refine(string, (id) => THEME_IDS.includes(id), "must be a theme")), null),
  light: or(nullable(palette), null),
  dark: or(nullable(palette), null),
  text: or(oneOf(TEXT_SIZES), D.look.text),
  density: or(oneOf(DENSITIES), D.look.density),
  radius: or(nullable(between(0, 28)), null),
});
const shortcut: Decoder<Shortcut> = (raw, path) => (typeof raw === "string" ? choice(raw, path, SHORTCUTS) : object({ label: string, text: string })(raw, path));
const layout: Decoder<LayoutOf> = object({
  railSide: or(oneOf(["left", "right"]), D.layout.railSide),
  railWidth: or(between(RAIL_WIDTH.min, RAIL_WIDTH.max), D.layout.railWidth),
  recent: or(between(3, 50), D.layout.recent),
  hide: or(rows(oneOf(RAIL_PARTS)), D.layout.hide),
  open: or(string, D.layout.open),
  title: or(nullable(string), null),
  shortcuts: or(rows(shortcut), D.layout.shortcuts),
});
const part: Decoder<Part> = object({ id: string, place: oneOf(PLACES), ref: refine(string, (r) => partRef(r) !== null, "must be a widget or a component"), h: between(PART_HEIGHT.min, PART_HEIGHT.max) });
const change: Decoder<Change> = object({ at: number, by: nullable(string), what: rows(oneOf(CHANGED)) });

/** The Server's answer, or what this browser kept of it. Throws for anything that holds no document at all. */
export const interfaceView: Decoder<InterfaceView> = (raw, path) => {
  const f = fields(raw, path), doc = fields(f.interface, `${path}.interface`);
  return {
    ok: true,
    interface: { look: or(look, D.look)(doc.look, path), layout: or(layout, D.layout)(doc.layout, path), parts: or(rows(part), D.parts)(doc.parts, path) },
    rail: or(rows(string), [])(f.rail, path),
    rev: or(number, 0)(f.rev, path),
    changes: or(rows(change), [])(f.changes, path),
  };
};

// ------------------------------------------------------------------ changing it

const setOnly = <T extends object>(base: T, over: Partial<T> | undefined): T => ({ ...base, ...Object.fromEntries(Object.entries(over ?? {}).filter(([, v]) => v !== undefined)) });

/** The document as a change would leave it, shown until the Server answers. */
export const patched = (now: Interface, p: InterfacePatch): Interface => ({
  look: setOnly(now.look, p.look),
  layout: setOnly(now.layout, p.layout),
  parts: p.parts ? p.parts.map((x, i) => ({ ...x, id: x.id ?? `new-${i}` })) : now.parts,
});

/** Nothing of it is changed. */
export const isDefault = (now: Interface) => JSON.stringify(now) === JSON.stringify(D);

/** Whether the Space decides the colours, so what a browser chose for itself does not show. */
export const spaceColours = (l: Pick<Look, "theme" | "light" | "dark"> | null): boolean => !!l && (l.theme !== null || SCHEMES.some((s) => l[s] !== null));

export const clampRail = (px: number) => Math.min(RAIL_WIDTH.max, Math.max(RAIL_WIDTH.min, Math.round(px)));

// ------------------------------------------------------------------ parts

/** `widget:<id>` or `component:<id>`; null for anything else. */
export function partRef(ref: string): { kind: "widget" | "component"; id: string } | null {
  const [, kind, id] = /^(widget|component):(.+)$/s.exec(ref) ?? [];
  return id && (kind === "widget" || kind === "component") ? { kind, id } : null;
}

export const partsAt = (parts: Part[], place: Place) => parts.filter((p) => p.place === place);

/** The list with a part one step up or down among those of its place; the same list when it is at the end. */
export function movePart(parts: Part[], id: string, by: 1 | -1): Part[] {
  const at = parts.findIndex((p) => p.id === id), here = parts[at];
  if (!here) return parts;
  let to = at + by;
  while (parts[to] && parts[to]!.place !== here.place) to += by;
  const other = parts[to];
  return other ? parts.map((p, i) => (i === at ? other : i === to ? here : p)) : parts;
}

// ------------------------------------------------------------------ what opens first

/** The page a ref names; null for one the shell does not have. `agent:<machine>/<app>/<name>` is one on another machine. */
export function openRoute(ref: string): Route | null {
  if (ref === "start") return { at: "start" };
  const [, kind, id = ""] = /^(app|agent|dashboard|builtin):(.+)$/s.exec(ref) ?? [];
  if (kind === "app" || kind === "dashboard") return { at: kind, id };
  if (kind === "agent") {
    const path = id.split("/"), machine = path.slice(0, -2).join("/");
    return path.length < 2 ? null : { at: "start", agent: path.slice(-2).join("/"), ...(machine ? { machine } : {}) };
  }
  if (kind !== "builtin") return null;
  if (id === "all" || id === "inbox" || id === "settings") return { at: id };
  const tool = TOOLS.find((x) => x === id);
  return tool ? { at: "tool", name: tool } : null;
}

/** Whether what a ref opens is still here, once the lists were read; a page of the shell's own always is. */
export function openHere(ref: string, lists: { apps: { id: string }[]; agents: { id: string }[]; dashboards: { id: string }[] }): boolean {
  const [kind = "", ...rest] = ref.split(":"), id = rest.join(":");
  const list = kind === "app" ? lists.apps : kind === "agent" ? lists.agents : kind === "dashboard" ? lists.dashboards : null;
  return list ? list.some((x) => x.id === id) : openRoute(ref) !== null;
}

// ------------------------------------------------------------------ the notice

/**
 * What to tell of, between the document as it was and as it is: the newest change, when an agent made it
 * and it was not there before. An undo takes changes away, so it is never news.
 */
export function noticeOf(before: InterfaceView | null, after: InterfaceView): Change | null {
  const newest = after.changes[0];
  if (!before || !newest || newest.by === null) return null;
  return before.changes.some((c) => c.at >= newest.at) ? null : newest;
}

export const sameChange = (a: Change | null | undefined, b: Change | null | undefined) => !!a && !!b && a.at === b.at && a.by === b.by;

/** What a change touched, to be named one by one; a change of more than two things is "the interface" (null). */
export const named = (what: Changed[]): Changed[] | null => (what.length === 0 || what.length > 2 ? null : what);
