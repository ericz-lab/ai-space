/**
 * Which way the hold keys of voice reach this client on this desktop (docs/electron-desktop.md#the-keys),
 * decided without Electron so Preferences › Voice can say exactly which one is in use and why:
 *
 * - **hook**: the native key hook (uiohook-napi) sees every key: macOS (with Accessibility),
 *   Windows, and Linux on X11.
 * - **portal**: a Wayland session: no app sees another's keys, but xdg-desktop-portal's
 *   GlobalShortcuts reports a shortcut's press and release (KDE Plasma 6, GNOME 48+, Hyprland). The
 *   person picks the key in the system's dialog.
 * - **toggle**: a Wayland session whose portal has no GlobalShortcuts, or refused or lost it:
 *   `ai-space --note` (and `--dictate`), bound to a key in the desktop's own keyboard settings,
 *   starts a recording and, run again, sends it.
 */
import type { Platform } from "./platform.ts";

export type KeySession = "macos" | "windows" | "x11" | "wayland";

/** The desktop session as the keys see it. A Wayland session stays one even when this client draws through XWayland. */
export function keySession(platform: Platform, env: Record<string, string | undefined>): KeySession {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  if (env.XDG_SESSION_TYPE === "wayland") return "wayland";
  if (env.XDG_SESSION_TYPE === "x11") return "x11";
  return env.WAYLAND_DISPLAY ? "wayland" : "x11";
}

export type PortalSummary = { state: "off" | "connecting" | "bound" | "unavailable"; reason?: string; detail?: string; triggers?: Record<string, string>; version?: number };

export type KeyMechanism = { kind: "hook" } | { kind: "portal"; state: "connecting" | "bound" | "off"; triggers: Record<string, string>; canConfigure: boolean } | { kind: "toggle"; reason: string; detail?: string };

export function keyMechanism(session: KeySession, portal: PortalSummary): KeyMechanism {
  if (session !== "wayland") return { kind: "hook" };
  if (portal.state === "unavailable") return { kind: "toggle", reason: portal.reason ?? "failed", ...(portal.detail ? { detail: portal.detail } : {}) };
  return { kind: "portal", state: portal.state, triggers: portal.triggers ?? {}, canConfigure: (portal.version ?? 0) >= 2 };
}

/** The shortcut ids this client asks the portal for (stable: the system keeps the person's choice under them). */
export const PORTAL_ID = { dictation: "ai-space-dictation", notes: "ai-space-note" } as const;

/** What the system's dialog suggests (the XDG shortcuts format); the person may pick another. A lone modifier is not a trigger there. */
export const PORTAL_TRIGGER = { dictation: "CTRL+ALT+d", notes: "CTRL+ALT+space" } as const;
