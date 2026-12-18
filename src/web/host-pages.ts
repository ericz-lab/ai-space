/**
 * Built-in pages inside a host's running panel (docs/panel.md#built-in-pages-in-a-host): under a
 * host that draws its own tabs (the desktop client, `data-panel-host="desktop"`), a built-in's page
 * (`/?page=settings`, a chat page `/?page=chat&agent=…`) is not a new tab of its own: the one panel
 * document already running shows it as a page, filling the area, and keeps it while the host keeps
 * its tab. Several stay mounted at once (each keeps its state: a terminal's session, a chat's
 * stream); one is in front, or none (the screens and the library show). Pure: App.tsx holds the list.
 *
 * The host steers them by the address's fragment, read and cleared as the panel's other links are:
 * `#page=settings[&section=…]`, `#page=orders[&order=…|&group=…]`, `#page=chat&agent=…&session=…` (open it, or bring it to the front),
 * `#page-close=<id>` and `#page-reload=<id>` (by the page's id, below). The panel says what is open
 * on its root (`data-panel-pages`, `data-panel-front`) for the host to draw its tabs.
 */
import { pageAgent, pageSection, type PanelPage, parsePanelPage } from "./panel-link.ts";

export type HostPage = {
  /** `builtin:<name>`, or `chat:<agent>` for a chat page: one per built-in, one per agent. */
  id: string;
  page: PanelPage | "chat";
  /** The page's query, as its address has it (`?page=chat&agent=notes%2Fwriter&session=s1`). */
  search: string;
  /** Its React key: a new one mounts the page afresh (a reload, an address that says more). */
  key: number;
};

export type HostPageLink = { do: "open"; search: string } | { do: "close" | "reload"; id: string };

const ID = /^(?:builtin:[a-z]{1,16}|chat:[^\s#&]{1,200})$/;

/** The id a page's query stands for; null when it names no page (a chat page then needs its agent: `fallback`). */
export function hostPageId(search: string, fallbackAgent?: string): string | null {
  const page = parsePanelPage(search);
  if (!page) return null;
  if (page !== "chat") return `builtin:${page}`;
  const agent = pageAgent(search) ?? fallbackAgent;
  return agent ? `chat:${agent}` : null;
}

/** A host's page command in a fragment; null for any other fragment, which the panel's other links read. */
export function parseHostPageLink(hash: string): HostPageLink | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (raw.startsWith("page=")) return parsePanelPage(`?${raw}`) ? { do: "open", search: `?${raw}` } : null;
  const m = /^page-(close|reload)=(.+)$/.exec(raw);
  if (!m) return null;
  let id: string;
  try {
    id = decodeURIComponent(m[2]!);
  } catch {
    return null;
  }
  return ID.test(id) ? { do: m[1] as "close" | "reload", id } : null;
}

/** The query without what only says where to start (a Settings page's section, an Orders page's order or group): what tells two asks of one page apart. */
function says(search: string): string {
  const q = new URLSearchParams(search);
  q.delete("page");
  q.delete("agent");
  const page = parsePanelPage(search);
  if (page === "settings") q.delete("section");
  if (page === "orders") {
    q.delete("order");
    q.delete("group");
  }
  q.sort();
  return q.toString();
}

/**
 * The pages once `search` is asked for: a page not open yet is added (last); one open already
 * stays as it is (its place in it kept), unless the ask says more than the page shows (another
 * conversation, a shortcut to run), which mounts it afresh on that address. A Settings page's
 * section is not "more": the panel moves the page there (`pageSection`); nor is an Orders page's
 * order or group, which the open page goes to (`pageOrder`), keeping what its box holds.
 */
export function openHostPage(pages: HostPage[], search: string, nextKey: number, fallbackAgent?: string): { pages: HostPage[]; id: string | null } {
  const id = hostPageId(search, fallbackAgent);
  const page = parsePanelPage(search);
  if (!id || !page) return { pages, id: null };
  const cur = pages.find((p) => p.id === id);
  if (!cur) return { pages: [...pages, { id, page, search, key: nextKey }], id };
  if (!says(search) || says(search) === says(cur.search)) return { pages, id };
  return { pages: pages.map((p) => (p === cur ? { ...p, search, key: nextKey } : p)), id };
}

/** A page mounted afresh on its address (the host's Reload). */
export const reloadHostPage = (pages: HostPage[], id: string, nextKey: number) => pages.map((p) => (p.id === id ? { ...p, key: nextKey } : p));

/** The section a Settings page was asked at, if any. */
export const hostPageSection = (search: string) => pageSection(search);

/** Whether an address is a built-in's page of this panel (`/?page=…` on its own origin), which a host shows in place. */
export function pageAddress(href: string, origin: string): string | null {
  let u: URL;
  try {
    u = new URL(href, origin);
  } catch {
    return null;
  }
  if (u.origin !== origin || (u.pathname !== "/" && u.pathname !== "/index.html") || !parsePanelPage(u.search)) return null;
  return u.search;
}
