/**
 * The window's icon on Linux: the packaged app's `<executable>.png` beside the executable
 * (package.ts). X11 window managers show it in the task list and the window switcher, where no
 * menu entry names the window. macOS and Windows take the icon from the app itself; a development
 * build (the bare Electron binary) has none.
 */
import { existsSync } from "node:fs";
import { posix } from "node:path";
import { BRAND } from "../../brand.ts";

export function linuxWindowIcon(platform: string, execPath: string, exists: (p: string) => boolean = existsSync): string | undefined {
  if (platform !== "linux") return undefined;
  // Linux paths, whichever system runs the tests.
  const icon = posix.join(posix.dirname(execPath), `${BRAND.executable}.png`);
  return exists(icon) ? icon : undefined;
}
