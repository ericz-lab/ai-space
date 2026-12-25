/**
 * Which of the two front ends this document shows (docs/unified-shell.md#where-each-one-opens). One page,
 * index.html, answers `/`, `/next` and `/classic`:
 *
 * - `/` is the shell in a browser, and the old panel in the hosts whose native parts talk to it: the
 *   desktop client (it bundles src/web and marks the root `data-panel-host="desktop"`) and the phone
 *   clients (the user agent `AISpaceMobile/<version>`).
 * - `/classic` is the old panel everywhere.
 * - `/next`, the shell's address before it had `/`, is the shell everywhere.
 */

export type Front = "shell" | "classic";
export const CLASSIC = "/classic";
export const NEXT = "/next";

/** What decides it: the address's path, the user agent, and the host's mark on the root. */
type Seat = { path: string; userAgent: string; host?: string | undefined };

/** The iPhone and Android clients' web views (WebSession.swift, WebSession.kt). */
const inPhoneApp = (userAgent: string) => /\bAISpaceMobile\//.test(userAgent);

export function frontOf({ path, userAgent, host }: Seat): Front {
  if (path === CLASSIC) return "classic";
  if (path === NEXT) return "shell";
  return host === "desktop" || inPhoneApp(userAgent) ? "classic" : "shell";
}

const SEAT: Seat =
  typeof location === "undefined" || typeof document === "undefined"
    ? { path: "/", userAgent: "" }
    : { path: location.pathname, userAgent: navigator.userAgent, host: document.documentElement.dataset.panelHost };

export const FRONT = frontOf(SEAT);
/** The path the old panel's own pages and links are at in this document: `/classic` where that is its address, else `/`. */
export const PANEL_PATH = SEAT.path === CLASSIC ? CLASSIC : "/";
/** The path the shell keeps its address at: `/`, but `/next` in a host whose `/` is the old panel. */
export const SHELL_PATH = frontOf({ ...SEAT, path: "/" }) === "shell" ? "/" : NEXT;
export const IN_PHONE_APP = inPhoneApp(SEAT.userAgent);
