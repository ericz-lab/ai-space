/** Whether this computer is a phone, asked once at the start (docs/electron-desktop.md#on-a-linux-phone). */
import { screen } from "electron";
import { readFileSync } from "node:fs";
import { phoneDevice } from "../../../../../src/web/by-finger.ts";
import { listsTouchscreen } from "../../shared/linux-phone.ts";
import type { Platform } from "../../shared/platform.ts";

export function onPhone(platform: Platform): boolean {
  if (platform !== "linux") return false;
  const { touchSupport, size } = screen.getPrimaryDisplay();
  return phoneDevice({ touch: touchSupport === "available" || touchscreen(), screen: size });
}

function touchscreen(): boolean {
  try {
    return listsTouchscreen(readFileSync("/proc/bus/input/devices", "utf8"));
  } catch {
    return false;
  }
}
