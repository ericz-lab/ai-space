/**
 * The shell's rules without React (docs/unified-shell.md): what the rail lists and marks, the right
 * pane's tabs per page, where the old panel's links lead, and which addresses a frame can show.
 */
import type { ConversationView } from "../../space/conversations/types.ts";
import { FRAME_PATH } from "../../space/packages/frame-protocol.ts";
import { type Decoder, array, integer, object, record, tagged, text } from "../../space/decode.ts";
import type { AgentInfo } from "../api.ts";
import { groupKeyOf } from "../agent-groups.ts";
import { linkedAgent, pageAgent, pageOrder, pageSection, pageSession, parsePageLink, parsePanelLink, parsePanelPage } from "../panel-link.ts";
import { type PaneTab, type Route, TOOLS } from "./route.ts";

// ------------------------------------------------------------------ the rail

/** A row's mark, by shape: a turning ring, an amber dot, a red diamond, a blue dot; null is quiet. */
export type Mark = "working" | "needs-you" | "failed" | "new" | null;

/** Rows the list starts with; "Show more" adds as many. */
export const RAIL_ROWS = 30;

const parentKey = (c: ConversationView) => (c.parentId && c.machine && !c.parentId.startsWith(`${c.machine}/`) ? `${c.machine}/${c.parentId}` : c.parentId);

/** A conversation's mark; a child that waits for the person marks its parent, since the rail does not list it. */
export function markOf(c: ConversationView, all: ConversationView[]): Mark {
  if (c.state === "needs-you" || all.some((x) => x.state === "needs-you" && !x.archived && parentKey(x) === c.id)) return "needs-you";
  if (c.state === "working" || c.state === "failed") return c.state;
  return c.unread || c.state === "done" ? "new" : null;
}

/** What the rail lists: no archived ones and no children (their parent shows them), pinned first, then the newest. */
export function railConversations(all: ConversationView[]): ConversationView[] {
  const ids = new Set(all.map((c) => c.id));
  return all
    .filter((c) => !c.archived && !ids.has(parentKey(c) ?? ""))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActiveAt - a.lastActiveAt);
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

/** Without tab `i`; its neighbour comes to the front when it was. */
export function withoutTab(p: PaneState, i: number): PaneState {
  const tabs = p.tabs.filter((_, n) => n !== i);
  return { tabs, at: Math.max(0, Math.min(tabs.length - 1, p.at > i ? p.at - 1 : p.at)) };
}

const id = (raw: unknown, path: string) => text(raw, path, 400);
const session: Decoder<number> = (raw, path) => integer(raw, path, 1);
const paneTab: Decoder<PaneTab> = tagged("kind", {
  app: object({ kind: () => "app" as const, id }),
  component: object({ kind: () => "component" as const, id }),
  talk: object({ kind: () => "talk" as const, id }),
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

/** `all` with this page's tabs (none forgets it), the page moved to the end as the last used. */
export function withPane(all: Panes, key: string, p: PaneState): Panes {
  const rest = Object.entries(all).filter(([k]) => k !== key);
  return Object.fromEntries([...rest, ...(p.tabs.length ? [[key, p] as const] : [])].slice(-MAX_PANES));
}

/** The page a pane belongs to: one per conversation; a new conversation's until it has an id. */
export const paneKey = (r: Route) => (r.at === "talk" ? r.id : r.at === "start" ? "start" : `${r.at}:${"id" in r ? r.id : ""}`);

// ------------------------------------------------------------------ the old panel's links

/** A new conversation with the agent a link names; the agent's own name when the list does not hold it. */
export function startWith(agents: AgentInfo[], ref: string | null): Route {
  const a = ref ? linkedAgent(agents, ref) : null;
  if (a) return { at: "start", agent: groupKeyOf(a), ...(a.peer ? { machine: a.peer } : {}) };
  return { at: "start", ...(ref ? { agent: ref } : {}) };
}

const asPage = (name: string): Route => {
  const tool = TOOLS.find((x) => x === name);
  return tool ? { at: "tool", name: tool } : name === "inbox" ? { at: "inbox" } : name === "settings" ? { at: "settings" } : { at: "start" };
};

const orderRef = (o: { order?: number; group?: number }) => (o.order ? { ref: String(o.order) } : o.group ? { ref: `group-${o.group}` } : {});

/** Where a fragment of the old panel leads (panel-link.ts): its page here, and the text for the message box. Null for any other fragment. */
export function oldLink(hash: string, agents: AgentInfo[]): { route: Route; text?: string } | null {
  const p = parsePageLink(hash);
  if (p) return { route: p.to === "library" ? { at: "all" } : { at: "start" } };
  const l = parsePanelLink(hash);
  if (!l) return null;
  if (l.open === "chat") return { route: startWith(agents, l.agent), ...(l.text ? { text: l.text } : {}) };
  if (l.open === "orders") return { route: { at: "tool", name: "orders", ...orderRef(l) } };
  if (l.open === "develop") return { route: { at: "tool", name: "develop", ...(l.session ? { ref: String(l.session) } : {}) } };
  if (l.open === "settings") return { route: { at: "settings", ...(l.section ? { section: l.section } : {}) } };
  return { route: asPage(l.open) };
}

/** Where a built-in page's address of the old panel leads (`/?page=orders&order=12`); null for an address that is none. */
export function oldPage(href: string, origin: string, agents: AgentInfo[], conversations: ConversationView[]): Route | null {
  const u = URL.canParse(href, origin) ? new URL(href, origin) : null;
  if (!u || u.origin !== origin || u.pathname !== "/") return null;
  const page = parsePanelPage(u.search);
  if (!page) return null;
  if (page === "chat") {
    const sid = pageSession(u.search), open = sid ? conversations.find((c) => c.sid === sid) : undefined;
    return open ? { at: "talk", id: open.id } : startWith(agents, pageAgent(u.search));
  }
  const section = pageSection(u.search);
  if (page === "settings") return { at: "settings", ...(section ? { section } : {}) };
  if (page === "orders") return { at: "tool", name: "orders", ...orderRef(pageOrder(u.search) ?? {}) };
  return asPage(page);
}

/** What an Orders route's ref opens: an order's number, or `group-<id>`. */
export function orderFocus(ref: string | undefined): { order?: number; group?: number } | null {
  const m = /^(group-)?([1-9]\d{0,9})$/.exec(ref ?? "");
  return m ? (m[1] ? { group: Number(m[2]) } : { order: Number(m[2]) }) : null;
}

// ------------------------------------------------------------------ frames

const LOOPBACK = /^(?:localhost|.+\.localhost|127(?:\.\d+){3}|\[::1\])$/;
/** The site a host is on, as cookies see it: near enough for one's own domain; an address is its own. */
const siteOf = (host: string) => (/^[\d.]+$/.test(host) || host.startsWith("[") ? host : host.split(".").slice(-2).join("."));

/**
 * Whether a frame on this page can show an app at `href`. A refused frame tells the page nothing, so
 * it is decided here, before. These open in a tab:
 * - a website added by its link: most refuse frames, and one that does not would be lent what the
 *   browser allows this page (the microphone);
 * - an app on another site, a peer's on a domain of its own: its sign-in cookie does not reach a frame
 *   here (docs/auth.md), nor does a browser show plain http inside https. This machine's own
 *   addresses ask for no sign-in and count as safe.
 * An installed package gets a session made for this frame (AppFrame.tsx), which a browser keeps only
 * for a page it counts as secure: https, or this machine's own names.
 */
export function canFrame(app: { manifestOnly: boolean }, href: string, page: { origin: string }): boolean {
  if (app.manifestOnly || !URL.canParse(href, page.origin)) return false;
  const u = new URL(href, page.origin), here = new URL(page.origin);
  if (!/^https?:$/.test(u.protocol)) return false;
  if (isPackage(href)) return here.protocol === "https:" || (LOOPBACK.test(here.hostname) && here.hostname !== "[::1]");
  if (/^\/_space\/open\//.test(u.pathname)) return false;
  return LOOPBACK.test(u.hostname) || (u.protocol === here.protocol && siteOf(u.hostname) === siteOf(here.hostname));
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
