// What the app page knows and shows: the pages, the route, and the open page's viewer state.
import type { Surface } from "./kinds/types.ts";
import type { Chip, Config, Conversation, Machine, Message, Site, Thread, Version } from "./types.ts";

export type Route = { view: "home" } | { view: "new"; target?: string } | { view: "page"; id: string };

export const S = {
  config: { mode: "path", domain: "", example: "", maxSiteBytes: 0, space: false } as Config,
  sites: [] as Site[],
  machines: [] as Machine[],
  /** The machine whose pages the list shows: "" this one, null every one. */
  machine: null as string | null,
  route: { view: "home" } as Route,
  // the open page
  previewVersion: null as number | null,
  versions: [] as Version[],
  historyOpen: false,
  /** The shown version's view, mounted by its kind (web/kinds); null while none is. */
  surface: null as Surface | null,
  /** The kind of the mounted view. */
  kind: "page",
  // comments
  selecting: false,
  threads: [] as Thread[],
  messages: [] as Message[],
  conversation: { mode: "none", agent: null, session: null } as Conversation,
  /** A new comment being written: the elements picked for it, or a whole-page request. */
  composer: null as { chips: Chip[]; page: boolean } | null,
  openThread: null as number | null,
  menuOpen: false,
  listOpen: false,
  showResolved: false,
};

/** The open page's site. */
export function site(): Site | null {
  const r = S.route;
  return r.view === "page" ? S.sites.find((s) => s.id === r.id) ?? null : null;
}

/** Set by app.ts: draw the viewer again (after the comment layer changed what it shows). */
export const hooks = { rerender: () => {} };

export function rerender() {
  hooks.rerender();
}
