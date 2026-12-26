/**
 * `--update-probe`: this start only proves that the client can start here (docs/electron-desktop.md#updates).
 * The version before runs its successor this way, on files of its own (`--user-data`), before it offers
 * it: Electron comes up, a page draws in a window nobody sees, one line is printed, and it ends. Nothing
 * else of the client runs.
 */
import { app, BrowserWindow } from "electron";
import { PROBED } from "./installer.ts";

export async function answerProbe(version: string): Promise<void> {
  try {
    if (process.platform === "darwin") app.dock?.hide();
    await app.whenReady();
    const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    await w.loadURL("data:text/html,up");
    process.stdout.write(`${PROBED} ${version}\n`, () => app.exit(0));
  } catch (e) {
    console.error(`[update] ${(e as Error).message}`);
    app.exit(1);
  }
}
