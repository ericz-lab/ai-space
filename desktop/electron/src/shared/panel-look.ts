/**
 * How a Space's panel looks, as its page says it (its scheme and the tokens it paints on its root,
 * src/web/theme.ts), checked before the window wears it: the page is not the client's own. Pure.
 */
export type PanelLook = { scheme: "light" | "dark"; vars: Record<string, string> };

/** What a floating window of the client wears (src/main/float-look.ts, src/renderer/wear.ts). */
export type FloatLook = { dark: boolean; look: PanelLook | null };

const VAR = /^--[a-z0-9-]{1,40}$/;

/** A look as a page sent it, or null: only custom properties with plain values. */
export function cleanLook(raw: unknown): PanelLook | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { scheme?: unknown; vars?: unknown };
  if (r.scheme !== "light" && r.scheme !== "dark") return null;
  const vars: Record<string, string> = {};
  if (r.vars && typeof r.vars === "object")
    for (const [k, v] of Object.entries(r.vars as Record<string, unknown>).slice(0, 80)) if (VAR.test(k) && typeof v === "string" && v.length < 120 && !/[;{}<>]|url\(/i.test(v)) vars[k] = v;
  return { scheme: r.scheme, vars };
}
