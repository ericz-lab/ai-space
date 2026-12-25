/**
 * Four colours to a whole scheme, and whether the result can be read (docs/interface.md#colours). Pure:
 * the Server refuses a set with it and the shell paints with it, so both mean the same.
 */
import type { Palette } from "./types.ts";

export const SCHEMES = ["light", "dark"] as const;
export type Scheme = (typeof SCHEMES)[number];

type Rgb = [number, number, number];

const HEX = /^#[0-9a-f]{6}$/;
export const isHex = (v: unknown): v is string => typeof v === "string" && HEX.test(v);

const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const hex = (c: Rgb): string => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const alpha = (c: string, a: number): string => `rgba(${rgb(c).join(", ")}, ${a})`;
/** `a` of `over` on `under`, as the eye gets it. */
const mix = (over: string, under: string, a: number): string => {
  const [o, u] = [rgb(over), rgb(under)];
  return hex([0, 1, 2].map((i) => o[i]! * a + u[i]! * (1 - a)) as Rgb);
};

const luminance = (c: string): number => {
  const [r, g, b] = rgb(c).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** WCAG contrast of two `#rrggbb` colours, 1 to 21. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const TEXT_RATIO = 7;
const QUIET_RATIO = 4.5;

/** How much of the text colour secondary text keeps: as little as still reads on both surfaces. */
function mutedAlpha(p: Palette): number {
  for (let a = 62; a < 100; a += 2) if ([p.ground, p.sheet].every((under) => contrast(mix(p.text, under, a / 100), under) >= QUIET_RATIO)) return a / 100;
  return 1;
}

/** Why a set cannot be used, in a sentence an agent can act on; null: it can. */
export function paletteProblem(p: Palette, scheme: Scheme): string | null {
  const ratio = (name: string, a: string, on: string, b: string, least: number) => {
    const r = contrast(a, b);
    return r >= least ? null : `${scheme}: ${name} ${a} on ${on} ${b} is ${(Math.floor(r * 10) / 10).toFixed(1)}:1, at least ${least}:1 is needed`;
  };
  const light = luminance(p.sheet) > 0.4;
  if (light !== (scheme === "light")) return `${scheme}: the sheet ${p.sheet} is ${light ? "light" : "dark"}`;
  return ratio("text", p.text, "sheet", p.sheet, TEXT_RATIO) ?? ratio("text", p.text, "ground", p.ground, TEXT_RATIO) ?? ratio("accent", p.accent, "sheet", p.sheet, QUIET_RATIO);
}

/** The theme tokens (src/web/theme.ts) a set gives; what is not here stays the theme's, the state colours among it. */
export function paletteTokens(p: Palette, scheme: Scheme) {
  const light = scheme === "light";
  return {
    background: p.ground,
    text: p.text,
    muted: alpha(p.text, mutedAlpha(p)),
    surface: light ? alpha(p.sheet, 0.7) : alpha(p.text, 0.06),
    surfaceStrong: p.sheet,
    panel: p.sheet,
    solid: p.sheet,
    border: alpha(p.text, 0.09),
    hairline: alpha(p.text, light ? 0.08 : 0.1),
    shadow: light ? alpha(p.text, 0.06) : "rgba(0, 0, 0, 0.35)",
    accent: p.accent,
    onAccent: contrast("#ffffff", p.accent) >= contrast("#0e1116", p.accent) ? "#ffffff" : "#0e1116",
    link: p.accent,
    focus: p.accent,
    code: alpha(p.text, 0.06),
    terminal: light ? p.sheet : p.ground,
    terminalText: p.text,
    selection: alpha(p.accent, light ? 0.18 : 0.3),
    inverse: p.sheet,
    glow: false,
    blur: 0,
  };
}
