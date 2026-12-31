/**
 * `--screenshot=<file>` (src/shared/flags.ts): once the window's page says it is drawn, the flow of
 * `--drive=<flow>` if any (src/main/drive/flows.ts), then the window's picture with the tab's view
 * drawn in, saved, and the run ends.
 */
import { app, screen } from "electron";
import { writeFile } from "node:fs/promises";
import { composeShot } from "../compose.ts";
import { drive } from "./flows.ts";
import { type DriveDeps, sleep } from "./helpers.ts";

export async function screenshot(d: DriveDeps, file: string): Promise<void> {
  const { flags, views } = d;
  await new Promise<void>((res) => {
    const timer = setTimeout(res, 15_000);
    d.onShotReady(() => {
      clearTimeout(timer);
      res();
    });
  });
  await new Promise((res) => setTimeout(res, flags.shotWait));
  const w = d.win()!;
  if (flags.drive) {
    const r = await drive(d, flags.drive).catch((e: Error) => ({ ok: false, detail: e.message }));
    console.log(`[drive] ${r.ok ? "ok" : "fail"} ${flags.drive}: ${r.detail}`);
  }
  let image = await w.webContents.capturePage();
  const shown = views.shown && !views.pictured ? await views.capture().catch(() => sleep(1000).then(() => views.capture())) : null;
  if (shown) image = composeShot(image, shown.image, shown.rect, screen.getDisplayMatching(w.getBounds()).scaleFactor);
  await writeFile(file, image.toPNG());
  console.log(`[screenshot] ${file}`);
  app.exit(0);
}
