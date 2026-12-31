/**
 * The window page's side of the bridge (src/preload/index.ts), and its words: the client's
 * (src/shared/i18n.ts) and, for words the web panel already has, the panel's own
 * (src/web/messages.ts), so the window says "Close" and "Cancel" as the panel does.
 */
import { createContext, useContext } from "react";
import { translate as panelTranslate, type Key as PanelKey } from "../../../../../src/web/messages.ts";
import { type Key, phoneWords, t as clientT, type Lang, type Vars } from "../../shared/i18n.ts";
import type { Bridge } from "../../shared/ipc.ts";
import { spaceOrigin } from "../../shared/scheme.ts";
import type { ClientState } from "../../shared/state.ts";

declare global {
  interface Window {
    space: Bridge;
  }
}

export const space: Bridge = window.space;

export type Words = { t: (key: Key, vars?: Vars) => string; p: (key: PanelKey, vars?: Vars) => string; lang: Lang };

export const words = (lang: Lang, brand: string, phone = false): Words => ({
  lang,
  t: (key, vars = {}) => {
    const text = clientT(lang, key, { brand, ...vars });
    return phone ? phoneWords(text) : text;
  },
  p: (key, vars) => panelTranslate(lang, key, vars),
});

export const StateContext = createContext<{ s: ClientState; w: Words } | null>(null);
export function useShell() {
  const c = useContext(StateContext);
  if (!c) throw new Error("no state");
  return c;
}

/** A picture of the Space (an app's icon) through the Space's own session; one of another site is left out. */
export function spaceImage(connId: string, spaceUrl: string, icon: string | undefined): string | undefined {
  // An app's icon may be an emoji rather than a picture (src/web/Tiles.tsx `isImgIcon`).
  if (!icon || !/^(\/|\.|https?:)/i.test(icon)) return undefined;
  try {
    const base = new URL(spaceUrl);
    const u = new URL(icon, base);
    if (u.origin !== base.origin) return undefined;
    return `${spaceOrigin(connId)}${u.pathname}${u.search}`;
  } catch {
    return undefined;
  }
}

/** "3 minutes ago" in the window's language. */
export function ago(lang: Lang, at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  const rtf = new Intl.RelativeTimeFormat(lang === "zh" ? "zh-CN" : "en", { numeric: "auto" });
  if (s < 60) return rtf.format(-s, "second");
  if (s < 3600) return rtf.format(-Math.round(s / 60), "minute");
  if (s < 86400) return rtf.format(-Math.round(s / 3600), "hour");
  return rtf.format(-Math.round(s / 86400), "day");
}

/**
 * No Space's Settings page beside the client's settings (the window's own page): the rows the
 * Space's page would hold (language, appearance, voice language, the desk pet) are the client's own
 * there (src/renderer/shell/ClientSettings.tsx).
 */
export const AloneContext = createContext(false);
export const useAlone = () => useContext(AloneContext);
