/**
 * Design-system pages: `design-system.json` at the root holds a brand's tokens (colours, type,
 * spacing, radii, shadows, motion, breakpoints), its components (an HTML preview file each) and
 * its assets. W-Pages shows it as a brand book and derives `_k/tokens.css` and `_k/tokens.json`
 * from it, so other pages can use the system with one `<link>`.
 *
 * ```json
 * {
 *   "name": "Tidewell",
 *   "description": "Calm notes for teams.",
 *   "colors": {
 *     "palettes": { "Tide": { "tide-50": "#EEF6F6", "tide-700": "#145E63" } },
 *     "roles": {
 *       "background": { "value": "#FBFAF7", "dark": "#0E1A1C", "usage": "The page" },
 *       "text": { "value": "{tide-900}", "dark": "#E8EFEE" },
 *       "accent": "{tide-700}"
 *     }
 *   },
 *   "typography": {
 *     "families": { "sans": { "stack": "Geist, system-ui, sans-serif", "files": [{ "src": "fonts/geist.woff2", "weight": "100 900" }] } },
 *     "styles": { "body": { "family": "sans", "size": 16, "lineHeight": 1.5, "weight": 400 } }
 *   },
 *   "spacing": { "1": 4, "2": 8 }, "radii": { "md": 8 }, "shadows": { "sm": "0 1px 2px rgb(0 0 0 / .08)" },
 *   "motion": { "durations": { "fast": 120 }, "easings": { "standard": "cubic-bezier(.2,0,0,1)" } },
 *   "breakpoints": { "md": 768 },
 *   "components": [{ "id": "button", "title": "Button", "file": "components/button.html", "notes": "components/button.md" }],
 *   "assets": [{ "file": "assets/logo.svg", "title": "Logo", "group": "Logos", "note": "On light grounds" }],
 *   "guide": "guide.md"
 * }
 * ```
 *
 * A token is a value (string, or a number in the group's unit) or `{ value, dark?, usage? }`. A
 * colour may name another colour as `{name}`. Every token has a path (`color.accent`,
 * `type.body`, `space.2`), which is its key for comments, and a CSS custom property
 * (`--color-accent`, `--text-body`, `--space-2`). Pure: the server checks and derives with it, the
 * viewer reads the same shapes.
 */
import { PageError } from "../../errors.ts";

export const SYSTEM_FILE = "design-system.json";

export type Group = "color" | "font" | "type" | "space" | "radius" | "shadow" | "duration" | "ease" | "breakpoint";

/** One token, resolved: `value` (light, or the only value) and `dark` when it differs in dark mode. */
export type Token = {
  path: string;
  group: Group;
  name: string;
  value: string;
  dark?: string;
  usage?: string;
  /** The CSS custom property, with its leading dashes. */
  css: string;
  /** The `{name}` it was written as, when it named another colour. */
  ref?: string;
  /** Where it is in design-system.json, for the agent ("colors.roles.accent"). */
  at: string;
};

export type FontFile = { src: string; weight: string; style: string; family: string };
export type Family = Token & { files: FontFile[] };
export type TypeStyle = Token & { family: string; size: string; lineHeight: string; weight: string; tracking: string };
export type Palette = { name: string; tokens: Token[] };
export type Component = { id: string; title: string; description: string; file: string; height?: number; notes?: string };
export type Asset = { file: string; title: string; note: string; group: string };
export type Pair = { text: string; bg: string };

export type System = {
  name: string;
  description: string;
  version: string;
  palettes: Palette[];
  roles: Token[];
  families: Family[];
  styles: TypeStyle[];
  spacing: Token[];
  radii: Token[];
  shadows: Token[];
  durations: Token[];
  easings: Token[];
  breakpoints: Token[];
  components: Component[];
  assets: Asset[];
  guide?: string;
  /** Text-on-ground pairs to check: the ones given, else those inferred from role names. */
  pairs: Pair[];
};

export const MAX_TOKENS = 600;
export const MAX_COMPONENTS = 120;
export const MAX_ASSETS = 200;
const NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,47}$/;
const ID = /^[A-Za-z0-9_-]{1,40}$/;

const bad = (detail: string) => new PageError("design_system_invalid", 400, detail.slice(0, 300));
const badToken = (detail: string) => new PageError("design_system_bad_token", 400, detail.slice(0, 300));
const str = (v: unknown, n: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** `{name}`: another colour, by name. */
const REF = /^\{([A-Za-z0-9][A-Za-z0-9-]{0,47})\}$/;

/** A value that can go into a CSS declaration as it is (no braces, semicolons or markup), or a `{name}`. */
function cssValue(v: string, where: string): string {
  if (REF.test(v)) return v;
  if (!v || v.length > 400 || /[;{}<>]|\/\*/.test(v) || /\burl\s*\(/i.test(v)) throw badToken(`${where}: ${JSON.stringify(v)}`);
  return v;
}

/** A clean file path inside the page (no leading `/`, no `..`), checked to exist. */
export function filePath(v: unknown, where: string, has: (p: string) => boolean, ext?: RegExp): string {
  if (typeof v !== "string" || !v.trim()) throw bad(`${where}: file`);
  const parts = v.trim().replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter((s) => s !== "" && s !== ".");
  if (!parts.length || parts.some((s) => s === "..") || parts[0] === "_k") throw bad(`${where}: file ${v}`);
  const path = parts.join("/");
  if (ext && !ext.test(path)) throw bad(`${where}: ${path} is not the right kind of file`);
  if (!has(path)) throw new PageError("design_system_file_missing", 400, `${where}: ${path}`);
  return path;
}

type Raw = { value: string; dark?: string; usage?: string };

/** A token's raw form: a string, a number with the group's unit, or `{ value, dark?, usage? }`. */
function raw(v: unknown, where: string, unit = "", refs = false): Raw {
  const one = (x: unknown, w: string): string => {
    if (typeof x === "number" && Number.isFinite(x)) return `${Math.round(x * 1000) / 1000}${unit}`;
    if (typeof x === "string" && REF.test(x.trim()) && !refs) throw badToken(`${w}: only colours may name another token (${x})`);
    if (typeof x === "string" && x.trim()) return cssValue(x.trim(), w);
    throw badToken(`${w}: a value`);
  };
  if (obj(v)) {
    const r: Raw = { value: one(v.value, where) };
    if (v.dark !== undefined) r.dark = one(v.dark, `${where} (dark)`);
    const usage = str(v.usage, 400);
    if (usage) r.usage = usage;
    return r;
  }
  return { value: one(v, where) };
}

/** The entries of a token map, in the order written, with checked names. */
function entries(v: unknown, where: string): [string, unknown][] {
  if (v === undefined) return [];
  if (!obj(v)) throw bad(`${where}: an object of name -> value`);
  const out = Object.entries(v);
  for (const [name] of out) if (!NAME.test(name)) throw badToken(`${where}: name ${JSON.stringify(name)} (letters, digits and -, up to 48)`);
  return out;
}

function simple(v: unknown, at: string, group: Group, prefix: string, unit = ""): Token[] {
  return entries(v, at).map(([name, x]) => {
    const r = raw(x, `${at}.${name}`, unit);
    const t: Token = { path: `${group}.${name}`, group, name, value: r.value, css: `--${prefix}-${name}`, at: `${at}.${name}` };
    if (r.dark && r.dark !== r.value) t.dark = r.dark;
    if (r.usage) t.usage = r.usage;
    return t;
  });
}

/** Reads and checks `design-system.json`; `has` says whether the page has a file. Throws a `design_system_*` PageError. */
export function parseSystem(text: string, has: (path: string) => boolean): System {
  let r: unknown;
  try {
    r = JSON.parse(text);
  } catch (e) {
    throw bad(`not JSON: ${(e as Error).message}`);
  }
  if (!obj(r)) throw bad("not an object");
  const name = str(r.name, 120);
  if (!name) throw bad("name: the system's name");

  // Colours: palettes of plain colours, then roles that may name them.
  const colors = r.colors === undefined ? {} : r.colors;
  if (!obj(colors)) throw bad("colors: an object with palettes and roles");
  const palettes: Palette[] = [];
  const rawColors = new Map<string, Raw & { at: string; palette?: string }>();
  const addColor = (n: string, x: Raw & { at: string; palette?: string }) => {
    if (rawColors.has(n)) throw new PageError("design_system_duplicate", 400, `color ${n}`);
    rawColors.set(n, x);
  };
  if (colors.palettes !== undefined) {
    if (!obj(colors.palettes)) throw bad("colors.palettes: an object of palette name -> colours");
    for (const [pname, list] of Object.entries(colors.palettes)) {
      if (!pname.trim() || pname.length > 60) throw bad(`colors.palettes: name ${JSON.stringify(pname)}`);
      for (const [n, x] of entries(list, `colors.palettes.${pname}`)) addColor(n, { ...raw(x, `colors.palettes.${pname}.${n}`, "", true), at: `colors.palettes.${pname}.${n}`, palette: pname });
    }
  }
  for (const [n, x] of entries(colors.roles, "colors.roles")) addColor(n, { ...raw(x, `colors.roles.${n}`, "", true), at: `colors.roles.${n}` });
  const resolve = (v: string, mode: "value" | "dark", seen: string[]): string => {
    const m = REF.exec(v);
    if (!m) return v;
    const target = rawColors.get(m[1]!);
    if (!target) throw new PageError("design_system_bad_ref", 400, `${seen[0]}: ${v}`);
    if (seen.includes(m[1]!)) throw new PageError("design_system_bad_ref", 400, `${seen.join(" -> ")} -> ${m[1]} (a loop)`);
    return resolve(mode === "dark" ? (target.dark ?? target.value) : target.value, mode, [...seen, m[1]!]);
  };
  const colorTokens = new Map<string, Token>();
  for (const [n, x] of rawColors) {
    const value = resolve(x.value, "value", [n]);
    const dark = resolve(x.dark ?? x.value, "dark", [n]);
    const t: Token = { path: `color.${n}`, group: "color", name: n, value, css: `--color-${n}`, at: x.at };
    if (dark !== value) t.dark = dark;
    if (REF.test(x.value)) t.ref = x.value;
    if (x.usage) t.usage = x.usage;
    colorTokens.set(n, t);
  }
  const byPalette = new Map<string, Token[]>();
  const roles: Token[] = [];
  for (const [n, x] of rawColors) {
    if (x.palette) byPalette.set(x.palette, [...(byPalette.get(x.palette) ?? []), colorTokens.get(n)!]);
    else roles.push(colorTokens.get(n)!);
  }
  for (const [pname, tokens] of byPalette) palettes.push({ name: pname, tokens });

  // Type: families (with optional font files), then named styles.
  const typo = r.typography === undefined ? {} : r.typography;
  if (!obj(typo)) throw bad("typography: an object with families and styles");
  const families: Family[] = entries(typo.families, "typography.families").map(([n, x]) => {
    const at = `typography.families.${n}`;
    const o = obj(x) ? x : { stack: x };
    const stack = str(o.stack, 400);
    if (!stack) throw badToken(`${at}: stack (a CSS font-family list)`);
    cssValue(stack, at);
    const files: FontFile[] = [];
    if (o.files !== undefined) {
      if (!Array.isArray(o.files) || o.files.length > 24) throw bad(`${at}.files: a list of at most 24`);
      const first = /^\s*(?:"([^"]+)"|'([^']+)'|([^,]+))/.exec(stack);
      const fam = (first?.[1] ?? first?.[2] ?? first?.[3] ?? n).trim();
      for (const [i, f] of (o.files as unknown[]).entries()) {
        const fo = obj(f) ? f : { src: f };
        const src = filePath(fo.src, `${at}.files[${i}]`, has, /\.(woff2?|ttf|otf)$/i);
        const weight = fo.weight === undefined ? "400" : String(fo.weight).trim();
        if (!/^\d{1,3}(\s+\d{1,3})?$/.test(weight)) throw badToken(`${at}.files[${i}].weight: ${weight}`);
        const style = fo.style === "italic" ? "italic" : "normal";
        files.push({ src, weight, style, family: str(fo.family, 80)?.replace(/["\\]/g, "") ?? fam });
      }
    }
    const fam: Family = { path: `font.${n}`, group: "font", name: n, value: stack, css: `--font-${n}`, at, files };
    const usage = str(o.usage, 400);
    if (usage) fam.usage = usage;
    return fam;
  });
  const styles: TypeStyle[] = entries(typo.styles, "typography.styles").map(([n, x]) => {
    const at = `typography.styles.${n}`;
    if (!obj(x)) throw badToken(`${at}: { family, size, lineHeight, weight, tracking }`);
    const family = typeof x.family === "string" ? x.family : families[0]?.name;
    if (!family || !families.some((f) => f.name === family)) throw new PageError("design_system_bad_ref", 400, `${at}.family: ${String(x.family ?? "")}`);
    const size = raw(x.size, `${at}.size`, "px").value;
    const lineHeight = x.lineHeight === undefined ? "1.4" : raw(x.lineHeight, `${at}.lineHeight`).value;
    const weight = x.weight === undefined ? "400" : raw(x.weight, `${at}.weight`).value;
    const tracking = x.tracking === undefined ? "0em" : raw(x.tracking, `${at}.tracking`, "em").value;
    const s: TypeStyle = {
      path: `type.${n}`, group: "type", name: n, css: `--text-${n}`, at,
      value: `${weight} ${size}/${lineHeight} var(--font-${family})`, family, size, lineHeight, weight, tracking,
    };
    const usage = str(x.usage, 400);
    if (usage) s.usage = usage;
    return s;
  });

  const motion = r.motion === undefined ? {} : r.motion;
  if (!obj(motion)) throw bad("motion: an object with durations and easings");
  const sys: System = {
    name,
    description: str(r.description, 1000) ?? "",
    version: str(r.version, 40) ?? "",
    palettes,
    roles,
    families,
    styles,
    spacing: simple(r.spacing, "spacing", "space", "space", "px"),
    radii: simple(r.radii, "radii", "radius", "radius", "px"),
    shadows: simple(r.shadows, "shadows", "shadow", "shadow"),
    durations: simple(motion.durations, "motion.durations", "duration", "duration", "ms"),
    easings: simple(motion.easings, "motion.easings", "ease", "ease"),
    breakpoints: simple(r.breakpoints, "breakpoints", "breakpoint", "breakpoint", "px"),
    components: [],
    assets: [],
    pairs: [],
  };
  const count = allTokens(sys).length;
  if (count > MAX_TOKENS) throw bad(`at most ${MAX_TOKENS} tokens (${count})`);
  const vars = new Set<string>();
  for (const t of allTokens(sys)) {
    if (vars.has(t.css)) throw new PageError("design_system_duplicate", 400, t.css);
    vars.add(t.css);
    // A type style's parts have their own properties (--text-body-size): keep them free too.
    if (t.group === "type") for (const p of ["size", "line-height", "weight", "tracking"]) vars.add(`${t.css}-${p}`);
  }

  if (r.components !== undefined) {
    if (!Array.isArray(r.components) || r.components.length > MAX_COMPONENTS) throw bad(`components: a list of at most ${MAX_COMPONENTS}`);
    for (const [i, c] of (r.components as unknown[]).entries()) {
      const o = obj(c) ? c : {};
      const id = typeof o.id === "string" ? o.id : "";
      if (!ID.test(id)) throw bad(`components[${i}]: id ${JSON.stringify(o.id ?? null)} (letters, digits, - and _, up to 40)`);
      if (sys.components.some((x) => x.id === id)) throw new PageError("design_system_duplicate", 400, `component ${id}`);
      const comp: Component = { id, title: str(o.title, 120) ?? id, description: str(o.description, 1000) ?? "", file: filePath(o.file, `component ${id}`, has, /\.html?$/i) };
      if (o.height !== undefined) {
        if (typeof o.height !== "number" || !(o.height >= 40 && o.height <= 4000)) throw bad(`component ${id}: height from 40 to 4000`);
        comp.height = Math.round(o.height);
      }
      if (o.notes !== undefined) comp.notes = filePath(o.notes, `component ${id} notes`, has, /\.(md|markdown|txt)$/i);
      sys.components.push(comp);
    }
  }
  if (r.assets !== undefined) {
    if (!Array.isArray(r.assets) || r.assets.length > MAX_ASSETS) throw bad(`assets: a list of at most ${MAX_ASSETS}`);
    for (const [i, a] of (r.assets as unknown[]).entries()) {
      const o = obj(a) ? a : { file: a };
      const file = filePath(o.file, `assets[${i}]`, has);
      if (sys.assets.some((x) => x.file === file)) throw new PageError("design_system_duplicate", 400, `asset ${file}`);
      sys.assets.push({ file, title: str(o.title, 120) ?? file.split("/").pop()!, note: str(o.note, 600) ?? "", group: str(o.group, 60) ?? "" });
    }
  }
  if (r.guide !== undefined) sys.guide = filePath(r.guide, "guide", has, /\.(md|markdown|txt)$/i);

  if (r.contrast !== undefined) {
    if (!Array.isArray(r.contrast) || r.contrast.length > 60) throw bad("contrast: a list of [text, ground] colour names");
    for (const p of r.contrast as unknown[]) {
      if (!Array.isArray(p) || p.length !== 2 || !p.every((n) => typeof n === "string" && colorTokens.has(n))) {
        throw new PageError("design_system_bad_ref", 400, `contrast: ${JSON.stringify(p)}`);
      }
      sys.pairs.push({ text: p[0] as string, bg: p[1] as string });
    }
  } else sys.pairs = inferPairs(roles);
  return sys;
}

/** Every token, in the book's order. */
export function allTokens(s: System): Token[] {
  return [...s.palettes.flatMap((p) => p.tokens), ...s.roles, ...s.families, ...s.styles, ...s.spacing, ...s.radii, ...s.shadows, ...s.durations, ...s.easings, ...s.breakpoints];
}

/** Text-like roles on ground-like roles, and every `on-x` on `x`. */
export function inferPairs(roles: Token[]): Pair[] {
  const textish = (n: string) => /^(text|fg|ink|foreground)(-|$)/.test(n);
  const groundish = (n: string) => /^(background|bg|surface|canvas|ground|page)(-|$)/.test(n);
  const names = new Set(roles.map((r) => r.name));
  const out: Pair[] = [];
  for (const t of roles) {
    if (textish(t.name)) for (const g of roles) if (groundish(g.name)) out.push({ text: t.name, bg: g.name });
    const on = /^on-(.+)$/.exec(t.name)?.[1];
    if (on && names.has(on)) out.push({ text: t.name, bg: on });
  }
  return out.slice(0, 60);
}

// ---------------------------------------------------------------- colour and contrast

export type Rgba = { r: number; g: number; b: number; a: number };

/** Parses #rgb, #rgba, #rrggbb, #rrggbbaa, rgb()/rgba() and hsl()/hsla(); null for anything else (oklch, names). */
export function parseColor(v: string): Rgba | null {
  const s = v.trim().toLowerCase();
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    const h = m[1]!;
    if (h.length === 3 || h.length === 4) {
      const [r, g, b, a] = [...h].map((c) => parseInt(c + c, 16));
      return { r: r!, g: g!, b: b!, a: a === undefined ? 1 : a / 255 };
    }
    if (h.length === 6 || h.length === 8) {
      const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
      return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? n(6) / 255 : 1 };
    }
    return null;
  }
  m = /^(rgba?|hsla?)\(\s*([^)]*)\)$/.exec(s);
  if (!m) return null;
  const parts = m[2]!.split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const num = (x: string, scale: number) => (x.endsWith("%") ? (parseFloat(x) / 100) * scale : parseFloat(x));
  const alpha = parts[3] === undefined ? 1 : num(parts[3], 1);
  if (m[1]!.startsWith("rgb")) {
    const [r, g, b] = parts.slice(0, 3).map((x) => num(x, 255));
    if ([r, g, b, alpha].some((x) => !Number.isFinite(x))) return null;
    return { r: r!, g: g!, b: b!, a: alpha };
  }
  const h = (((parseFloat(parts[0]!) % 360) + 360) % 360) / 360;
  const sat = num(parts[1]!, 1);
  const l = num(parts[2]!, 1);
  if ([h, sat, l, alpha].some((x) => !Number.isFinite(x))) return null;
  const q = l < 0.5 ? l * (1 + sat) : l + sat - l * sat;
  const p = 2 * l - q;
  const ch = (t: number) => {
    const u = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    const x = u < 1 / 6 ? p + (q - p) * 6 * u : u < 1 / 2 ? q : u < 2 / 3 ? p + (q - p) * (2 / 3 - u) * 6 : p;
    return x * 255;
  };
  return { r: ch(h + 1 / 3), g: ch(h), b: ch(h - 1 / 3), a: alpha };
}

function luminance(c: Rgba): number {
  const f = (x: number) => {
    const v = x / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}

/** WCAG 2 contrast of a text colour on a ground (a translucent text is laid over the ground); null when either cannot be read. */
export function contrast(text: string, ground: string): number | null {
  const t = parseColor(text);
  const g = parseColor(ground);
  if (!t || !g) return null;
  const over = { r: t.r * t.a + g.r * (1 - t.a), g: t.g * t.a + g.g * (1 - t.a), b: t.b * t.a + g.b * (1 - t.a), a: 1 };
  const [a, b] = [luminance(over), luminance(g)].sort((x, y) => y - x);
  return Math.round(((a! + 0.05) / (b! + 0.05)) * 100) / 100;
}

/** The WCAG level a ratio reaches for normal text: AAA 7, AA 4.5, AA large 3. */
export function level(ratio: number): "AAA" | "AA" | "AA18" | "fail" {
  return ratio >= 7 ? "AAA" : ratio >= 4.5 ? "AA" : ratio >= 3 ? "AA18" : "fail";
}

// ---------------------------------------------------------------- derived files

/** The CSS custom properties of every token, light on :root and dark where it differs; @font-face for font files. */
export function tokensCss(s: System, fontUrl: (src: string) => string = (src) => `font/${src.split("/").map(encodeURIComponent).join("/")}`): string {
  const all = allTokens(s);
  const light: string[] = [];
  const dark: string[] = [];
  for (const t of all) {
    if (t.group === "type") {
      const ts = t as TypeStyle;
      light.push(`  ${t.css}: ${t.value};`, `  ${t.css}-size: ${ts.size};`, `  ${t.css}-line-height: ${ts.lineHeight};`, `  ${t.css}-weight: ${ts.weight};`, `  ${t.css}-tracking: ${ts.tracking};`);
      continue;
    }
    light.push(`  ${t.css}: ${t.value};`);
    if (t.dark) dark.push(`  ${t.css}: ${t.dark};`);
  }
  const faces = s.families.flatMap((f) =>
    f.files.map((x) => `@font-face { font-family: "${x.family}"; src: url("${fontUrl(x.src)}"); font-weight: ${x.weight}; font-style: ${x.style}; font-display: swap; }`),
  );
  const out = [
    `/* ${s.name.replace(/\*\//g, "")}: design tokens from design-system.json (W-Pages). Light on :root; dark under prefers-color-scheme unless data-theme="light", and under data-theme="dark". */`,
    ...faces,
    `:root {`,
    ...(dark.length ? ["  color-scheme: light dark;"] : []),
    ...light,
    `}`,
  ];
  if (dark.length) {
    out.push(
      `@media (prefers-color-scheme: dark) {`,
      `  :root:not([data-theme="light"]) {`,
      ...dark.map((l) => `  ${l}`),
      `  }`,
      `}`,
      `:root[data-theme="light"] { color-scheme: light; }`,
      `:root[data-theme="dark"] {`,
      `  color-scheme: dark;`,
      ...dark,
      `}`,
    );
  }
  return `${out.join("\n")}\n`;
}

/** Every token flat and resolved: path -> { value, dark?, var }. */
export function tokensJson(s: System): { name: string; description: string; tokens: Record<string, { value: string; dark?: string; var: string; usage?: string }> } {
  const tokens: Record<string, { value: string; dark?: string; var: string; usage?: string }> = {};
  for (const t of allTokens(s)) {
    const e: { value: string; dark?: string; var: string; usage?: string } = { value: t.value, var: t.css };
    if (t.dark) e.dark = t.dark;
    if (t.usage) e.usage = t.usage;
    tokens[t.path] = e;
  }
  return { name: s.name, description: s.description, tokens };
}

/** What a token is, for the agent: its path, CSS property, values, usage and where it is written. */
export function describeToken(t: Token): string {
  let v = t.dark ? `light ${t.value}, dark ${t.dark}` : t.value;
  if (t.group === "type") {
    const ts = t as TypeStyle;
    v = `family ${ts.family}, size ${ts.size}, line height ${ts.lineHeight}, weight ${ts.weight}, tracking ${ts.tracking}`;
  }
  return `token ${t.path} (CSS var(${t.css})) = ${v}${t.ref ? ` (written as ${t.ref})` : ""}${t.usage ? `; usage: ${t.usage}` : ""}; in design-system.json at ${t.at}`;
}
