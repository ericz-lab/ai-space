import { defaultPreferences, resolveTokens, toCssVars } from "../../../../src/web/theme.ts";
import type { FloatLook } from "../shared/panel-look.ts";

/** Puts the panel's look on a floating window's page: the palette its page said it has, else the panel's default one. */
let worn: string[] = [];
export function wear({ dark, look, platform }: FloatLook & { platform: string }): void {
  const root = document.documentElement;
  const scheme = dark ? "dark" : "light";
  const vars = look?.scheme === scheme && look.vars["--bg"] ? look.vars : toCssVars(resolveTokens(defaultPreferences(), scheme));
  for (const k of worn) if (!(k in vars)) root.style.removeProperty(k);
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
  worn = Object.keys(vars);
  root.dataset.theme = scheme;
  root.style.colorScheme = scheme;
  root.dataset.platform = platform;
}
