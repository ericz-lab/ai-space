/**
 * How this client draws on Linux (docs/electron-desktop.md#on-the-desktop): through X11, or natively on
 * Wayland. Electron 45 runs natively on Wayland in a Wayland session, where a window can neither keep
 * itself above the others nor choose where it stands, so the floating ball (and the desk pet on the
 * desktop) cannot work. Through XWayland they can: above normal windows, at a place of their own,
 * clicks through outside what they draw.
 *
 * The choice: in a Wayland session with XWayland (`DISPLAY` set), the whole client runs through
 * XWayland, decided before Electron starts its display (`--ozone-platform=x11`; Chromium reads it
 * only from the command line, so `app.commandLine.appendSwitch` is too late: src/main/linux/ozone.ts
 * starts the process again in place with it). The cost: under fractional scaling (GNOME 125 %, 150 %)
 * XWayland windows are drawn at 100 % and scaled, so text is softer than a native window's; at 100 %
 * and 200 % it is as sharp. Input methods work through XIM / IBus's X11 side as in any X11 app. The
 * keys do not depend on it: they come from the portal in any Wayland session (src/shared/key-modes.ts).
 *
 * `--ozone-platform=…` given by the person wins, and `AI_SPACE_OZONE=wayland` keeps the client
 * native (sharper text under fractional scaling; no floating ball, no desk pet on the desktop).
 */
import type { Platform } from "./platform.ts";

export type OzoneChoice = { relaunch: false; why: string } | { relaunch: true; args: string[]; why: string };

export const isWaylandSession = (env: Record<string, string | undefined>) => env.XDG_SESSION_TYPE === "wayland" || !!env.WAYLAND_DISPLAY;

export function ozoneChoice(platform: Platform, env: Record<string, string | undefined>, argv: readonly string[]): OzoneChoice {
  if (platform !== "linux") return { relaunch: false, why: "not Linux" };
  if (argv.some((a) => a.startsWith("--ozone-platform=") || a.startsWith("--ozone-platform-hint="))) return { relaunch: false, why: "the ozone platform was given" };
  if (!isWaylandSession(env)) return { relaunch: false, why: "an X11 session" };
  if (env.AI_SPACE_OZONE === "wayland") return { relaunch: false, why: "AI_SPACE_OZONE=wayland keeps it native" };
  if (!env.DISPLAY) return { relaunch: false, why: "a Wayland session without XWayland (no DISPLAY)" };
  return { relaunch: true, args: ["--ozone-platform=x11"], why: "a Wayland session: through XWayland, so the floating ball can stay on top" };
}

/** The command line again with the switch, before a `--` that ends the switches. */
export function withSwitches(argv: readonly string[], args: readonly string[]): string[] {
  const end = argv.indexOf("--");
  return end < 0 ? [...argv, ...args] : [...argv.slice(0, end), ...args, ...argv.slice(end)];
}
