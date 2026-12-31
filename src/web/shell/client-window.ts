import { useSyncExternalStore } from "react";
import { type Decoder, boolean, decodeValue, number, object, oneOf, optional, string } from "../../space/decode.ts";

/**
 * The desktop client's window around this page (docs/electron-desktop.md#one-head). Where the client gives
 * the page the window's top, it says so in an attribute of the document; the page draws what the
 * client's bar had there and answers with an attribute of its own, and the bar goes. What a button
 * asks of the client is a link to its own scheme, as the row to its settings is (../SettingsNav.tsx).
 */
export const WINDOW_ATTR = "data-client-window";
export const HEAD_ATTR = "data-window-head";

export type ClientWindow = {
  /** The Space on show and how it is reached. */
  name: string;
  state: "ok" | "wait" | "warn" | "bad";
  status: string;
  /** px at the left that the window's own buttons take; 0 in full screen. */
  room: number;
  back: boolean;
  forward: boolean;
  /** The client runs on a phone: its window is this page alone, and the rail's foot leads to its sheet. */
  phone?: boolean;
};
const clientWindow: Decoder<ClientWindow> = object({ name: string, state: oneOf(["ok", "wait", "warn", "bad"]), status: string, room: number, back: boolean, forward: boolean, phone: optional(boolean) });

export function readWindow(raw: string | null): ClientWindow | null {
  if (!raw) return null;
  try {
    return decodeValue(JSON.parse(raw), clientWindow, WINDOW_ATTR);
  } catch {
    return null; // another version of the client: it keeps its bar
  }
}

/** An attribute the client writes on the document, for `useSyncExternalStore`. */
export const attributeStore = (name: string) => ({
  now: () => (typeof document === "undefined" ? null : document.documentElement.getAttribute(name)),
  watch: (changed: () => void) => {
    const seen = new MutationObserver(changed);
    seen.observe(document.documentElement, { attributes: true, attributeFilter: [name] });
    return () => seen.disconnect();
  },
});
const given = attributeStore(WINDOW_ATTR);
export const useClientWindow = (): ClientWindow | null => readWindow(useSyncExternalStore(given.watch, given.now, () => null));

/** The phone clients' sheet: the Spaces, and what the client keeps on this phone. */
export const SHEET_LINK = "aispace://spaces";
/** The Spaces to choose from, as a menu of the client's under this point (px of the page's view). */
export const spacesLink = (x: number, y: number): string => `${SHEET_LINK}?x=${Math.round(x)}&y=${Math.round(y)}`;
