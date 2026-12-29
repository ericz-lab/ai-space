/**
 * How the shell looks and is laid out, changed by the person or by an agent for them (docs/interface.md).
 * One document for the Space, so every browser shows the same; shared with the shell.
 */

/** Four colours of one scheme, `#rrggbb`; every other colour is derived from them (palette.ts). */
export type Palette = {
  /** The page behind everything, and the rail. */
  ground: string;
  /** The sheet the content is on, and cards. */
  sheet: string;
  text: string;
  /** Links, focus and switches. */
  accent: string;
};

export const TEXT_SIZES = ["small", "normal", "large", "huge"] as const;
export type TextSize = (typeof TEXT_SIZES)[number];
export const DENSITIES = ["compact", "normal", "roomy"] as const;
export type Density = (typeof DENSITIES)[number];

export type Look = {
  /** A preset of the panel (themes.ts); null: what each browser chose for itself in Settings, Appearance. */
  theme: string | null;
  /** Own colours over the theme's, per scheme; null: the theme's. */
  light: Palette | null;
  dark: Palette | null;
  text: TextSize;
  density: Density;
  /** Corner radius in px, 0 to 28; null: the theme's. */
  radius: number | null;
};

/** What the rail can leave out. New, Search and Settings always stay, so there is always a way back. */
export const RAIL_PARTS = ["recent", "all", "inbox"] as const;
export type RailPart = (typeof RAIL_PARTS)[number];

/** A line under the start box: one of the shell's own, or words of the person's that go into the box. */
export const SHORTCUTS = ["app", "dashboard", "project"] as const;
export type Shortcut = (typeof SHORTCUTS)[number] | { label: string; text: string };

export type LayoutOf = {
  railSide: "left" | "right";
  /** 200 to 420 px. */
  railWidth: number;
  /** Conversations listed before "Show more", 3 to 50. */
  recent: number;
  hide: RailPart[];
  /** What an address without a page opens: `start`, or an `app:`, `agent:`, `dashboard:` or `builtin:` ref. */
  open: string;
  /** The start page's question; null: the shell's, in the reader's language. */
  title: string | null;
  /** What stands under the start's box: none, until the person or an agent puts some there. */
  shortcuts: Shortcut[];
};

/** Where a part may stand: under New, above the rail's foot, under the start box, above a conversation's message box. */
export const PLACES = ["rail-top", "rail-bottom", "start", "talk"] as const;
export type Place = (typeof PLACES)[number];

/** Something an agent or an app made, in a fixed place of the shell. `ref`: `widget:<id>` or `component:<id>`; `h`: its height in px, 40 to 480. */
export type Part = { id: string; place: Place; ref: string; h: number };
export const PARTS_A_PLACE = 3;

export type Interface = { look: Look; layout: LayoutOf; parts: Part[] };

export const DEFAULT_INTERFACE: Interface = {
  look: { theme: null, light: null, dark: null, text: "normal", density: "normal", radius: null },
  layout: { railSide: "left", railWidth: 272, recent: 20, hide: [], open: "start", title: null, shortcuts: [] },
  parts: [],
};

/** What a change touched, for the notice and the history. */
export const CHANGED = ["theme", "colours", "text", "density", "corners", "rail", "start", "open", "parts"] as const;
export type Changed = (typeof CHANGED)[number];
/** `by`: the agent (`<app>/<name>`) that made it; null: the person. */
export type Change = { at: number; by: string | null; what: Changed[] };

/**
 * `GET /api/interface`, and the answer of every change. `rev` rises with each; `changes` are those that can be
 * undone, newest first. `rail`: the rail's pinned refs (docs/dashboards.md), which a change here may set too.
 */
export type InterfaceView = { ok: true; interface: Interface; rail: string[]; rev: number; changes: Change[] };

/** `PATCH /api/interface`: only the named fields change; `parts` is the whole list. `base`: the `rev` it was made on, 409 when it moved on. */
export type InterfacePatch = { look?: Partial<Look>; layout?: Partial<LayoutOf>; parts?: (Omit<Part, "id"> & { id?: string })[]; rail?: string[]; base?: number };
