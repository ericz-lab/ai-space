/**
 * The first thing a client does with its update (docs/electron-desktop.md#updates), before anything that
 * could fail: it reads what the last hand-over left, counts its own starts, and when it is a new version
 * that was started before and never came up, puts the one before back instead of starting.
 */
import { join } from "node:path";
import { app } from "electron";
import { type Back, onStart, STARTS } from "../../core/update.ts";
import type { Dirs } from "../../shared/paths.ts";
import { restartArgs } from "../../shared/permission-helper.ts";
import type { Platform } from "../../shared/platform.ts";
import { AppImageInstaller } from "./appimage.ts";
import type { Installer } from "./installer.ts";
import { MacInstaller } from "./mac.ts";
import { Records } from "./record.ts";
import { WindowsInstaller } from "./windows.ts";

export type Begun = { installer: Installer; records: Records; /** The page the version before was left on. */ back?: Back };
let begun: Begun | null = null;
/** Null in a run that has nothing to do with updates (a picture, a driven flow). */
export const updateBegun = (): Begun | null => begun;

function installerFor(o: { version: string; platform: Platform; dirs: Dirs }): Installer {
  const at = { packaged: app.isPackaged, version: o.version, program: app.getPath("exe") };
  const script = join(app.getAppPath(), "dist", "native", "posix", "swap.sh");
  if (o.platform === "darwin") return new MacInstaller({ ...at, script });
  if (o.platform === "win32") return new WindowsInstaller({ ...at, cache: o.dirs.cache });
  return new AppImageInstaller({ ...at, script, ...(process.env.APPIMAGE ? { file: process.env.APPIMAGE } : {}) });
}

/** False: this start goes no further, the version before is on its way back. */
export function beginUpdate(o: { version: string; platform: Platform; dirs: Dirs; log: (line: string) => void }): boolean {
  try {
    const installer = installerFor(o);
    const records = new Records(join(o.dirs.config, "update"));
    const was = records.get();
    const r = onStart(was, o.version, records.outcome());
    if (JSON.stringify(r.next) !== JSON.stringify(was)) records.put(r.next);
    begun = { installer, records, ...(r.back ? { back: r.back } : {}) };
    if (r.undo && installer.undo) {
      o.log(`update: ${o.version} was started ${STARTS} times and never came up: back to ${r.undo.from}`);
      installer.undo(r.undo, records, { pid: process.pid, args: restartArgs(process.argv.slice(1)), restart: true, hidden: false });
      return false;
    }
    if (was.pending && r.next.failed) o.log(`update: ${r.next.failed.version} did not work out (${r.next.failed.why}), this is ${o.version}`);
  } catch (e) {
    // A record that cannot be read or written must not keep the client from starting.
    o.log(`update: ${(e as Error).message}`);
  }
  return true;
}
