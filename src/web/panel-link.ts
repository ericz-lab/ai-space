import { parseUrl } from "../space/parse-url.ts";
import type { AgentInfo } from "./api.ts";
import { groupKeyOf } from "./agent-groups.ts";
import { isSectionName, sectionNow } from "./settings-host.ts";
import { linkedSession } from "./develop/develop-rules.ts";
import { CLASSIC, FRONT, PANEL_PATH } from "./front.ts";
import { BUILTINS } from "./screens.ts";

/**
 * Links into the panel (docs/panel.md#panel-links): the address's fragment names a window to open
 * once the page is up, so a desktop client can show the Inbox, the Terminal, Settings, the App Store or a chat
 * without a native copy of them. `#chat=<app>/<agent>&text=…` opens that agent's chat with the
 * text in its message field. The text is a draft: it is never sent, so a link from anywhere cannot
 * make an agent act. `#order=<id>` opens Orders on that order's topic (docs/orders.md): the link
 * a capture answers with; `#group=<id>` opens it on that group (a group's notification); `#orders`
 * (also `#orders=<topic>`, the link of a topic with no order) opens it as it is. Where pages are tabs (a browser, a
 * host) these lead to the Orders page, `orderPageHref`, on that order or group; in the phone app
 * they open the Orders window over the page. `#develop=<id>` opens the Develop page on that session
 * (docs/develop.md). The panel clears the fragment once it is read.
 */
export type PanelLink =
  | { open: "chat"; agent: string | null; text: string }
  | { open: "orders"; order?: number; group?: number }
  | { open: "develop"; session?: number }
  | { open: "settings"; section?: string }
  | { open: Exclude<PanelPage, "orders" | "develop" | "settings"> };

/** The windows a link or a page names: every built-in (screens.ts); a desktop client keeps the same list (desktop/electron/src/shared/open.ts `BUILTIN_PAGES`, its test compares). */
export const WINDOWS = BUILTINS;

/**
 * A built-in tile's own page (docs/panel.md#built-in-pages): `/?page=<name>` shows that window
 * alone, filling the tab, so a built-in tile opens in a new tab as an app's tile does. Unlike a
 * fragment link the address is kept, and a reload shows the same page again. The floating chat's
 * "open in a new tab" button leads to `/?page=chat&agent=<id>&session=<sid>`: the chat as a page,
 * on that agent (found as a chat link's is) and, when a session is named, resuming it.
 * The old panel at `/classic` (front.ts) keeps its own pages there; the shell reads such an address as
 * a page of its own (shell-rules.ts `oldAddress`).
 */
export type PanelPage = (typeof WINDOWS)[number];
export const pageHref = (name: PanelPage) => `${PANEL_PATH}?page=${name}`;
export const chatHref = (agent: string, session?: string | null) => `${PANEL_PATH}?page=chat&agent=${encodeURIComponent(agent)}${session ? `&session=${encodeURIComponent(session)}` : ""}`;
export function parsePanelPage(search: string): PanelPage | "chat" | null {
  const name = new URLSearchParams(search).get("page");
  return name === "chat" ? "chat" : (WINDOWS.find((w) => w === name) ?? null);
}
/** The agent a chat page names; null for any other page, and for a chat page that names none. */
export const pageAgent = (search: string) => (parsePanelPage(search) === "chat" ? new URLSearchParams(search).get("agent")?.trim() || null : null);
/**
 * The section a Settings page names (`/?page=settings&section=models`, a host's
 * `section=client:voice`); null for any other page, and for one that names none or a malformed one.
 */
export const pageSection = (search: string) => {
  if (parsePanelPage(search) !== "settings") return null;
  const s = new URLSearchParams(search).get("section");
  return isSectionName(s) ? sectionNow(s) : null;
};
/** The order or group an Orders page opens on (`/?page=orders&order=12`, `&group=3`); null for any other page, and for one that names none or a malformed one. */
export function pageOrder(search: string): { order: number } | { group: number } | null {
  if (parsePanelPage(search) !== "orders") return null;
  const q = new URLSearchParams(search);
  for (const key of ["order", "group"] as const) {
    const id = Number(q.get(key) || NaN);
    if (Number.isInteger(id) && id > 0) return key === "order" ? { order: id } : { group: id };
  }
  return null;
}
/** The Orders page's address, on an order or a group when one is named. */
export const orderPageHref = (to: { order?: number; group?: number }) => (to.order ? `${PANEL_PATH}?page=orders&order=${to.order}` : to.group ? `${PANEL_PATH}?page=orders&group=${to.group}` : pageHref("orders"));
/** The session a chat page resumes; null when it names none. */
export const pageSession = (search: string) => (parsePanelPage(search) === "chat" ? new URLSearchParams(search).get("session")?.trim() || null : null);
/** The page this tab was opened as; null in the launcher, in the shell, and outside a browser. */
export const PAGE: PanelPage | "chat" | null = typeof location === "undefined" || FRONT === "shell" ? null : parsePanelPage(location.search);

/** The same cap as an `aispace://chat` link's text in the desktop clients. */
export const MAX_DRAFT = 20_000;

/** The link a fragment holds; null for any other fragment, which the panel leaves alone. */
export function parsePanelLink(hash: string): PanelLink | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const first = [...params.keys()][0];
  if (first === "chat") {
    const agent = params.get("chat")?.trim() || null;
    return { open: "chat", agent, text: (params.get("text") ?? "").slice(0, MAX_DRAFT) };
  }
  if (first === "order" || first === "group") {
    const id = Number(params.get(first));
    return Number.isInteger(id) && id > 0 ? { open: "orders", ...(first === "order" ? { order: id } : { group: id }) } : null;
  }
  if (first === "develop") {
    const raw = params.get("develop");
    if (!raw) return { open: "develop" };
    const id = linkedSession(raw);
    return id ? { open: "develop", session: id } : null;
  }
  // `#settings=<section>` opens Settings on that section (a Space's, or a host's `client:voice`).
  if (first === "settings") {
    const section = params.get("settings");
    if (!section) return { open: "settings" };
    return isSectionName(section) ? { open: "settings", section: sectionNow(section) } : null;
  }
  // `#orders=<topic>` (a topic with no order to link to) opens Orders as `#orders` does; the topic is not opened.
  if (first === "orders") return { open: "orders" };
  const name = WINDOWS.find((w) => w === first);
  return name && !params.get(name) ? { open: name } : null;
}

/**
 * Links to a page of the row (docs/panel.md#panel-links), for a host that draws its own way between
 * them (the desktop client's bar): `#library`, `#screen=<n>` (1 is home; `#screen` alone leaves the
 * library for the screen shown last), and `#new-screen`, which makes an empty screen and shows it.
 * Cleared once read, as the window links are.
 */
export type PageLink = { to: "library" } | { to: "screen"; n: number | null } | { to: "new-screen" };

export function parsePageLink(hash: string): PageLink | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (raw === "library") return { to: "library" };
  if (raw === "new-screen") return { to: "new-screen" };
  if (raw === "screen") return { to: "screen", n: null };
  const m = /^screen=([1-9]\d{0,2})$/.exec(raw);
  return m ? { to: "screen", n: Number(m[1]) } : null;
}

/**
 * What a link made elsewhere (`/#order=12` of the inbox, `/?page=…` of a widget's row) is inside the
 * panel at `/classic`, so a person who works there stays there; null for any other address.
 */
export function classicAddress(href: string, origin: string): string | null {
  const u = parseUrl(href, origin);
  if (!u || u.origin !== origin || u.pathname !== "/") return null;
  return parsePanelPage(u.search) || parsePanelLink(u.hash) || parsePageLink(u.hash) ? `${CLASSIC}${u.search}${u.hash}` : null;
}

/**
 * The agent a link names: an exact id, else `<app>/<agent>` on any machine, the local one first.
 * Null when the Space has no such agent; the chat then stays on the agent it shows.
 */
export function linkedAgent(agents: AgentInfo[], ref: string): AgentInfo | null {
  const exact = agents.find((a) => a.id === ref && !a.peer) ?? agents.find((a) => a.id === ref);
  if (exact) return exact;
  const same = agents.filter((a) => groupKeyOf(a) === ref);
  return same.find((a) => !a.peer) ?? same.find((a) => !a.stale) ?? same[0] ?? null;
}

/** A draft added to what the field already holds, as the desktop clients' Quick Chat does. */
export const withDraft = (current: string, text: string) => (current.trim() ? `${current}\n\n${text}` : text);
