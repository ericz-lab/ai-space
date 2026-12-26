/**
 * The client's own update as its pages show it (docs/electron-desktop.md#updates): the state About
 * draws (`features.update`), the channels it calls, and what the shell's page is told. That page has no
 * bridge (shell-page.ts): the client writes one attribute on its document (src/web/shell/client-update.ts
 * reads it), and a press is a link to the client's own scheme.
 */
import type { FailReason, ManualReason, OffReason } from "../core/update.ts";
import type { Result } from "./ipc.ts";

/** Why the last look or download came to nothing: words for each are in strings/update.ts. */
export type UpdateProblem = "offline" | "answer" | "size" | "sum" | "room" | "unpack" | "signature" | "other-app" | "start" | "disk";

export type UpdateState =
  | { kind: "off"; why: OffReason }
  /** Not looked yet. */
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "current" }
  /** Newer, and waiting to be asked for: automatic downloads are off. */
  | { kind: "available"; version: string }
  | { kind: "downloading"; version: string; percent: number }
  /** Unpacked and checked. */
  | { kind: "preparing"; version: string }
  | { kind: "ready"; version: string }
  /** Newer, and the person's to install: the client does not replace this copy. */
  | { kind: "manual"; version: string; why: ManualReason; url: string }
  /** Tried before, and the version before was put back. */
  | { kind: "failed"; version: string; why: FailReason }
  | { kind: "problem"; why: UpdateProblem; detail?: string };

/** `held`: the Server on this computer is being installed, so no restart is offered until it is done. */
export type UpdateView = { auto: boolean; state: UpdateState; asked?: number; held?: boolean };

export const UPDATE_LOADING: UpdateView = { auto: true, state: { kind: "idle" } };

/** Downloads by itself unless it was turned off. */
export const parseAuto = (raw: unknown): boolean => (raw as { auto?: unknown } | undefined)?.auto !== false;

declare module "./ipc.ts" {
  interface Invokes {
    "update.check": () => Result<true>;
    /** Fetches the newer version found, with automatic downloads off. */
    "update.download": () => Result<true>;
    "update.install": () => Result<true>;
    "update.setAuto": (on: boolean) => Result<true>;
    /** The page to download the newer version from, in the browser. */
    "update.openDownload": () => Result<true>;
  }
}

const UPDATE_ATTR = "data-client-update";
/**
 * What the shell's page is told: the version that waits for a restart, and how often a press found
 * something a restart would cut off, so the page asks once in place (`asked` grew).
 */
export type ShellUpdate = { version: string; asked: number };
export const updateScript = (u: ShellUpdate | null) => `(() => { const r = document.documentElement, v = ${JSON.stringify(u && JSON.stringify(u))};
  if (v === null) r.removeAttribute("${UPDATE_ATTR}"); else if (r.getAttribute("${UPDATE_ATTR}") !== v) r.setAttribute("${UPDATE_ATTR}", v); })()`;

/** The same, from the window's state. */
export function shellUpdate(features: Record<string, unknown>): ShellUpdate | null {
  const v = features.update as UpdateView | undefined;
  return v?.state.kind === "ready" && !v.held ? { version: v.state.version, asked: v.asked ?? 0 } : null;
}

/** The link of the page's pill: `sure` once the person was asked. Null for any other link. */
export function updateLink(url: string): { sure: boolean } | null {
  const m = /^aispace:\/\/update\/?(\?sure=1)?$/i.exec(url);
  return m && { sure: !!m[1] };
}
