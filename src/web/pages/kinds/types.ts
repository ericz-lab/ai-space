/**
 * A page kind in the app's viewer. A kind mounts its view of one version into the stage and hands
 * back a Surface: the comment layer (web/threads.ts) works only through it, so pins, cards, the
 * list and comment mode are the same for every kind. Register in web/kinds/all.ts.
 *
 * Anchors: what a comment is on. The layer never looks inside a kind's content; it asks the
 * Surface where an anchor is (`rect`) and hears from it what was picked (`events.pick`). Two ways
 * to implement that:
 *  - framed HTML files (a page's one frame, a design's boards): web/shared/frames.ts does it all,
 *    with anchors of kind "element" / "text" (a CSS selector, found by the overlay in the frame);
 *  - the kind's own content (a cell, a whiteboard item, a block, a moment on a timeline): anchors
 *    of kind "item" with the kind's stable `key`, a `label`, a `detail` for the agent and `data`
 *    to re-find it; the kind places them itself.
 * Parts: a kind may show several things side by side (a design's boards, slides); each is a part
 * with an id, and a whole part can be commented on (kind "part"). An ordinary page is part "".
 */
import type { Chip, Rect, Site } from "../types.ts";

/** One part of a version: its id ("" for an ordinary page), title, file and size in its own px. */
export type Part = { id: string; title: string; file: string; w: number; h: number };

/** An anchor the layer shows now, by its key (`t<thread>` for a thread, `c<n>` for the new comment's picks). */
export type Tracked = { key: string; anchor: Chip };

/** What a kind's view tells the comment layer. */
export type SurfaceEvents = {
  /**
   * In comment mode, something was picked: an element in a frame, a kind's own item
   * (`{ kind: "item", path, selector: "", key, label, detail?, data?, part?, x?, y? }`; x/y place the
   * pin as fractions of the item's box), or a whole part (`kind: "part"`).
   */
  pick(anchor: Chip): void;
  /** Start a comment on a whole part (a part's own "comment" button). */
  commentPart(part: string): void;
  /** Open the thread of a tracked key (`t<id>`), as its pin would: the kind's own marker for it was clicked. */
  open(key: string): void;
  /** A press outside comment mode, or on the background: closes the card. */
  press(): void;
  /** Escape pressed inside the content (a frame). */
  escape(): void;
  /** The view moved or changed (scroll, zoom, another part shown, a frame reported): pins are placed again. */
  changed(): void;
};

export type MountContext = {
  /** Fills the stage, under the pins and cards; the kind owns what goes in it. */
  host: HTMLElement;
  site: Site;
  version: number;
  /** The version shown is not the current one. */
  old: boolean;
  /** A page on another machine: no comment can be started, so a kind shows no button for it. */
  readOnly: boolean;
  /** What the server's `viewData` returned for this version (null for a kind without it). */
  data: unknown;
  /** What this kind's last surface for the same page saved (to keep the view across versions). */
  previous: unknown;
  /** A file of the shown version in the sandboxed preview (with the overlay). */
  previewUrl(file: string): string;
  /** A file on the pages port (current version) or, for an old version, in the preview. */
  publicUrl(file: string): string;
  /** Changing the page by hand: only on the current version of a page of this machine whose kind is `editable`. */
  edit?: {
    /** Replaces the kind's file (and adds others) over `base`, the `rev` it was read with; "conflict" when the page has changed since. */
    save(input: { base: string; apart: boolean; files: { path: string; body: Blob }[] }): Promise<{ rev: string; updatedAt: string } | "conflict">;
    /** The current version's data, read again; null when the page is of another kind now. `show`: the view goes on with it (`previewUrl` is that version's from then on). */
    read(show?: boolean): Promise<unknown>;
  };
  /** The sandbox every frame of a page gets. */
  sandbox: string;
  /** Translate a key (base keys and the kind's own). */
  t(key: string, vars?: Record<string, string | number>): string;
  /** Tell the person that something the kind tried did not work. */
  onError(text: string): void;
  events: SurfaceEvents;
};

export interface Surface {
  /** A part of this version; undefined when there is none by that id (a comment on it is detached). */
  part(id: string): Part | undefined;
  /** The anchors to show now; a kind that needs to watch them (frames report their boxes) does here. */
  track(list: Tracked[]): void;
  /**
   * Where an anchor is on the stage now (stage px; w = h = 0 is a point: marked, not outlined). null: not on this version (the pin docks as
   * detached); undefined: not known yet, or not in view (another canvas page, another file). The
   * kind re-finds an anchor of an older version here, with its own fallback (`key`, then `data`).
   */
  rect(anchor: Chip, key: string): Rect | null | undefined;
  /** What the anchor's box is on has other words than when the comment was made, so it may be another thing. */
  changed?(anchor: Chip, key: string): boolean;
  /** Bring an anchor (its part, its element or item) into view: its thread was chosen in the list. */
  reveal(anchor: Chip): void;
  /** A thread on this anchor was opened, however (its pin, the list, `events.open`): e.g. seek the player to its moment. */
  opened?(anchor: Chip): void;
  /**
   * The stage's edges the kind's own controls take (px; a toolbar along the top, a player at the
   * bottom): docked pins start below `top`, the comment-mode tip sits above `bottom`. Asked each
   * time pins are drawn, so it may depend on the width.
   */
  insets?(): { top?: number; bottom?: number };
  /** Comment mode on or off; `accent` colors the kind's highlights. */
  setCommenting(on: boolean, accent: string): void;
  /** The anchor is on another file than the one shown (a page whose frame moved): that file, for the card. */
  elsewhere?(anchor: Chip): string | undefined;
  /** The i18n key of the comment-mode tip. */
  tipKey: string;
  /** The view pans sideways (a canvas): pins gone past its sides are hidden rather than kept at the edge. */
  pans?: boolean;
  /** Saves what was changed by hand and not saved yet; waited for before the page is read again or left. */
  settle?(): Promise<void>;
  /**
   * The page was written at `updatedAt`: "own" (from here), "shown" (the view took it in), "kept"
   * (changes here stay on screen, and the person is asked), or "remount".
   */
  refresh?(updatedAt: string): Promise<"own" | "shown" | "kept" | "remount">;
  /** Kept and handed to the next mount of the same page (`previous`). */
  save?(): unknown;
  destroy(): void;
}

export interface WebKind {
  /** Same id as the server kind (src/kinds). */
  id: string;
  /** Same marker file as the server kind (for the "no index" text). */
  marker: string;
  /** i18n key of the tag on the home card; none for a plain page. */
  tag?: string;
  /** SVG path data (24×24, stroked) drawn before the tag on the home card. */
  icon?: string;
  /** Its current version can be changed by hand in the viewer (`MountContext.edit`). */
  editable?: true;
  /** The file of a new, empty one, for a kind that can start from nothing (home's button, `<id>.new`). */
  blank?(): Record<string, string>;
  /** The kind's own strings, merged into the page's dictionaries: `<id>.name` (what one is called) is required; other keys `<id>.*`, and `err.<code>` for its error codes. */
  strings: { en: Record<string, string>; zh: Record<string, string> };
  mount(ctx: MountContext): Surface;
}
