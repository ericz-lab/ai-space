/**
 * The one check of every field of the interface (docs/interface.md): strict for a change, which is refused
 * by the field's name; lenient for the stored document, where a field that does not hold gets its default.
 */
import { type Decoder, DecodeError, array, decode, fail, fields, int, isFields, lenient, mapping, nullable, oneOf, optional } from "../decode.ts";
import { type Scheme, isHex, paletteProblem } from "./palette.ts";
import { THEME_IDS } from "./themes.ts";
import { DEFAULT_INTERFACE, DENSITIES, type Interface, type LayoutOf, type Look, PARTS_A_PLACE, PLACES, type Palette, type Part, RAIL_PARTS, SHORTCUTS, type Shortcut, TEXT_SIZES } from "./types.ts";

type Checks<T> = { [K in keyof T]-?: Decoder<T[K]> };

const MAX_SHORTCUTS = 8;

/** A line of a person's words, its spaces tidied. */
const words = (max: number): Decoder<string> => (raw, path) => {
  const t = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  return t && t.length <= max ? t : fail(path, `must be 1 to ${max} characters`);
};

const colour: Decoder<string> = (raw, path) => {
  const c = typeof raw === "string" ? raw.toLowerCase() : raw;
  return isHex(c) ? c : fail(path, "must be a colour like #1a2b3c");
};

const palette = (scheme: Scheme): Decoder<Palette> => (raw, path) => {
  const o = mapping(raw, path, ["ground", "sheet", "text", "accent"]);
  const p: Palette = { ground: colour(o.ground, `${path}.ground`), sheet: colour(o.sheet, `${path}.sheet`), text: colour(o.text, `${path}.text`), accent: colour(o.accent, `${path}.accent`) };
  const problem = paletteProblem(p, scheme);
  return problem ? fail(path, `cannot be read: ${problem}`) : p;
};

const shortcut: Decoder<Shortcut> = (raw, path) => {
  if (!isFields(raw)) return oneOf(SHORTCUTS)(raw, path);
  const o = mapping(raw, path, ["label", "text"]);
  const text = typeof o.text === "string" ? o.text.trim() : "";
  if (!text || text.length > 2000) fail(`${path}.text`, "must be 1 to 2000 characters");
  return { label: words(40)(o.label, `${path}.label`), text };
};

/** `d`, each value once and at most `max` of them. */
const once = <T>(d: Decoder<T>, max: number): Decoder<T[]> => (raw, path) => {
  const seen = new Map(array(d)(raw, path).map((v) => [JSON.stringify(v), v]));
  return seen.size <= max ? [...seen.values()] : fail(path, `must be at most ${max}`);
};

/** What the rail pins (docs/dashboards.md); whether a dashboard is there is the service's to say. */
const page: Decoder<string> = (raw, path) => (typeof raw === "string" && /^(start|(app|agent|dashboard|builtin):\S{1,300})$/.test(raw) ? raw : fail(path, "must be start, app:APP, agent:APP/NAME, dashboard:ID or builtin:NAME"));

const LOOK: Checks<Look> = {
  theme: nullable(oneOf(THEME_IDS)),
  light: nullable(palette("light")),
  dark: nullable(palette("dark")),
  text: oneOf(TEXT_SIZES),
  density: oneOf(DENSITIES),
  radius: nullable(int(0, 28)),
};

const LAYOUT: Checks<LayoutOf> = {
  railSide: oneOf(["left", "right"]),
  railWidth: int(200, 420),
  recent: int(3, 50),
  hide: once(oneOf(RAIL_PARTS), RAIL_PARTS.length),
  open: page,
  title: nullable(words(120)),
  shortcuts: once(shortcut, MAX_SHORTCUTS),
};

const ID = /^[A-Za-z0-9_-]{1,40}$/;

/** `id` is undefined where the sender gave none that can be used. */
const part: Decoder<Omit<Part, "id"> & { id: string | undefined }> = (raw, path) => {
  const o = mapping(raw, path, ["id", "place", "ref", "h"]);
  const ref = typeof o.ref === "string" && /^(widget|component):\S{1,300}$/.test(o.ref) ? o.ref : fail(`${path}.ref`, "must be widget:APP/NAME or component:ID");
  return { id: typeof o.id === "string" && ID.test(o.id) ? o.id : undefined, place: oneOf(PLACES)(o.place, `${path}.place`), ref, h: int(40, 480)(o.h, `${path}.h`) };
};

/** The named fields of `raw`, checked; one that `checks` does not know is refused. */
function some<T extends object>(checks: Checks<T>, raw: unknown, path: string): Partial<T> {
  const o = mapping(raw, path, Object.keys(checks));
  const out: Partial<T> = {};
  for (const key in checks) if (key in o) out[key] = checks[key](o[key], `${path}.${key}`);
  return out;
}

/** Every field: the stored one where it holds, else its default. */
function all<T extends object>(checks: Checks<T>, raw: unknown, defaults: T): T {
  const o = isFields(raw) ? raw : {};
  const out = { ...defaults };
  for (const key in checks) {
    const v = key in o ? lenient(checks[key])(o[key], key) : undefined;
    if (v !== undefined) out[key] = v;
  }
  return out;
}

export type CheckedPatch = { look: Partial<Look>; layout: Partial<LayoutOf>; parts?: Part[]; rail?: unknown; base?: number };

/** An `InterfacePatch` as sent; `rail` is the dashboards' to check. */
export function checkPatch(raw: unknown, newId: () => string): CheckedPatch {
  const o = mapping(raw, "the change", ["look", "layout", "parts", "rail", "base"]);
  const ids = new Set<string>();
  const parts = optional(array(part))(o.parts, "parts")?.map((p) => {
    const id = p.id && !ids.has(p.id) ? p.id : newId();
    ids.add(id);
    return { ...p, id };
  });
  for (const place of PLACES) if (parts && parts.filter((p) => p.place === place).length > PARTS_A_PLACE) fail("parts", `must be at most ${PARTS_A_PLACE} in ${place}; take one off first`);
  return {
    look: o.look === undefined ? {} : some(LOOK, o.look, "look"),
    layout: o.layout === undefined ? {} : some(LAYOUT, o.layout, "layout"),
    ...(parts ? { parts } : {}),
    ...(o.rail === undefined ? {} : { rail: o.rail }),
    ...(o.base === undefined ? {} : { base: int(0)(o.base, "base") }),
  };
}

/** A stored document, whichever version wrote it. */
export function readInterface(json: string): Interface {
  let raw: Record<string, unknown> = {};
  try {
    raw = decode(json, fields, "interface");
  } catch (e) {
    if (!(e instanceof DecodeError)) throw e;
  }
  const parts: Part[] = [];
  for (const p of Array.isArray(raw.parts) ? raw.parts : []) {
    const v = lenient(part)(p, "part");
    if (v?.id && parts.filter((x) => x.place === v.place).length < PARTS_A_PLACE) parts.push({ ...v, id: v.id });
  }
  return { look: all(LOOK, raw.look, DEFAULT_INTERFACE.look), layout: all(LAYOUT, raw.layout, DEFAULT_INTERFACE.layout), parts };
}
