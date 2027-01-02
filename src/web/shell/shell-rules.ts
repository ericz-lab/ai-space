/**
 * The shell's rules without React (docs/unified-shell.md): what the rail lists and marks, the right
 * pane's tabs per page, where the old panel's links lead, and which addresses a frame can show.
 */
import type { ConversationView } from "../../space/conversations/types.ts";
import { FRAME_PATH } from "../../space/packages/frame-protocol.ts";
import { LOOPBACK, siteOf } from "../../space/app-bar.ts";
import { type Decoder, array, integer, object, record, tagged, text } from "../../space/decode.ts";
import { parseUrl } from "../../space/parse-url.ts";
import type { AgentInfo } from "../api.ts";
import { groupKeyOf } from "../agent-groups.ts";
import { CLASSIC, NEXT } from "../front.ts";
import { parseHostPageLink } from "../host-pages.ts";
import { linkedAgent, pageAgent, pageOrder, pageSection, pageSession, parsePageLink, parsePanelLink, parsePanelPage } from "../panel-link.ts";
import { runParam } from "../shortcuts.ts";
import { type PaneTab, type Route, TOOLS } from "./route.ts";

// ------------------------------------------------------------------ the rail

/** A row's mark, by shape: a turning ring, an amber dot, a red diamond, a blue dot; null is quiet. */
export type Mark = "working" | "needs-you" | "failed" | "new" | null;

/** Rows "Show more" adds; the interface says how many the list starts with. */
export const RAIL_ROWS = 30;
/** Pinned entries the rail shows of a longer list, before "Show all". */
export const PIN_ROWS = 6;

const parentKey = (c: ConversationView) => c.railParentId ?? (c.parentId && c.machine && !c.parentId.startsWith(`${c.machine}/`) ? `${c.machine}/${c.parentId}` : c.parentId);

/** What a conversation says of itself. */
function ownMark(c: ConversationView): Mark {
  if (c.state === "needs-you" || c.state === "working") return c.state;
  // A failure the person has looked at is history: red is for one they have not.
  if (c.state === "failed") return c.unread ? "failed" : null;
  return c.unread || c.state === "done" ? "new" : null;
}

/** A conversation's mark; a child that waits for the person marks its parent, even when the child is below the fold. */
export const markOf = (c: ConversationView, all: ConversationView[]): Mark =>
  all.some((x) => x.state === "needs-you" && !x.archived && parentKey(x) === c.id) ? "needs-you" : ownMark(c);

const byPlace = (a: ConversationView, b: ConversationView) => Number(b.pinned) - Number(a.pinned) || b.lastActiveAt - a.lastActiveAt;

/** Recent search suggestions are the top-level conversations; one whose parent is archived is one of them. */
export function railConversations(all: ConversationView[]): ConversationView[] {
  const shown = all.filter((c) => !c.archived), ids = new Set(shown.map((c) => c.id));
  return shown.filter((c) => !ids.has(parentKey(c) ?? "")).sort(byPlace);
}

/** Children shown under one parent before the rest are folded into one row. */
const RAIL_CHILDREN = 3;
/** What a folded row's mark says first, and which children stay out of the fold. */
const URGENCY: Mark[] = ["needs-you", "working", "failed", "new", null];

/** A conversation, or the row that folds and unfolds the other children of `under`; `hidden` counts what is under them too. */
export type RailRow = { talk: ConversationView; depth: number } | { under: ConversationView; depth: number; hidden: number; mark: Mark; open: boolean };

/**
 * The rail's recent rows: each family together at the place of its most recent or pinned member, the first
 * `families` of them (`more`: there are others), so that no family is cut and none costs another its place.
 * Of many children the current one, then those that need the person, work or are unread stay in sight.
 * A child whose parent is not listed stands by itself. The walk is iterative, as a peer's parents may form a loop.
 */
export function railRows(all: ConversationView[], families: number, at: { current?: string; open?: ReadonlySet<string> } = {}): { rows: RailRow[]; more: boolean } {
  const ordered = all.filter((c) => !c.archived).sort(byPlace);
  const byId = new Map(ordered.map((c) => [c.id, c]));
  const children = new Map<string, ConversationView[]>();
  for (const c of ordered) {
    const parent = parentKey(c);
    if (!parent || !byId.has(parent)) continue;
    const group = children.get(parent) ?? [];
    group.push(c);
    children.set(parent, group);
  }
  /** A conversation and everything under it. */
  const family = (c: ConversationView) => {
    const found = new Set([c]);
    for (const x of found) for (const kid of children.get(x.id) ?? []) found.add(kid);
    return [...found];
  };
  const rank = (c: ConversationView) => {
    const members = family(c);
    return members.some((x) => x.id === at.current) ? -1 : Math.min(...members.map((x) => URGENCY.indexOf(ownMark(x))));
  };
  const rows: RailRow[] = [];
  const seen = new Set<string>();
  let count = 0;
  for (const c of ordered) {
    if (seen.has(c.id)) continue;
    if (count++ === families) return { rows, more: true };
    let root = c;
    const path = new Set<string>();
    while (!path.has(root.id)) {
      path.add(root.id);
      const parent = byId.get(parentKey(root) ?? "");
      if (!parent) break;
      root = parent;
    }
    const stack: RailRow[] = [{ talk: root, depth: 0 }];
    while (stack.length) {
      const row = stack.pop()!;
      if ("under" in row) {
        rows.push(row);
        continue;
      }
      if (seen.has(row.talk.id)) continue;
      seen.add(row.talk.id);
      rows.push(row);
      const kids = (children.get(row.talk.id) ?? []).filter((k) => !seen.has(k.id)), depth = row.depth + 1;
      let shown = kids;
      // One child too many takes the place its fold would.
      if (kids.length > RAIL_CHILDREN + 1) {
        const open = !!at.open?.has(row.talk.id);
        const first = new Set(kids.map((k) => ({ k, rank: rank(k) })).sort((a, b) => a.rank - b.rank).slice(0, RAIL_CHILDREN).map((x) => x.k));
        const rest = kids.filter((k) => !first.has(k)).flatMap(family);
        if (!open) {
          shown = kids.filter((k) => first.has(k));
          for (const r of rest) seen.add(r.id);
        }
        stack.push({ under: row.talk, depth, hidden: rest.length, mark: open ? null : URGENCY[Math.min(...rest.map((r) => URGENCY.indexOf(ownMark(r))))]!, open });
      }
      for (const kid of [...shown].reverse()) stack.push({ talk: kid, depth });
    }
  }
  return { rows, more: false };
}

/** Whether something waits for the person: the amber dot on a phone's menu button. */
export const somethingWaits = (all: ConversationView[]) => all.some((c) => c.state === "needs-you" && !c.archived);

/** `refs` with `ref` put where `to` is; the same list when nothing moves. */
export function moveRef(refs: string[], ref: string, to: number): string[] {
  const from = refs.indexOf(ref);
  const at = Math.max(0, Math.min(refs.length - 1, to));
  if (from < 0 || from === at) return refs;
  const out = refs.filter((r) => r !== ref);
  out.splice(at, 0, ref);
  return out;
}

/**
 * The refs to save: the order asked for, over the rail as the Server has it now. `known` is what this
 * page showed as the person changed it, so a ref pinned meanwhile (another window, an agent) stays,
 * and one unpinned meanwhile does not come back.
 */
export function mergeRail(known: string[], wanted: string[], now: string[]): string[] {
  const gone = new Set(known.filter((r) => !now.includes(r)));
  return [...wanted.filter((r) => !gone.has(r)), ...now.filter((r) => !known.includes(r) && !wanted.includes(r))];
}

// ------------------------------------------------------------------ the right pane

/** A page's tabs in the right pane, and which one is in front. */
export type PaneState = { tabs: PaneTab[]; at: number };
export const NO_PANE: PaneState = { tabs: [], at: 0 };

export const tabKey = (t: PaneTab) => ("session" in t ? `${t.kind}:${t.session}` : `${t.kind}:${t.id}`);

/** The tab in front, added when it is not open yet. */
export function withTab(p: PaneState, tab: PaneTab): PaneState {
  const at = p.tabs.findIndex((t) => tabKey(t) === tabKey(tab));
  return at >= 0 ? { ...p, at } : { tabs: [...p.tabs, tab], at: p.tabs.length };
}

/** The new conversation `tab` became the one of this id. */
export const withBegun = (p: PaneState, tab: PaneTab, id: string): PaneState => ({ ...p, tabs: p.tabs.map((t) => (tabKey(t) === tabKey(tab) ? { kind: "talk", id } : t)) });

/** Without tab `i`; its neighbour comes to the front when it was. */
export function withoutTab(p: PaneState, i: number): PaneState {
  const tabs = p.tabs.filter((_, n) => n !== i);
  return { tabs, at: Math.max(0, Math.min(tabs.length - 1, p.at > i ? p.at - 1 : p.at)) };
}

const id = (raw: unknown, path: string) => text(raw, path, 400);
const session: Decoder<number> = (raw, path) => integer(raw, path, 1);
const paneTab: Decoder<PaneTab> = tagged("kind", {
  app: object({ kind: () => "app" as const, id }),
  start: object({ kind: () => "start" as const, id }),
  component: object({ kind: () => "component" as const, id }),
  talk: object({ kind: () => "talk" as const, id }),
  page: object({ kind: () => "page" as const, id }),
  changes: object({ kind: () => "changes" as const, session }),
  files: object({ kind: () => "files" as const, session }),
  terminal: object({ kind: () => "terminal" as const, session }),
  preview: object({ kind: () => "preview" as const, session }),
});
/** The panes of every page as this browser keeps them, by `paneKey`. */
export type Panes = Record<string, PaneState>;
export const panes: Decoder<Panes> = record(object({ tabs: array(paneTab), at: (raw, path) => integer(raw, path, 0) }));

/** Pages whose tabs are kept; the one left longest ago goes first. */
export const MAX_PANES = 60;

/** `all` with this page's tabs (none forgets it, unless `none` is what to keep), the page moved to the end as the last used. */
export function withPane(all: Panes, key: string, p: PaneState, none = false): Panes {
  const rest = Object.entries(all).filter(([k]) => k !== key);
  return Object.fromEntries([...rest, ...(p.tabs.length || none ? [[key, p] as const] : [])].slice(-MAX_PANES));
}

const isTab = (kind: "app" | "talk", id: string) => (t: PaneTab) => t.kind === kind && t.id === id;

/**
 * What a conversation's pane shows. One with an agent of `app` stands where it does when it begins there: the
 * app is the page and the conversation a tab beside it, its own (`besideApp`). So it opens when nothing is kept
 * of it, and so does one kept with the app as its tab. `fits`: there is room for both and the app can be shown.
 */
export function talkPane(kept: PaneState | undefined, talk: string, app: string | null, fits: boolean): PaneState {
  if (!app) return kept ?? NO_PANE;
  const own = isTab("talk", talk), itsApp = isTab("app", app), self: PaneTab = { kind: "talk", id: talk };
  if (!kept) return fits ? { tabs: [self], at: 0 } : NO_PANE;
  const as = (t: PaneTab) => (fits && itsApp(t) ? self : t);
  const tabs = kept.tabs.map(as).filter((t, i, all) => (own(t) ? fits && all.findIndex(own) === i : true));
  const front = kept.tabs[kept.at] && tabKey(as(kept.tabs[kept.at]!));
  return { tabs, at: Math.max(0, tabs.findIndex((t) => tabKey(t) === front)) };
}
/** Whether the conversation is a tab of its own pane, so that its app is the page. */
export const besideApp = (p: PaneState, talk: string): boolean => p.tabs.some(isTab("talk", talk));
/** The pane of a conversation that is the page itself: neither it nor its app is a tab. */
export const alonePane = (p: PaneState, talk: string, app: string | null): PaneState => {
  const i = p.tabs.findIndex((t) => isTab("talk", talk)(t) || (app !== null && isTab("app", app)(t)));
  return i < 0 ? p : alonePane(withoutTab(p, i), talk, app);
};

/** The page a pane belongs to: one per conversation; a new conversation's until it has an id. */
export const paneKey = (r: Route) => (r.at === "talk" ? r.id : r.at === "start" ? "start" : `${r.at}:${"id" in r ? r.id : ""}`);

// ------------------------------------------------------------------ the old panel's links

/** A new conversation with the agent a link names; the agent's own name when the list does not hold it. */
export function startWith(agents: AgentInfo[], ref: string | null): Route {
  // An app's name alone: its own agent, the first it has (`spaceTalk.compose` outside the shell).
  const a = !ref ? null : ref.includes("/") ? linkedAgent(agents, ref) : (agents.find((x) => x.app === ref && !x.peer) ?? null);
  if (a) return { at: "start", agent: groupKeyOf(a), ...(a.peer ? { machine: a.peer } : {}) };
  return { at: "start", ...(ref ? { agent: ref } : {}) };
}

/** A built-in page's name here; null for one the shell does not have. */
const asPage = (name: string): Route | null => {
  const tool = TOOLS.find((x) => x === name);
  return tool ? { at: "tool", name: tool } : name === "inbox" || name === "settings" ? { at: name } : null;
};

const orderRef = (o: { order?: number; group?: number }) => (o.order ? { ref: String(o.order) } : o.group ? { ref: `group-${o.group}` } : {});

/**
 * Where an address of the old panel leads: a page here (`text`: words for its message box; `run`: the
 * sentence the Shortcuts page acts on), or the old panel itself at `/classic`, for what has no page here.
 */
export type Led = { route: Route; text?: string; run?: string } | { classic: string };

/** Where a fragment of the old panel leads (panel-link.ts); null for any other fragment. */
export function oldLink(hash: string, agents: AgentInfo[]): Led | null {
  const classic = { classic: `${CLASSIC}${hash}` };
  const p = parsePageLink(hash);
  // A screen of one's own is not a page here; its home and the library are.
  if (p) return p.to === "library" ? { route: { at: "all" } } : p.to === "screen" && (p.n ?? 1) === 1 ? { route: { at: "start" } } : classic;
  const l = parsePanelLink(hash);
  if (!l) return null;
  if (l.open === "chat") return { route: startWith(agents, l.agent), ...(l.text ? { text: l.text } : {}) };
  if (l.open === "orders") return { route: { at: "tool", name: "orders", ...orderRef(l) } };
  if (l.open === "develop") return { route: { at: "tool", name: "develop", ...(l.session ? { ref: String(l.session) } : {}) } };
  if (l.open === "settings") return { route: { at: "settings", ...(l.section ? { section: l.section } : {}) } };
  const route = asPage(l.open);
  return route ? { route } : classic;
}

/** The address of a document that shows the shell or the old panel, whichever its host picks (front.ts). */
const ownAddress = (href: string, origin: string): URL | null => {
  const u = parseUrl(href, origin);
  return u && u.origin === origin && (u.pathname === "/" || u.pathname === NEXT) ? u : null;
};

/** The query of the built-in page an address names: its own (`/?page=orders`), or a host's (`/#page=orders`, host-pages.ts). */
const pageQuery = (u: URL): string => {
  const link = parseHostPageLink(u.hash);
  return link?.do === "open" ? link.search : u.search;
};

/** A host's word that means the page as it stands: its panel's tab was pressed, or a page closed that has no tab of its own here. */
export const saysStay = (hash: string): boolean => hash === "#screen" || ["close", "reload"].includes(parseHostPageLink(hash)?.do ?? "");

/** Whether an old address names an agent or a conversation, so it is read once the lists are here. */
export function namesChat(href: string, origin: string): boolean {
  const u = ownAddress(href, origin);
  return !!u && (parsePanelLink(u.hash)?.open === "chat" || parsePanelPage(pageQuery(u)) === "chat");
}

/**
 * Where an address of the old panel leads: its fragment (`/#order=12`), else the built-in page it names
 * (`/?page=orders&order=12`, or a host's `/#page=orders&order=12`). Null for any other address, the shell's own (`/#/inbox`) included.
 */
export function oldAddress(href: string, origin: string, agents: AgentInfo[], conversations: ConversationView[]): Led | null {
  const u = ownAddress(href, origin);
  if (!u) return null;
  const link = oldLink(u.hash, agents);
  if (link || u.hash.startsWith("#/")) return link;
  const search = pageQuery(u);
  const page = parsePanelPage(search);
  if (!page) return null;
  const classic = { classic: `${CLASSIC}${search}` };
  if (page === "chat") {
    const sid = pageSession(search);
    if (!sid) return { route: startWith(agents, pageAgent(search)) };
    // A session no conversation holds (an older one, one that was archived) can still be read in the old chat.
    const open = conversations.find((c) => c.sid === sid);
    return open ? { route: { at: "talk", id: open.id } } : classic;
  }
  if (page === "settings") {
    const section = pageSection(search);
    return { route: { at: "settings", ...(section ? { section } : {}) } };
  }
  if (page === "orders") return { route: { at: "tool", name: "orders", ...orderRef(pageOrder(search) ?? {}) } };
  const route = asPage(page), run = page === "shortcuts" ? runParam(search) : null;
  return route ? { route, ...(run ? { run } : {}) } : classic;
}

/** What an Orders route's ref opens: an order's number, or `group-<id>`. */
export function orderFocus(ref: string | undefined): { order?: number; group?: number } | null {
  const m = /^(group-)?([1-9]\d{0,9})$/.exec(ref ?? "");
  return m ? (m[1] ? { group: Number(m[2]) } : { order: Number(m[2]) }) : null;
}

// ------------------------------------------------------------------ frames

/**
 * Whether a frame on this page can show an app at `href`. A refused frame tells the page nothing, so
 * it is decided here, before. These open in a tab:
 * - a website added by its link: most refuse frames, and one that does not would be lent what the
 *   browser allows this page (the microphone);
 * - an app on another site, a peer's on a domain of its own: its sign-in cookie does not reach a frame
 *   here (docs/auth.md), nor does a browser show plain http inside https. This machine's own
 *   addresses ask for no sign-in and count as safe. The desktop client signs in the frames of the Space's own such
 *   apps: `helped`, their origins (client-frames.ts).
 * An installed package gets a session made for this frame (AppFrame.tsx), which a browser keeps only
 * for a page it counts as secure: https, or this machine's own names.
 */
export function canFrame(app: { manifestOnly: boolean }, href: string, page: { origin: string }, helped: readonly string[] = []): boolean {
  const u = app.manifestOnly ? null : parseUrl(href, page.origin);
  if (!u || !/^https?:$/.test(u.protocol)) return false;
  const here = new URL(page.origin);
  if (isPackage(href)) return here.protocol === "https:" || (LOOPBACK.test(here.hostname) && here.hostname !== "[::1]");
  if (/^\/_space\/open\//.test(u.pathname)) return false;
  return helped.includes(u.origin) || LOOPBACK.test(u.hostname) || (u.protocol === here.protocol && siteOf(u.hostname) === siteOf(here.hostname));
}

/** Whether an app's address is this panel's entry of an installed package, this Space's or a connected one's. */
export const isPackage = (href: string) => /^\/_space\/(?:apps|connections\/[^/?#]+\/apps)\//.test(href);

/** A package's entry for a frame of this page; `path`: a page of the app, or `FRAME_PATH` to renew its session and open none. */
export function frameHref(href: string, path?: string): string {
  const u = new URL(href, "https://panel.invalid");
  u.searchParams.set("frame", "1");
  if (path) u.searchParams.set("path", path);
  if (path === FRAME_PATH) for (const hint of ["lang", "accent"]) u.searchParams.delete(hint);
  return u.pathname + u.search;
}
