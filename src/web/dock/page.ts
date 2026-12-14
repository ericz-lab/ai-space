/**
 * What the shared button reads from the page it sits on (docs/feedback.md#one-button-for-every-widget):
 * the colour theme and language the app set, and a spot for the button that stays inside the window.
 * Shared by every widget that docks there, so they all follow the page the same way.
 */

/** The page's colour theme as the app set it (`data-theme`, a `dark`/`light` class), else the system's. */
export function pageTheme(doc: Document, win: Window): "light" | "dark" {
  for (const el of [doc.documentElement, doc.body]) {
    if (!el) continue;
    const t = el.getAttribute("data-theme") ?? el.getAttribute("data-color-scheme") ?? el.getAttribute("data-mode");
    if (t === "dark" || t === "light") return t;
    if (el.classList.contains("dark")) return "dark";
    if (el.classList.contains("light")) return "light";
  }
  return win.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** The page's language: its `<html lang>`, Chinese or English. */
export function pageLang(doc: Document): "en" | "zh" {
  return /^zh/i.test(doc.documentElement.lang || "") ? "zh" : "en";
}

/** The button's corner offsets, kept inside the window. */
export function clampPosition(p: { right: number; bottom: number }, size: number, vw: number, vh: number, margin = 8): { right: number; bottom: number } {
  const maxR = Math.max(margin, vw - size - margin);
  const maxB = Math.max(margin, vh - size - margin);
  return { right: Math.round(Math.min(maxR, Math.max(margin, p.right))), bottom: Math.round(Math.min(maxB, Math.max(margin, p.bottom))) };
}

/** A position kept in storage, or null when there is none or it is not one. */
export function parsePosition(raw: string | null): { right: number; bottom: number } | null {
  try {
    const p: unknown = JSON.parse(raw ?? "null");
    if (!p || typeof p !== "object") return null;
    const { right, bottom } = p as Record<string, unknown>;
    if (typeof right === "number" && typeof bottom === "number" && Number.isFinite(right) && Number.isFinite(bottom)) return { right, bottom };
  } catch {
    /* not a position */
  }
  return null;
}

/** The storage key of the button's spot: Fix this's original key, so a spot dragged before the dock existed is kept. */
export const positionKey = (app: string): string => `space-feedback.pos.${app}`;
