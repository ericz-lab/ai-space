/** A page of the client's own wears the theme of the Space on show: its tokens, its scheme, the client's language. */
import { useLayoutEffect, useRef } from "react";
import type { PanelLook } from "../../shared/panel-look.ts";
import type { ClientState } from "../../shared/state.ts";

/** `look` null: the client's own light or dark ground. */
export function useLook(s: ClientState | null, look: PanelLook | null): void {
  const painted = useRef<string[]>([]);
  useLayoutEffect(() => {
    if (!s) return;
    const root = document.documentElement;
    const scheme = look?.scheme ?? (s.dark ? "dark" : "light");
    for (const k of painted.current) if (!look || !(k in look.vars)) root.style.removeProperty(k);
    for (const [k, v] of Object.entries(look?.vars ?? {})) root.style.setProperty(k, v);
    painted.current = Object.keys(look?.vars ?? {});
    root.dataset.theme = scheme;
    root.style.colorScheme = scheme;
    root.dataset.platform = s.platform;
    root.toggleAttribute("data-phone", s.phone);
    root.lang = s.lang === "zh" ? "zh-CN" : "en";
  }, [s?.dark, s?.platform, s?.phone, s?.lang, JSON.stringify(look)]);
}
