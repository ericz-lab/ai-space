import { expect, test } from "bun:test";
import { MIC_ATTR } from "../../../../src/web/mic.ts";
import { appShown } from "./device-usage.ts";
import { appRoute, CARRIED_SCRIPT, carryScript, isPanelAddress, isShellPage, keptChoices, micScript, readSay, shellUrl, takeScript, themeScript, watchScript } from "./shell-page.ts";

const space = "https://space.example.com";

/** A script of the client's run as in a page: on this storage, with the keys it told the page of. */
function run(script: string, kept: Record<string, string>): { answer: unknown; told: string[] } {
  const told: string[] = [];
  const storage = { getItem: (k: string) => kept[k] ?? null, setItem: (k: string, v: string) => void (kept[k] = v), removeItem: (k: string) => void delete kept[k] };
  class Told {
    constructor(_: string, readonly init: { key: string }) {}
  }
  const answer = new Function("localStorage", "dispatchEvent", "StorageEvent", `return ${script}`)(storage, (e: Told) => told.push(e.init.key), Told);
  return { answer, told };
}

test("which addresses the shell's view stays on", () => {
  for (const at of ["/", "/next", "/#/app/notes", "/next#page=inbox", "/index.html"]) expect(isShellPage(space + at, space)).toBe(true);
  expect(isShellPage(`${space}/classic`, space)).toBe(false);
  expect(isPanelAddress(`${space}/classic?page=pages`, space)).toBe(true);
  for (const at of [`${space}/apps/notes/`, "https://login.example.com/", "http://space.example.com/", "chrome-error://chromewebdata/", ""]) expect(isPanelAddress(at, space)).toBe(false);
  expect(shellUrl(`${space}/`)).toBe(`${space}/next`);
  expect(shellUrl(space, "#page=inbox")).toBe(`${space}/next#page=inbox`);
  expect(shellUrl(space, appRoute("mac/notes"))).toBe(`${space}/next#/app/mac%2Fnotes`);
});

test("what a page says of itself is taken only in its shape", () => {
  expect(readSay(null)).toBeNull();
  expect(readSay({ look: { scheme: "dark", vars: { "--bg": "#111", "--x": "url(https://evil.example/)" } }, mode: "dark", lang: "zh", voiceLang: "ja", appearance: "{}", boot: 4 })).toMatchObject({ mode: "dark", lang: "zh", voiceLang: "ja", appearance: "{}", boot: "", look: { scheme: "dark" } });
  expect(readSay({ mode: "neon", lang: "xx", voiceLang: "nope", appearance: "a".repeat(50_000) })).toEqual({ look: null, mode: "system", lang: null, voiceLang: "", appearance: "", boot: "", head: 0 });
  expect([44, 9, 4000, "44"].map((head) => readSay({ head })?.head)).toEqual([44, 0, 0, 0]);
});

test("the client's mode and language become the page's, which is told only of a change", () => {
  const kept: Record<string, string> = { "panel-appearance": JSON.stringify({ version: 1, mode: "light", presetId: "aurora" }), "panel-lang": "en" };
  expect(run(takeScript({ mode: "dark", lang: "zh" }), kept).told).toEqual(["panel-appearance", "panel-lang"]);
  expect(JSON.parse(kept["panel-appearance"]!)).toEqual({ version: 1, mode: "dark", presetId: "aurora" });
  expect(run(takeScript({ mode: "dark", lang: "zh" }), kept).told).toEqual([]);
  // A page that never saved its look follows the system's scheme, which is the client's already.
  const fresh: Record<string, string> = {};
  run(takeScript({ mode: "dark", lang: null }), fresh);
  expect(fresh).toEqual({});
});

test("the bundled panel's choices come along once, and never over the shell's own", () => {
  const kept = keptChoices([["panel-prefs", "{\"noPet\":false}"], ["panel-lang", "zh"], ["desktop-lang-applied", "zh"], ["space-usage-device", "d1"], ["n", 1], "x"]);
  expect(kept).toEqual([["panel-prefs", "{\"noPet\":false}"], ["panel-lang", "zh"]]);
  const page: Record<string, string> = { "panel-lang": "en" };
  expect(run(CARRIED_SCRIPT, page).answer).toBe(false);
  expect(run(carryScript(kept), page).told).toEqual(["panel-prefs"]);
  expect(page).toMatchObject({ "panel-lang": "en", "panel-prefs": "{\"noPet\":false}" });
  expect(run(CARRIED_SCRIPT, page).answer).toBe(true);
  delete page["panel-prefs"];
  run(carryScript(kept), page);
  expect(page["panel-prefs"]).toBeUndefined();
  expect(keptChoices({ length: 1 })).toEqual([]);
});

test("Quick Chat's page takes the shell's saved look, and loses it when the shell has none", () => {
  const page: Record<string, string> = {};
  expect(run(themeScript({ appearance: "A", boot: "B" }), page).told.length).toBe(2);
  expect(page).toEqual({ "panel-appearance": "A", "panel-appearance-boot": "B" });
  run(themeScript({ appearance: "", boot: "" }), page);
  expect(page).toEqual({});
});

test("the page's own words cannot leave the script they are put in", () => {
  expect(() => new Function(`return ${watchScript({ appearance: '"); alert(1); ("' })}`)).not.toThrow();
});

test("an app inside the shell counts as the app on show", () => {
  expect(appShown("/app/app%3Anotes", undefined)).toBe("notes");
  expect(appShown("/", `${space}/#/app/mac%2Fnotes`)).toBe("mac/notes");
  expect(appShown("/", `${space}/#/inbox`)).toBeNull();
  expect(appShown("/settings", `${space}/#/app/notes`)).toBeNull();
});

test("the page reads the microphone's state where the client puts it", () => {
  const said: string[][] = [];
  new Function("document", micScript("denied"))({ documentElement: { setAttribute: (...a: string[]) => said.push(a) } });
  expect(said).toEqual([[MIC_ATTR, "denied"]]);
});
