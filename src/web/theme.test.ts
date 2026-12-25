import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { KV } from "./storage.ts";
import {
  BOOT_KEY,
  COLOR_VARS,
  DEFAULT_PRESET_ID,
  DEFAULT_THEME,
  INTERFACE_KEY,
  LEGACY_KEY,
  MAX_IMPORT_BYTES,
  PRESETS,
  backdropOf,
  SHELL_BOOT_KEY,
  STORAGE_KEY,
  WIDGET_STYLE_ATTR,
  accentParam,
  applyWidgetStyle,
  bootRecord,
  contrastOn,
  defaultPreferences,
  exportPreferences,
  importPreferences,
  keptLook,
  loadPreferences,
  luminance,
  parseColor,
  resolveScheme,
  resolveTokens,
  savePreferences,
  sizeVars,
  toCssVars,
  validatePreferences,
  withAccent,
  withAlpha,
} from "./theme.ts";
import { THEME_IDS } from "../space/interface/themes.ts";
import { DEFAULT_INTERFACE, type Look } from "../space/interface/types.ts";

const memory = (init: Record<string, string> = {}): KV & { data: Record<string, string> } => {
  const data = { ...init };
  return {
    data,
    getItem: (k) => data[k] ?? null,
    setItem: (k, v) => void (data[k] = v),
    removeItem: (k) => void delete data[k],
  };
};
const broken: KV = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
  removeItem: () => {},
};

describe("colors", () => {
  test("accepts hex and rgb()/rgba() only", () => {
    expect(parseColor("#fff")).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor("#6366f1")).toEqual({ r: 99, g: 102, b: 241, a: 1 });
    expect(parseColor("rgba(14, 17, 22, .55)")).toEqual({ r: 14, g: 17, b: 22, a: 0.55 });
    expect(parseColor("#00000080")?.a).toBeCloseTo(0.502, 3);
    for (const bad of ["red", "#12", "rgb(256, 0, 0)", "rgba(0,0,0,2)", "url(x)", "#fff; background:url(x)", "var(--x)", 12, null, "#" + "a".repeat(60)]) expect(parseColor(bad)).toBeNull();
  });

  test("picks a readable color on an accent", () => {
    expect(contrastOn("#1d4ed8")).toBe("#ffffff");
    expect(contrastOn("#fde68a")).toBe("#0e1116");
  });
});

// Design guidelines 9.2: ground = background under the brightest glow at --glow-opacity,
// surface blended over the ground, muted blended over the surface.
describe("muted text contrast", () => {
  const over = (fg: string, bg: string) => {
    const f = parseColor(fg)!, b = parseColor(bg)!;
    const mix = (x: number, y: number) => Math.round(x * f.a + y * (1 - f.a));
    return `rgb(${mix(f.r, b.r)}, ${mix(f.g, b.g)}, ${mix(f.b, b.b)})`;
  };
  const ratio = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };
  const cases = PRESETS.flatMap((p) => (["light", "dark"] as const).map((scheme) => [p.id, scheme] as const));

  test.each(cases)("%s %s reaches 4.5:1 on every surface", (presetId, scheme) => {
    const t = resolveTokens({ ...defaultPreferences(), presetId }, scheme);
    const glow = Number(toCssVars(t)["--glow-opacity"]);
    const grounds = [t.background, ...(glow ? [t.glowA, t.glowB, t.glowC].map((g) => over(withAlpha(g, glow), t.background)) : [])];
    for (const ground of grounds)
      for (const s of ["surface", "surfaceStrong", "panel", "solid"] as const) {
        const surface = over(t[s], ground);
        expect(ratio(over(t.muted, surface), surface), `${s} over ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
  });
});

// The agent tiles' rings (styles.css `.tile.agent`, docs/panel.md#agent-state): the accent and the
// warning pulled toward the text by the share styles.css gives each mode, checked against the page's
// ground as above, 3:1 (a graphic next to the agent's name, design guidelines 9.1).
describe("agent ring contrast", () => {
  const css = require("node:fs").readFileSync(join(import.meta.dir, "styles.css"), "utf8") as string;
  const share = (scheme: "light" | "dark", v: string, token: string) => {
    const rule = scheme === "dark" ? ':root[data-theme="dark"] .tile.agent {' : "\n.tile.agent {";
    const body = css.slice(css.indexOf(rule), css.indexOf("}", css.indexOf(rule)));
    const m = new RegExp(`${v}: color-mix\\(in srgb, var\\(${token}\\) (\\d+)%, var\\(--text\\)\\)`).exec(body);
    expect(m, `${scheme} ${v}`).not.toBeNull();
    return Number(m![1]) / 100;
  };
  const mix = (a: string, p: number, b: string) => {
    const x = parseColor(a)!, y = parseColor(b)!;
    const m = (u: number, v: number) => Math.round(u * p + v * (1 - p));
    return `rgb(${m(x.r, y.r)}, ${m(x.g, y.g)}, ${m(x.b, y.b)})`;
  };
  const over = (fg: string, bg: string) => {
    const f = parseColor(fg)!, b = parseColor(bg)!;
    const m = (x: number, y: number) => Math.round(x * f.a + y * (1 - f.a));
    return `rgb(${m(f.r, b.r)}, ${m(f.g, b.g)}, ${m(f.b, b.b)})`;
  };
  const ratio = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };
  const cases = PRESETS.flatMap((p) => (["light", "dark"] as const).map((scheme) => [p.id, scheme] as const));

  test.each(cases)("%s %s: the working arc and the waiting ring reach 3:1 on the page", (presetId, scheme) => {
    const t = resolveTokens({ ...defaultPreferences(), presetId }, scheme);
    const glow = Number(toCssVars(t)["--glow-opacity"]);
    const grounds = [t.background, ...(glow ? [t.glowA, t.glowB, t.glowC].map((g) => over(withAlpha(g, glow), t.background)) : [])];
    const arc = mix(t.accent, share(scheme, "--agent-ring", "--accent"), t.text);
    const wait = mix(t.warning, share(scheme, "--agent-wait", "--warning"), t.text);
    for (const ground of grounds) {
      expect(ratio(arc, ground), `arc ${arc} on ${ground}`).toBeGreaterThanOrEqual(3);
      expect(ratio(wait, ground), `wait ${wait} on ${ground}`).toBeGreaterThanOrEqual(3);
    }
  });
});

// The Orders window's own palette (magpie's, styles.css `.tasks.orders`) is set apart from the presets,
// so the same rule is checked on its surfaces: text and muted text reach 4.5:1 on each.
describe("orders palette contrast", () => {
  const css = require("node:fs").readFileSync(join(import.meta.dir, "styles.css"), "utf8") as string;
  const block = (selector: string) => {
    const start = css.indexOf(`\n${selector} {\n`);
    expect(start, selector).toBeGreaterThan(-1);
    const body = css.slice(start, css.indexOf("\n}", start + 1));
    return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]!.trim()]));
  };
  const light = block(".tasks.orders:not(.win-embedded)");
  const schemes = { light, dark: { ...light, ...block(':root[data-theme="dark"] .tasks.orders:not(.win-embedded)') } };
  const ratio = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };

  test.each(Object.entries(schemes))("%s", (_scheme, vars) => {
    for (const surface of ["--panel", "--solid", "--glass", "--glass-strong", "--code-bg"])
      for (const fg of ["--text", "--muted"]) expect(ratio(vars[fg]!, vars[surface]!), `${fg} on ${surface}`).toBeGreaterThanOrEqual(4.5);
  });
});

describe("default preset mirrors styles.css", () => {
  const css = require("node:fs").readFileSync(join(import.meta.dir, "styles.css"), "utf8") as string;
  const block = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    const body = css.slice(start, css.indexOf("\n}", start));
    return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]!.trim()]));
  };
  const light = block(":root");
  const dark = { ...light, ...block(':root[data-theme="dark"]') };

  test.each([
    ["light", light],
    ["dark", dark],
  ] as const)("%s", (scheme, vars) => {
    const resolved = toCssVars(resolveTokens({ ...defaultPreferences(), presetId: DEFAULT_THEME.id }, scheme));
    for (const [k, v] of Object.entries(resolved)) expect(vars[k], `${scheme} ${k}`).toBe(v);
  });
});

describe("resolution", () => {
  test("system mode follows the OS, fixed modes ignore it", () => {
    expect(resolveScheme("system", true)).toBe("dark");
    expect(resolveScheme("system", false)).toBe("light");
    expect(resolveScheme("light", true)).toBe("light");
    expect(resolveScheme("dark", false)).toBe("dark");
  });

  test("default, then preset, then overrides for the scheme in effect", () => {
    const prefs = { ...defaultPreferences(), presetId: "warm", overrides: { light: { radius: 4 }, dark: { background: "#000000" } } };
    const light = resolveTokens(prefs, "light");
    expect(light.radius).toBe(4);
    expect(light.background).toBe(PRESETS.find((p) => p.id === "warm")!.light.background!);
    // A token the preset does not list falls back to the default.
    expect(light.success).toBe(DEFAULT_THEME.light.success);
    expect(resolveTokens(prefs, "dark").background).toBe("#000000");
    expect(resolveTokens(prefs, "dark").radius).toBe(20);
  });

  test("an accent override moves link, focus and its contrast along", () => {
    const r = resolveTokens({ ...defaultPreferences(), overrides: { light: { accent: "#fde68a" }, dark: {} } }, "light");
    expect([r.accent, r.link, r.focus, r.onAccent]).toEqual(["#fde68a", "#fde68a", "#fde68a", "#0e1116"]);
  });

  test("surface opacity changes the alpha of the glass only", () => {
    const r = resolveTokens({ ...defaultPreferences(), presetId: "aurora", overrides: { light: { surfaceAlpha: 0.2 }, dark: {} } }, "light");
    expect(r.surface).toBe("rgba(255, 255, 255, 0.2)");
    expect(r.surfaceStrong).toBe(DEFAULT_THEME.light.surfaceStrong);
  });

  test("every preset resolves every token in both schemes", () => {
    for (const p of PRESETS)
      for (const s of ["light", "dark"] as const) {
        const vars = toCssVars(resolveTokens({ ...defaultPreferences(), presetId: p.id }, s));
        for (const v of Object.values(COLOR_VARS)) expect(parseColor(vars[v]), `${p.id} ${s} ${v}`).not.toBeNull();
      }
  });

  test("a preset's backdrop shows while the glow is on, and its file is a public route", async () => {
    const { createWebRoutes } = await import("./routes.ts");
    const routes = createWebRoutes();
    for (const p of PRESETS) {
      const prefs = { ...defaultPreferences("dark"), presetId: p.id };
      expect(backdropOf(prefs, resolveTokens(prefs, "dark"))).toBe(p.backdrop);
      const off = { ...prefs, overrides: { light: {}, dark: { glow: false } } };
      expect(backdropOf(off, resolveTokens(off, "dark"))).toBeUndefined();
      if (!p.backdrop) continue;
      expect(routes[`/backdrops/${p.backdrop}.html`], p.id).toBeDefined();
      expect(await Bun.file(`${import.meta.dir}/public/backdrops/${p.backdrop}.html`).exists(), p.id).toBe(true);
    }
  });

  test("an unknown preset id falls back to the default", () => {
    expect(resolveTokens({ ...defaultPreferences(), presetId: "gone" }, "dark")).toEqual(DEFAULT_THEME.dark);
  });

  test("glow off sets the glow opacity to zero", () => {
    expect(toCssVars(resolveTokens({ ...defaultPreferences(), presetId: "simple" }, "light"))["--glow-opacity"]).toBe("0");
  });
});

describe("accent for app pages", () => {
  const RE = /^[0-9a-f]{6}\.[0-9a-f]{6}$/;
  test("is the resolved light and dark accent of the chosen preset, six hex digits each", () => {
    expect(accentParam(defaultPreferences())).toBe("0169cc.7cbcff");
    expect(accentParam({ ...defaultPreferences(), presetId: "aurora" })).toBe("8b5cf6.8b5cf6");
    expect(accentParam({ ...defaultPreferences(), presetId: "simple" })).toBe("2563eb.3b82f6");
    for (const p of PRESETS) expect(accentParam({ ...defaultPreferences(), presetId: p.id })).toMatch(RE);
  });
  test("follows a per-scheme override, drops alpha, and ignores the mode", () => {
    const prefs = { ...defaultPreferences("dark"), presetId: "simple", overrides: { light: { accent: "#ABC" }, dark: { accent: "rgba(16, 32, 48, 0.5)" } } };
    expect(accentParam(prefs)).toBe("aabbcc.102030");
    expect(accentParam({ ...prefs, mode: "light" })).toBe("aabbcc.102030");
  });
  test("fills the placeholder and its percent-encoded form, and leaves other urls alone", () => {
    expect(withAccent("https://a.example.com/?lang=zh&accent={accent}", "2563eb.3b82f6")).toBe("https://a.example.com/?lang=zh&accent=2563eb.3b82f6");
    expect(withAccent("https://a.example.com/?accent=%7Baccent%7D", "8b5cf6.8b5cf6")).toBe("https://a.example.com/?accent=8b5cf6.8b5cf6");
    expect(withAccent("https://a.example.com/?lang=zh", "8b5cf6.8b5cf6")).toBe("https://a.example.com/?lang=zh");
  });
});

/** Stored data that names no usable preset: Aurora, what it showed before the default was another preset. */
const aurora = (mode: "system" | "light" | "dark" = "system") => ({ ...defaultPreferences(mode), presetId: "aurora" });

describe("validation", () => {
  test("keeps valid parts and reports the rest", () => {
    const { prefs, issues } = validatePreferences({ version: 1, mode: "dusk", presetId: "warm", overrides: { light: { accent: "javascript:alert(1)", radius: 99, blur: 8, glow: "yes", extra: 1 }, sepia: {} } });
    expect(prefs.mode).toBe("system");
    expect(prefs.presetId).toBe("warm");
    expect(prefs.overrides.light).toEqual({ blur: 8 });
    expect(issues.map((i) => `${i.code} ${i.path}`).sort()).toEqual(
      ["notMode mode", "notColor overrides.light.accent", "notNumber overrides.light.radius", "notBoolean overrides.light.glow", "unknownField overrides.light.extra", "unknownField overrides.sepia"].sort(),
    );
  });

  test("a different version or shape is Aurora, what stored data showed before the default was another preset", () => {
    expect(validatePreferences({ version: 2, mode: "dark" })).toEqual({ prefs: aurora(), issues: [{ code: "version", path: "version" }] });
    expect(validatePreferences([]).issues[0]!.code).toBe("notObject");
  });

  test("colors are normalized", () => {
    expect(validatePreferences({ version: 1, overrides: { dark: { accent: "#ABC" } } }).prefs.overrides.dark.accent).toBe("#aabbcc");
  });
});

describe("persistence and migration", () => {
  test("nothing stored is the default in system mode", () => {
    expect(loadPreferences(memory())).toEqual({ prefs: defaultPreferences("system"), problem: null });
  });

  test("the default is Plain over the Aurora base; a stored choice keeps what it showed", () => {
    expect(DEFAULT_PRESET_ID).toBe("plain");
    expect(defaultPreferences().presetId).toBe("plain");
    expect(DEFAULT_THEME.id).toBe("aurora");
    // Saved Aurora, with or without an accent override, stays Aurora.
    const saved = { version: 1, mode: "light", presetId: "aurora", overrides: { light: { accent: "#0ea5e9" }, dark: {} } };
    const kept = loadPreferences(memory({ [STORAGE_KEY]: JSON.stringify(saved) })).prefs;
    expect(kept).toEqual({ ...saved, widgetStyle: "color" } as typeof kept);
    expect(resolveTokens(kept, "light").background).toBe(DEFAULT_THEME.light.background);
    // Stored data that names no preset meant Aurora when it was written.
    expect(loadPreferences(memory({ [STORAGE_KEY]: JSON.stringify({ version: 1, mode: "dark", overrides: { dark: { accent: "#22c55e" } } }) })).prefs.presetId).toBe("aurora");
    expect(importPreferences(JSON.stringify({ format: "ai-space-panel-theme", version: 1, mode: "dark" }))).toEqual({ ok: true, prefs: aurora("dark") });
  });

  test("the legacy light/dark switch becomes a fixed mode and is removed", () => {
    const kv = memory({ [LEGACY_KEY]: "dark" });
    const { prefs, problem } = loadPreferences(kv);
    expect(problem).toBeNull();
    expect(prefs.mode).toBe("dark");
    expect(prefs.presetId).toBe("aurora");
    expect(JSON.parse(kv.data[STORAGE_KEY]!)).toEqual(prefs);
    expect(kv.data[LEGACY_KEY]).toBeUndefined();
  });

  test("a garbage legacy value is ignored", () => {
    expect(loadPreferences(memory({ [LEGACY_KEY]: "blue" })).prefs.mode).toBe("system");
  });

  test("the versioned key wins over the legacy one", () => {
    const kv = memory({ [STORAGE_KEY]: JSON.stringify({ ...defaultPreferences("light"), presetId: "simple" }), [LEGACY_KEY]: "dark" });
    expect(loadPreferences(kv).prefs).toEqual({ ...defaultPreferences("light"), presetId: "simple" });
  });

  test("unreadable data is flagged and Aurora, what it showed before, used", () => {
    expect(loadPreferences(memory({ [STORAGE_KEY]: "{oops" }))).toEqual({ prefs: aurora(), problem: { issues: [{ code: "notJson" }] } });
    expect(loadPreferences(memory({ [STORAGE_KEY]: '{"version":1,"presetId":"nope"}' })).problem?.issues[0]?.code).toBe("unknownPreset");
  });

  test("unavailable storage falls back without throwing", () => {
    expect(loadPreferences(broken).prefs).toEqual(defaultPreferences());
    expect(loadPreferences(null).prefs).toEqual(defaultPreferences());
    expect(savePreferences(broken, defaultPreferences())).toBe(false);
    expect(savePreferences(null, defaultPreferences())).toBe(false);
  });

  test("save then load is the same", () => {
    const kv = memory();
    const prefs = { ...defaultPreferences("dark"), presetId: "warm", overrides: { light: {}, dark: { accent: "#22c55e", glow: false } } };
    expect(savePreferences(kv, prefs)).toBe(true);
    expect(loadPreferences(kv)).toEqual({ prefs, problem: null });
  });

  test("the boot record holds both schemes for the inline script", () => {
    const boot = bootRecord({ ...defaultPreferences("system"), presetId: "warm" });
    expect(boot.mode).toBe("system");
    expect(boot.light["--bg"]).toBe("#faf6f0");
    expect(boot.dark["--bg"]).toBe("#211a15");
    expect(boot.themeColor).toEqual({ light: "#faf6f0", dark: "#211a15" });
    expect(boot.backdrop).toEqual({ light: null, dark: null });
    expect(bootRecord({ ...defaultPreferences(), presetId: "ribbons", overrides: { light: { glow: false }, dark: {} } }).backdrop).toEqual({ light: null, dark: "ribbons" });
    for (const k of [...Object.keys(boot.light), ...Object.keys(boot.dark)]) expect(k).toMatch(/^--[a-z0-9-]+$/);
    expect(BOOT_KEY).not.toBe(STORAGE_KEY);
  });
});

// The inline scripts that paint before the bundle hold the default's boot record for a browser that
// stored nothing; they must be the record theme.ts writes, or the first frame flashes another look.
describe("first paint with nothing stored", () => {
  const first = (file: string) => {
    const html = require("node:fs").readFileSync(join(import.meta.dir, file), "utf8") as string;
    const m = /var FIRST = (\{.*\});/.exec(html);
    expect(m, file).not.toBeNull();
    return JSON.parse(m![1]!);
  };
  test.each(["index.html", "../../desktop/electron/src/renderer/panel/panel.html"])("%s", (file) => {
    // Neither is held: with nothing stored the mode is the system's and the widgets are color, which set nothing.
    const { mode: _mode, widgetStyle, ...record } = bootRecord(defaultPreferences());
    expect(widgetStyle).toBe("color");
    expect(first(file)).toEqual(record);
    expect(record.backdrop).toEqual({ light: null, dark: null });
  });
});

describe("the Space's look over this browser's", () => {
  const green = { ground: "#f3f7f4", sheet: "#ffffff", text: "#16211b", accent: "#1f7a4d" };
  const own = { ...defaultPreferences("light"), presetId: "simple", overrides: { light: { accent: "#0ea5e9", radius: 6 }, dark: {} } };
  const look = (over: Partial<Look> = {}): Look => ({ ...DEFAULT_INTERFACE.look, ...over });

  test("one that sets nothing leaves the browser's as it is", () => {
    for (const scheme of ["light", "dark"] as const) expect(resolveTokens(own, scheme, look())).toEqual(resolveTokens(own, scheme));
    expect(bootRecord(own, look())).toEqual(bootRecord(own));
  });

  test("its theme replaces the preset and what was adjusted on it", () => {
    expect(resolveTokens(own, "light", look({ theme: "warm" }))).toEqual(resolveTokens({ ...defaultPreferences(), presetId: "warm" }, "light"));
  });

  test("colours lie over the theme for their scheme alone, corners over both", () => {
    const over = look({ light: green, radius: 0 });
    expect(resolveTokens(own, "light", over)).toMatchObject({ background: green.ground, solid: green.sheet, text: green.text, accent: green.accent, glow: false, radius: 0 });
    expect(resolveTokens(own, "dark", over)).toEqual({ ...resolveTokens(own, "dark"), radius: 0 });
    expect(accentParam(own, over)).toBe(`1f7a4d.${accentParam(own).split(".")[1]}`);
  });

  test("sizes are properties of the page only while they are not the normal ones", () => {
    expect(sizeVars(look())).toEqual({});
    expect(sizeVars(look({ text: "huge", density: "compact" }))).toEqual({ "--sh-text": "1.25", "--sh-row": "0.88", "--sh-gap": "0.75" });
  });

  // The page's own script, run on a stand-in document.
  test("the first frame has it in the shell, and not in the old panel or without the document", async () => {
    const script = /<script>([\s\S]*?)<\/script>/.exec(await Bun.file(join(import.meta.dir, "index.html")).text())![1]!;
    const kv = memory({ [STORAGE_KEY]: JSON.stringify(own), [BOOT_KEY]: JSON.stringify(bootRecord(own)), [SHELL_BOOT_KEY]: JSON.stringify(bootRecord(own, look({ light: green, text: "large" }))) });
    const first = (pathname: string, search = "", userAgent = "") => {
      const vars = new Map<string, string>();
      const root = { style: { setProperty: (k: string, v: string) => void vars.set(k, v), colorScheme: "" }, dataset: {}, setAttribute: () => {} };
      new Function("document", "matchMedia", "localStorage", "location", "navigator", script)({ documentElement: root, querySelector: () => null }, () => ({ matches: false }), kv, { pathname, search }, { userAgent });
      return [vars.get("--accent"), vars.get("--sh-text")];
    };
    expect(first("/")).toEqual([green.accent, "1.12"]);
    expect(first("/", "?interface=default")).toEqual(["#0ea5e9", undefined]);
    expect(first("/classic")).toEqual(["#0ea5e9", undefined]);
    expect(first("/", "", "AISpaceMobile/1")).toEqual(["#0ea5e9", undefined]);
  });

  test("what was read of the document is kept apart from the browser's own choice", () => {
    expect(keptLook(memory())).toBeNull();
    expect(keptLook(memory({ [INTERFACE_KEY]: "[]" }))).toBeNull();
    expect(keptLook(memory({ [INTERFACE_KEY]: JSON.stringify({ interface: { look: { text: "large", radius: "x" } } }) }))).toEqual(look({ text: "large" }));
  });
});

describe("widget style", () => {
  const stored = (widgetStyle: unknown) => memory({ [STORAGE_KEY]: JSON.stringify({ version: 1, mode: "dark", presetId: "warm", overrides: { light: {}, dark: {} }, widgetStyle }) });

  test("color by default, also for what earlier versions stored", () => {
    expect(defaultPreferences().widgetStyle).toBe("color");
    expect(loadPreferences(memory()).prefs.widgetStyle).toBe("color");
    expect(loadPreferences(memory({ [STORAGE_KEY]: '{"version":1,"mode":"dark","presetId":"warm","overrides":{"light":{},"dark":{}}}' }))).toEqual({ prefs: { ...defaultPreferences("dark"), presetId: "warm" }, problem: null });
  });

  test("mono is kept and saved back unchanged", () => {
    expect(loadPreferences(stored("mono"))).toEqual({ prefs: { ...defaultPreferences("dark"), presetId: "warm", widgetStyle: "mono" }, problem: null });
    const kv = memory();
    const prefs = { ...defaultPreferences("light"), widgetStyle: "mono" as const };
    expect(savePreferences(kv, prefs)).toBe(true);
    expect(loadPreferences(kv)).toEqual({ prefs, problem: null });
    expect(bootRecord(prefs).widgetStyle).toBe("mono");
  });

  test("an unknown value falls back to color, the rest kept, and is reported", () => {
    for (const bad of ["neon", "", 1, null, { mono: true }]) {
      const r = loadPreferences(stored(bad));
      expect(r.prefs).toEqual({ ...defaultPreferences("dark"), presetId: "warm" });
      expect(r.problem?.issues).toEqual([{ code: "notWidgetStyle", path: "widgetStyle" }]);
    }
  });

  test("the applier sets the attribute for mono and clears it for color", () => {
    const attrs = new Map<string, string>();
    const root = { setAttribute: (k: string, v: string) => void attrs.set(k, v), removeAttribute: (k: string) => void attrs.delete(k) };
    applyWidgetStyle(root, "mono");
    expect(attrs.get(WIDGET_STYLE_ATTR)).toBe("mono");
    expect(WIDGET_STYLE_ATTR).toBe("data-widget-style");
    applyWidgetStyle(root, "color");
    expect(attrs.has(WIDGET_STYLE_ATTR)).toBe(false);
  });

  // The two inline boot scripts set it from the boot record before the stylesheet's first use.
  test.each(["index.html", "../../desktop/electron/src/renderer/panel/panel.html"])("%s sets mono before the bundle", async (file) => {
    const html = await Bun.file(join(import.meta.dir, file)).text();
    expect(html).toContain(`if (boot.widgetStyle === "mono") root.setAttribute("${WIDGET_STYLE_ATTR}", "mono");`);
  });
});

describe("import and export", () => {
  const prefs = { ...defaultPreferences("light"), presetId: "simple", overrides: { light: { accent: "#0ea5e9", radius: 6, surfaceAlpha: 0.4 }, dark: { glow: false } } };

  test("round trip", () => {
    expect(importPreferences(exportPreferences(prefs))).toEqual({ ok: true, prefs });
    const mono = { ...prefs, widgetStyle: "mono" as const };
    expect(importPreferences(exportPreferences(mono))).toEqual({ ok: true, prefs: mono });
    // A file from before the widget style imports as color.
    const { widgetStyle: _w, ...old } = JSON.parse(exportPreferences(mono));
    expect(importPreferences(JSON.stringify(old))).toEqual({ ok: true, prefs });
  });

  test("refuses the whole file on any problem", () => {
    const file = (patch: object) => JSON.stringify({ ...JSON.parse(exportPreferences(prefs)), ...patch });
    const codes = (text: string) => {
      const r = importPreferences(text);
      return r.ok ? [] : r.issues.map((i) => i.code);
    };
    expect(codes("not json")).toEqual(["notJson"]);
    expect(codes(JSON.stringify(prefs))).toEqual(["wrongFormat"]);
    expect(codes(file({ version: 9 }))).toEqual(["version"]);
    expect(codes(file({ css: "body{display:none}" }))).toEqual(["unknownField"]);
    expect(codes(file({ overrides: { light: { background: "url(https://x/y.png)" } } }))).toEqual(["notColor"]);
    expect(codes(file({ overrides: { dark: { blur: -1 } } }))).toEqual(["notNumber"]);
    expect(codes(file({ presetId: "../../etc" }))).toEqual(["unknownPreset"]);
    expect(codes(file({ widgetStyle: "neon" }))).toEqual(["notWidgetStyle"]);
    expect(codes(file({ pad: "x".repeat(MAX_IMPORT_BYTES) }))).toEqual(["tooLarge"]);
  });
});

test("the Server knows every preset by its id", () => {
  expect([...THEME_IDS].sort()).toEqual(PRESETS.map((p) => p.id).sort());
});
