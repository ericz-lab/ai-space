/**
 * The `flicker-settings` flow (dev/flicker.ts; docs/electron-desktop.md#no-flashes-between-pages): the
 * client's own settings coming over the shell's Settings page and going from it
 * (src/main/settings-view.ts), recorded and judged as flicker.ts does. What is seen between two
 * sections must be one of the two. An empty area drawn on purpose is found first.
 */
import type { Space } from "../spaces.ts";
import { forRecording } from "../out-of-sight.ts";
import { type FlickerFound, type FlickerRun, flickerRecorder, SIZE } from "./flicker.ts";
import { cdpClick, type DriveDeps, shellOf, sleep } from "./helpers.ts";

export async function driveSettingsFlicker(d: DriveDeps, sp: Space, o: FlickerRun): Promise<FlickerFound> {
  const { page: pageOf, js, settingsView } = shellOf(d, sp);
  const win = d.win()!;
  await forRecording(win, SIZE);
  d.runCommand("space-settings");
  await sleep(o.slow ? 4000 : 2500);
  const page = pageOf();
  if (!page) return { ok: false, detail: "no shell", transitions: [] };
  const area = (await js("(() => { const r = document.querySelector('.setbody').getBoundingClientRect(); return { x: r.x, y: r.y }; })()")) as { x: number; y: number };
  const pick = (key: string) => async () => {
    const at = `.setnav [data-section="${key}"]`;
    await js(`document.querySelector(${JSON.stringify(at)}).scrollIntoView({ block: "nearest" }), 0`);
    return cdpClick(page, at);
  };
  const { measure, transitions, lines, stop } = await flickerRecorder(win, SIZE, area, o);
  try {
    await pick("general")();
    await sleep(1000);
    // The first opening draws the view for the first time.
    await measure("a Space's section → Voice (first)", pick("client:voice"));
    const empty = await measure("probe: the area empty for 50 ms", () => settingsView()?.executeJavaScript("new Promise((r) => { const e = document.querySelector('.setbody'); e.style.visibility = 'hidden'; setTimeout(() => { e.style.visibility = ''; r(1); }, 50); })"));
    for (const [from, to, label] of [["Voice", "client:connections", "Connections"], ["Connections", "client:floating-ball", "Floating Ball"], ["Floating Ball", "client:general", "General"]] as const) await measure(`${from} → ${label}`, pick(to));
    await measure("General → a Space's section", pick("general"));
    await measure("a Space's section → Voice (again)", pick("client:voice"));
    await measure("Voice → All", () => d.runCommand("home"));
    await measure("All → Voice (Back)", () => d.runCommand("previous-page"));
    const real = transitions.filter((t) => t !== empty);
    const saw = empty.flashes > 0;
    const flashes = real.filter((t) => t.flashes > 0);
    const still = real.filter((t) => !t.changed);
    const first = `recorder saw the empty area ${saw ? "yes" : "no ✗"}; ${flashes.length}/${real.length} changes flash${still.length ? `; nothing changed: ${still.map((t) => t.label).join(", ")} ✗` : ""}`;
    return { ok: saw && !flashes.length && !still.length, detail: [first, ...lines].join("\n  "), transitions };
  } finally {
    stop();
  }
}
