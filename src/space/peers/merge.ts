import type { AgentView, AppView, ServiceView } from "../panel/view.ts";
import type { WidgetBlock } from "../panel/blocks.ts";
import type { WidgetView } from "../panel/widgets.ts";
import { SPACE_APP } from "../space-app.ts";
import type { PeerSnapshot } from "./client.ts";

/**
 * Turn a peer's snapshot into hub views: ids get the `<peer>/` prefix, file
 * routes are rewritten to the hub's proxy, the hub's own hidden set applies,
 * and a stale snapshot reports no health it cannot vouch for.
 */

export const peerId = (peer: string, id: string) => `${peer}/${id}`;

/** A path route on the peer (`/api/apps/x/icon`) becomes the hub's proxy route; emoji and absolute URLs pass. */
export function peerRoute(peer: string, s: string): string {
  return s.startsWith("/api/") ? `/api/peers/${encodeURIComponent(peer)}/${s.slice("/api/".length)}` : s;
}

export function mergeAgent(peer: string, a: AgentView, stale = false): AgentView {
  return { ...a, id: peerId(peer, a.id), peer, stale, avatar: peerRoute(peer, a.avatar), appIcon: peerRoute(peer, a.appIcon) };
}

/** Every app of the snapshot, `hidden` set from the hub's layout; the caller filters. */
export function mergeApps(peer: string, snap: PeerSnapshot, hidden: Set<string>, stale: boolean): AppView[] {
  return snap.apps.map((a) => ({
    ...a,
    id: peerId(peer, a.name),
    peer,
    stale,
    icon: peerRoute(peer, a.icon),
    hidden: hidden.has(peerId(peer, a.name)),
    // A peer app is never deleted from the hub, whatever it is on its own machine.
    manifestOnly: false,
    ...(a.service ? { service: { port: a.service.port, health: stale ? "unknown" : a.service.health } } : {}),
    // The direct site passes on; its `open` entry is a path on the peer's own panel, nothing on this one.
    ...(a.direct ? { direct: { url: a.direct.url, space: a.direct.space } } : {}),
    agents: a.agents.map((ag) => mergeAgent(peer, ag, stale)),
    widgets: a.widgets.map((w) => ({ ...w, id: peerId(peer, w.id) })),
  }));
}

/** Agents of apps the hub does not hide, marked stale when the peer is: the chat shows that machine offline. */
export function mergeAgents(peer: string, snap: PeerSnapshot, hidden: Set<string>, stale = false): AgentView[] {
  return snap.agents.filter((a) => !hidden.has(peerId(peer, a.app))).map((a) => mergeAgent(peer, a, stale));
}

/** The implicit assistants of the same apps, for a list that asks for them. */
export function mergeImplicitAgents(peer: string, snap: PeerSnapshot, hidden: Set<string>, stale = false): AgentView[] {
  return mergeAgents(peer, { ...snap, agents: snap.implicitAgents ?? [] }, hidden, stale);
}

/**
 * Widgets of apps the hub does not hide; items keep their last payload, marked stale when the peer is.
 * Actions are not forwarded to a peer's app (v1), so a peer's card loses its card-level `actions` and
 * every block's `action`, in `blocks` and in `views`; views and copy pass through.
 */
export function mergeWidgets(peer: string, snap: PeerSnapshot, hidden: Set<string>, stale: boolean): WidgetView[] {
  return snap.widgets.filter((w) => !hidden.has(peerId(peer, w.app))).map((w) => withoutActions({ ...(w.app === SPACE_APP ? withPlaces(peer, w) : w), id: peerId(peer, w.id), peer, stale, icon: peerRoute(peer, w.icon) }));
}

/**
 * A made widget names places of the Space it is from (docs/dashboards.md#made-widgets): a conversation or an app
 * is the hub's entry for it, and any other place has no address here.
 */
function withPlaces(peer: string, w: WidgetView): WidgetView {
  const there = (url: string): string => {
    if (!url.startsWith("/")) return url;
    const at = /^\/#\/(talk|app)\/([^/?]+)$/.exec(url);
    return at ? `/#/${at[1]}/${encodeURIComponent(peerId(peer, decoded(at[2]!)))}` : "";
  };
  const moved = (blocks: WidgetBlock[]) => blocks.map((b) => {
    const { url, ...rest } = b;
    const to = url && there(url);
    const at = (to ? { ...rest, url: to } : rest) as WidgetBlock;
    return at.type === "tanks" ? { ...at, tanks: at.tanks.map(({ url: u, ...t }) => ({ ...t, ...(u && there(u) ? { url: there(u) } : {}) })) } : at;
  });
  const at = { ...w, link: there(w.link), ...(w.conversation ? { conversation: peerId(peer, w.conversation) } : {}) };
  if (!at.ok) return at;
  return {
    ...at,
    items: at.items.map((i) => ({ ...i, url: there(i.url) })),
    ...(Array.isArray(at.blocks) ? { blocks: moved(at.blocks) } : {}),
    ...(Array.isArray(at.views) ? { views: at.views.map((v) => ({ ...v, blocks: moved(v.blocks) })) } : {}),
  };
}

const decoded = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

function withoutActions(w: WidgetView): WidgetView {
  if (!w.ok) return w;
  const { actions: _, ...rest } = w;
  const strip = (blocks: WidgetBlock[]) => blocks.map((b) => {
    if (!b.action) return b;
    const { action: __, ...plain } = b;
    return plain as WidgetBlock;
  });
  return {
    ...rest,
    ...(Array.isArray(w.blocks) ? { blocks: strip(w.blocks) } : {}),
    ...(Array.isArray(w.views) ? { views: w.views.map((v) => ({ ...v, blocks: Array.isArray(v.blocks) ? strip(v.blocks) : [] })) } : {}),
  };
}

export function mergeServices(peer: string, snap: PeerSnapshot, hidden: Set<string>, stale: boolean): ServiceView[] {
  return snap.services.map((s) => ({ ...s, peer, icon: peerRoute(peer, s.icon), health: stale ? "unknown" : s.health, hidden: s.hidden || hidden.has(peerId(peer, s.app)) }));
}

/**
 * One tile per page: a peer app whose `url` is already on the panel (a local
 * app's, or an earlier peer's) is the same thing to open, so it is dropped.
 * An app deployed on several machines that share their data (the usage
 * dashboard) gets every machine's `url` pointed at one hostname and shows
 * once, wherever the panel is. Entries without a url are kept, and a local
 * link app does not suppress a peer's real app.
 */
export function dropSameUrl(local: AppView[], remote: AppView[]): AppView[] {
  // A local link app (manifest only) does not count: the peer's real app supersedes it (docs/peers.md, duplicates).
  const seen = new Set(local.filter((a) => !a.manifestOnly).map((a) => a.url).filter((u): u is string => !!u));
  const out: AppView[] = [];
  for (const a of remote) {
    if (a.url) {
      if (seen.has(a.url)) continue;
      seen.add(a.url);
    }
    out.push(a);
  }
  return out;
}

/** The same rule for widget cards: a peer widget whose `link` is already on the panel is dropped. */
export function dropSameLink(local: WidgetView[], remote: WidgetView[]): WidgetView[] {
  const seen = new Set(local.map((w) => w.link).filter(Boolean));
  const out: WidgetView[] = [];
  for (const w of remote) {
    // A made widget leads to its conversation, where another may have been made too.
    if (w.link && w.app !== SPACE_APP) {
      if (seen.has(w.link)) continue;
      seen.add(w.link);
    }
    out.push(w);
  }
  return out;
}
