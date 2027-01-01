import { expect, test } from "bun:test";
import { join } from "node:path";
import { BOX_LIMITS, LIMITS, within } from "./narrow.ts";

// The rules that keep a phone's page still, checked on the panel's stylesheets as they are written.

const SHEETS = ["styles.css", ...["shell", "talk", "board", "perms", "interface", "tools"].map((n) => `shell/${n}.css`)];

/** Every rule of the panel's stylesheets: where it is, its selector and its declarations. */
async function rules(): Promise<{ at: string; selector: string; body: string }[]> {
  const all = await Promise.all(SHEETS.map(async (sheet) => {
    const css = (await Bun.file(join(import.meta.dir, sheet)).text()).replace(/\/\*[\s\S]*?\*\/|@import [^;]+;/g, (c) => c.replace(/[^\n]/g, " "));
    return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => {
      const head = m[1]!;
      const line = css.slice(0, m.index + head.length - head.trimStart().length).split("\n").length;
      return { at: `${sheet}:${line}`, selector: head.trim().replace(/\s+/g, " "), body: m[2]! };
    });
  }));
  return all.flat();
}

test("a box that scrolls up and down says it does not scroll sideways: overflow-y: auto alone makes it do both", async () => {
  const both = (await rules()).filter((r) => /overflow-y: *(auto|scroll)/.test(r.body) && !/overflow-x:/.test(r.body));
  // Write `overflow: hidden auto`; what is wide (code, a table) gets a box of its own with overflow-x: auto.
  expect(both.map((r) => `${r.at} ${r.selector}`)).toEqual([]);
});

test("the home indicator is counted once: only the frames that keep clear of it read --inset-bottom, a page uses var(--safe-bottom)", async () => {
  const all = await rules();
  // What the edges take is read from the device, or told by the client, in one place.
  expect(all.filter((r) => /env\(safe-area-inset|--client-/.test(r.body)).map((r) => r.selector)).toEqual([":root"]);
  const root = all.find((r) => r.body.includes("env(safe-area-inset"))!.body;
  for (const side of ["top", "right", "bottom", "left"]) expect(root).toContain(`--inset-${side}: var(--client-${side}, env(safe-area-inset-${side}, 0px));`);
  const readers = all.filter((r) => r.body.includes("var(--inset-bottom"));
  // The page, a window over it, and the shell, whose sheet, pane and drawer pad with --sh-safe-bottom.
  expect(readers.map((r) => r.selector)).toEqual([":root", ".overlay", ".sh"]);
});

test("what scrolls while an answer is written stands in no size container: WebKit takes the page's own scrolling back in one", async () => {
  const containers = (await rules()).filter((r) => /(^|[;\s])container(-type)?:(?!\s*none)/.test(r.body));
  // Each holds no conversation (the board scrolls, and by the person alone). One more goes here only when none
  // stands in it either; the width of what does is told by `data-narrow` or `data-box` (narrow.ts).
  expect(containers.map((r) => r.selector)).toEqual([
    ".chat-card.gallery", ':root[data-widget-style="mono"] .wb-hbars', ".orders-board",
    ".sh-pane-head", ".sh-rail:not(.narrow)",
  ]);
});

test("a width told by data-narrow or data-box is one of its limits, and names every limit it is within", async () => {
  const sheets = (await Promise.all(SHEETS.map((sheet) => Bun.file(join(import.meta.dir, sheet)).text()))).join("\n");
  const asked = (name: string) => [...new Set([...sheets.matchAll(new RegExp(`data-${name}~="([\\d.]+)"`, "g"))].map((m) => Number(m[1])))].sort((a, b) => a - b);
  expect(asked("narrow")).toEqual(LIMITS);
  expect(asked("box")).toEqual(BOX_LIMITS);
  // Boxes stand in one another: a rule that named none would ask the width of any of them.
  expect(sheets.match(/(?<!\]:not\()(?<!\w)\[data-box/g)).toBeNull();
  expect([560, 560.5, 1100, 1101].map((w) => within(w, LIMITS))).toEqual(["560 700 1100", "700 1100", "1100", ""]);
});

test("what a tap on a turn shows was not quite hidden: iOS would take the tap for a look and not press the button under it", async () => {
  const css = await Bun.file(join(import.meta.dir, "shell/talk.css")).text();
  const finger = [...css.matchAll(/@media \(hover: none\) \{(?:[^{}]*\{[^{}]*\})*\s*\}/g)].map((m) => m[0]).join("\n");
  expect(finger).toContain(".develop-actions { opacity: 0.01; }");
  expect(finger).not.toMatch(/opacity: 0;/);
});

test("the pane comes over a phone's page as the drawer does, and stands still for a person who wants less motion", async () => {
  const all = await rules();
  const motion = (selector: string) => all.find((r) => r.selector === selector)?.body.match(/animation: ([^;]+);/)?.[1];
  expect(motion(".phone .sh-drawer")).toBe("fadeIn var(--dur-1) ease");
  expect(motion(".phone .sh-pane")).toBe(motion(".phone .sh-drawer"));
  expect(motion(".phone :is(.sh-pane, .sh-drawer)")).toBe("none");
});
