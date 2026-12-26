/**
 * The desktop client's own settings, in this page's Settings (docs/electron-desktop.md#settings-in-the-shell).
 * The client names its sections in an attribute of the document, and they are listed with the Space's.
 * What is in them never comes here: a view of the client's own stands over the content area, and
 * this page only says which section is asked for and where that area is, in an attribute of its own.
 * A browser has neither. Pure, but for the one hook.
 */
import { useMemo, useSyncExternalStore } from "react";
import { fieldsOrNull } from "../../space/decode.ts";
import { type HostGroup, parseGroups, parseHostKey } from "../settings-host.ts";
import { attributeStore } from "./client-window.ts";

/** Written by the client: `{ title, items: [{ id, title, icon }], shown }`. */
export const GIVEN_ATTR = "data-client-settings";
/** Written here: empty while no section of the client's is open, else a `ClientPlace`. */
export const PLACE_ATTR = "data-client-settings-place";
export const CLIENT_GROUP = "client";

export type GivenSettings = {
  group: HostGroup;
  /** The section the client's view shows over this page now. */
  shown: string | null;
};

export function readGiven(raw: string | null): GivenSettings | null {
  if (!raw) return null;
  try {
    const o = fieldsOrNull(JSON.parse(raw));
    const group = parseGroups([{ id: CLIENT_GROUP, title: o?.title, items: o?.items }])[0];
    return group ? { group, shown: typeof o?.shown === "string" && o.shown ? o.shown : null } : null;
  } catch {
    return null; // another version of the client: its settings stay a page of its own
  }
}

const given = attributeStore(GIVEN_ATTR);
export function useGivenSettings(): GivenSettings | null {
  const raw = useSyncExternalStore(given.watch, given.now, () => null);
  return useMemo(() => readGiven(raw), [raw]);
}

/** The client's section a Settings key names (`client:voice`), listed or not. */
export function clientSection(key: string | null | undefined): string | null {
  const k = key ? parseHostKey(key) : null;
  return k?.group === CLIENT_GROUP ? k.item : null;
}

/**
 * Where the client's view goes: px from each edge of the page, so it follows the window's edges by
 * itself while the window is resized. `focus` counts the times the keyboard went into it; `end` when it came backwards.
 */
export type ClientPlace = { section: string; left: number; top: number; right: number; bottom: number; focus: number; end: boolean };

type Box = { left: number; top: number; right: number; bottom: number };
const meet = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
/** What stands at the area's foot for a moment (a notice) shortens the view by this much more than itself. */
const ABOVE_NOTICE = 8;

/**
 * The area left for the client's view, null when something of this page is over it: the view always
 * draws over the page, so it makes way for a dialog, a menu or the drawer. A notice at the foot only shortens it.
 */
export function areaFor(area: Box, page: { width: number; height: number }, over: Box[], notices: Box[]): Box | null {
  if (over.some((o) => meet(o, area))) return null;
  const foot = Math.min(area.bottom, ...notices.filter((n) => meet(n, area)).map((n) => n.top - ABOVE_NOTICE));
  if (area.right - area.left < 1 || foot - area.top < 1) return null;
  const px = (n: number) => Math.max(0, Math.round(n));
  return { left: px(area.left), top: px(area.top), right: px(page.width - area.right), bottom: px(page.height - foot) };
}
