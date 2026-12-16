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

/**
 * The page's controls and toasts the button steps aside for (docs/feedback.md#out-of-the-way).
 * `tabindex` alone is left out: scroll containers carry it.
 */
export const OBSTACLES = [
  "a[href]", "button", "input:not([type=hidden])", "select", "textarea", "summary", "label",
  "[role=button]", "[role=link]", "[role=tab]", "[role=menuitem]", "[role=checkbox]", "[role=switch]", "[role=slider]",
  "[contenteditable]:not([contenteditable=false])",
  "[role=status]", "[role=alert]", "[aria-live=polite]", "[aria-live=assertive]", ".toast", "[class*=toast]",
].join(",");

/** A box in viewport px. */
export type Box = { left: number; top: number; width: number; height: number };

/**
 * How many px the button at `box` (its corner spot) rises so that it covers none of the page's
 * controls: `obstacleAt(x, y)` gives the box of the control under a viewport point, or null. The
 * button is probed on a 3 x 3 grid with `gap` px around it and moved above the highest control it
 * meets, again until it meets none. A control taller than 40 % of the window cannot be stepped
 * around and is ignored; when the free spot would be more than `maxLift` px up, the button stays
 * in its corner (0): a column of controls is better covered at one corner than chased.
 */
export function liftAbove(box: Box, vh: number, obstacleAt: (x: number, y: number) => Box | null, gap = 8, maxLift = Math.round(vh * 0.4)): number {
  let lift = 0;
  for (let round = 0; round < 8; round++) {
    const top = box.top - lift - gap;
    const bottom = box.top - lift + box.height + gap;
    let highest = Infinity;
    for (const fy of [0, 0.5, 1]) {
      for (const fx of [0, 0.5, 1]) {
        const x = box.left - gap + fx * (box.width + 2 * gap - 1);
        const y = top + fy * (bottom - top - 1);
        const o = obstacleAt(x, y);
        if (o && o.height <= vh * 0.4) highest = Math.min(highest, o.top);
      }
    }
    if (highest === Infinity) return lift;
    const next = Math.ceil(box.top + box.height + gap - highest);
    if (next <= lift || next > maxLift) return 0;
    lift = next;
  }
  return 0;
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
