import { describe, expect, test } from "bun:test";
import type { TabView } from "./state.ts";
import { barTint, luminance, parseTint, readTintProbe, TINT_PROBE_SCRIPT, tintTone } from "./tint.ts";

describe("the bar's colour from a page", () => {
  test("hex of 3, 6 or 8 digits, opaque only", () => {
    expect(parseTint("#F6EAD8")).toBe("#f6ead8");
    expect(parseTint("  #abc ")).toBe("#aabbcc");
    expect(parseTint("#112233ff")).toBe("#112233");
    expect(parseTint("#11223380")).toBeNull();
    expect(parseTint("#12")).toBeNull();
    expect(parseTint("#gggggg")).toBeNull();
  });

  test("rgb() and rgba() with commas or spaces; any alpha under 1 is none", () => {
    expect(parseTint("rgb(246, 234, 216)")).toBe("#f6ead8");
    expect(parseTint("rgba(246, 234, 216, 1)")).toBe("#f6ead8");
    expect(parseTint("rgb(246 234 216)")).toBe("#f6ead8");
    expect(parseTint("rgb(246 234 216 / 100%)")).toBe("#f6ead8");
    expect(parseTint("RGB(100%, 0%, 50%)")).toBe("#ff0080");
    expect(parseTint("rgba(0, 0, 0, 0)")).toBeNull();
    expect(parseTint("rgba(10, 20, 30, 0.99)")).toBeNull();
    expect(parseTint("rgb(10 20 30 / 0.5)")).toBeNull();
    expect(parseTint("rgb(300, -4, 12)")).toBe("#ff000c");
  });

  test("anything else is none", () => {
    for (const v of ["", "transparent", "white", "hsl(0 0% 100%)", "oklch(0.7 0.1 50)", "rgb(1, 2)", "rgb(1, 2, 3, 4, 5)", "rgb(a, b, c)", "rgb(1 2 3 / 1 / 1)", null, undefined, 12, {}]) expect(parseTint(v)).toBeNull();
  });

  test("a light ground takes dark ink, a dark one light ink", () => {
    expect(luminance("#ffffff")).toBeCloseTo(1, 5);
    expect(luminance("#000000")).toBe(0);
    expect(tintTone("#f6ead8")).toBe("light");
    expect(tintTone("#fffdf7")).toBe("light");
    expect(tintTone("#1d1f27")).toBe("dark");
    expect(tintTone("#1f3a5f")).toBe("dark");
    expect(tintTone("#808080")).toBe("light");
    expect(tintTone("#6b4fd8")).toBe("dark");
  });

  test("the look's answer: the meta and the background, each a colour or none", () => {
    expect(readTintProbe(["rgb(246, 234, 216)", "rgb(255, 253, 247)"])).toEqual({ meta: "#f6ead8", page: "#fffdf7" });
    expect(readTintProbe([null, "rgb(29, 31, 39)"])).toEqual({ meta: null, page: "#1d1f27" });
    expect(readTintProbe(null)).toEqual({ meta: null, page: null });
    expect(readTintProbe("rgb(1, 2, 3)")).toEqual({ meta: null, page: null });
    // A script the page runs: one expression, no Node.
    expect(() => new Function(`return ${TINT_PROBE_SCRIPT}`)).not.toThrow();
  });
});

describe("the bar's colour for what the window shows", () => {
  const tab = (id: string, more: Partial<TabView> = {}): TabView => ({ id, title: id, url: "https://s.example/", loading: false, canGoBack: false, canGoForward: false, problem: null, ...more });
  const tabs = [tab("app:ledger", { tint: "#f6ead8" }), tab("app:habits", { tint: "#1f3a5f" }), tab("app:notes"), tab("builtin:settings", { page: true, tint: "#ffffff" }), tab("app:broken", { tint: "#f6ead8", problem: "offline" }), tab("app:odd thing", { tint: "#ABC" })];

  test("an app's tab in front with a colour", () => {
    expect(barTint("/app/app%3Aledger", tabs)).toEqual({ color: "#f6ead8", tone: "light" });
    expect(barTint("/app/app:habits", tabs)).toEqual({ color: "#1f3a5f", tone: "dark" });
    expect(barTint(`/app/${encodeURIComponent("app:odd thing")}`, tabs)).toEqual({ color: "#aabbcc", tone: "light" });
  });

  test("the panel, a built-in's page, the sign-in view, a problem, no colour: the panel's own bar", () => {
    for (const r of ["/", "/signin", "/welcome", "/settings/connections", "/app/app:notes", "/app/builtin:settings", "/app/app:broken", "/app/app:gone"]) expect(barTint(r, tabs)).toBeNull();
  });
});
