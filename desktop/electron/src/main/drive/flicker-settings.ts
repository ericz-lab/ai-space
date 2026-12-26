/**
 * The `flicker-settings` flow (dev/flicker.ts; docs/electron-desktop.md#no-flashes-between-pages): the
 * client's own settings coming over the new shell's Settings page and going from it
 * (src/main/settings-view.ts), recorded as flicker.ts records the panel. Only the content area is
 * judged, and more strictly: on pages of a few lines of text an empty moment is a small difference.
 * What is seen between two sections must be one of the two. An empty area drawn on purpose is found first.
 */
import { type BrowserWindow, screen, type WebContents } from "electron";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Frame, judge, summary, type Thresholds, type Transition } from "../../shared/flicker.ts";
import { png, record } from "./flicker.ts";
import { cdpClick, sleep } from "./helpers.ts";

const TEXT: Thresholds = { same: 0.3, flat: 0.15, tol: 12, share: 0.02 };
const SIZE = { width: 1100, height: 640 };

export type SettingsFlickerDeps = { win: BrowserWindow; page: () => WebContents | undefined; view: () => WebContents | undefined; run: (command: string) => void; out?: string };

/** The part of a picture that shows `area` of the window (points). */
function crop(f: Frame, area: { x: number; y: number }): Frame {
  // The recorder cuts one row off the top.
  const x0 = Math.ceil((area.x / SIZE.width) * f.width) + 1;
  const y0 = Math.ceil((area.y / SIZE.height) * (f.height + 1)) + 1;
  const width = f.width - x0 - 1;
  const height = f.height - y0 - 1;
  const px = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) px.set(f.px.subarray(((y0 + y) * f.width + x0) * 4, ((y0 + y) * f.width + x0 + width) * 4), y * width * 4);
  return { t: f.t, width, height, px };
}

export async function driveSettingsFlicker(d: SettingsFlickerDeps, o: { slow: boolean; theme: string }): Promise<{ ok: boolean; detail: string; transitions: Transition[] }> {
  const wa = screen.getPrimaryDisplay().workArea;
  d.win.setBounds({ x: wa.x + wa.width - SIZE.width - 20, y: wa.y + wa.height - SIZE.height - 20, ...SIZE });
  d.win.setOpacity(1);
  d.run("space-settings");
  await sleep(o.slow ? 4000 : 2500);
  const page = d.page();
  if (!page) return { ok: false, detail: "no shell", transitions: [] };
  const area = (await page.executeJavaScript("(() => { const r = document.querySelector('.setbody').getBoundingClientRect(); return { x: r.x, y: r.y }; })()")) as { x: number; y: number };
  const pick = (key: string) => async () => {
    const at = `.setnav [data-section="${key}"]`;
    await page.executeJavaScript(`document.querySelector(${JSON.stringify(at)}).scrollIntoView({ block: "nearest" }), 0`);
    return cdpClick(page, at);
  };
  const rec = await record(d.win, 0);
  const transitions: Transition[] = [];
  const out: string[] = [];
  const measure = async (label: string, act: () => unknown): Promise<Transition> => {
    await sleep(300);
    const at = Date.now();
    await act();
    await sleep(o.slow ? 1800 : 1100);
    const frames = (await rec.take(at - 250)).map((f) => crop(f, area));
    const t = judge(label, frames, at, TEXT);
    transitions.push(t);
    out.push(`${summary(t)} (${frames.length} frames)`);
    const after = frames.filter((f) => f.t >= at);
    if (d.out)
      t.frames.forEach((r, i) => {
        if (r.verdict !== "flat" && r.verdict !== "foreign") return;
        mkdirSync(d.out!, { recursive: true });
        writeFileSync(join(d.out!, `${o.theme}${o.slow ? "-slow" : ""}-settings-${label.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${i}-${r.verdict}.png`), png(after[i]!));
      });
    return t;
  };
  try {
    await pick("general")();
    await sleep(1000);
    const real: Transition[] = [];
    // The first opening draws the view for the first time.
    real.push(await measure("a Space's section → Voice (first)", pick("client:voice")));
    const empty = await measure("probe: the area empty for 50 ms", () => d.view()?.executeJavaScript("new Promise((r) => { const e = document.querySelector('.setbody'); e.style.visibility = 'hidden'; setTimeout(() => { e.style.visibility = ''; r(1); }, 50); })"));
    for (const [from, to, label] of [["Voice", "client:connections", "Connections"], ["Connections", "client:floating-ball", "Floating Ball"], ["Floating Ball", "client:general", "General"]] as const) real.push(await measure(`${from} → ${label}`, pick(to)));
    real.push(await measure("General → a Space's section", pick("general")));
    real.push(await measure("a Space's section → Voice (again)", pick("client:voice")));
    real.push(await measure("Voice → All", () => d.run("home")));
    real.push(await measure("All → Voice (Back)", () => d.run("previous-page")));
    const saw = empty.flashes > 0;
    const flashes = real.filter((t) => t.flashes > 0);
    const still = real.filter((t) => !t.changed);
    const ok = saw && flashes.length === 0 && still.length === 0;
    return { ok, detail: [`recorder saw the empty area ${saw ? "yes" : "no ✗"}; ${flashes.length}/${real.length} changes flash${still.length ? `; nothing changed: ${still.map((t) => t.label).join(", ")} ✗` : ""}`, ...out].join("\n  "), transitions };
  } finally {
    rec.stop();
  }
}
