/**
 * This computer's Space as the window and the tray show it (src/main/features/local-space.ts sends
 * it as `features["local-space"]`). Pure: the rules of what is shown and offered live here, tested
 * without Electron.
 */
import type { LocalKind } from "../core/first-launch.ts";

export type LocalUpdate =
  /** Nothing newer in the client, or not the client's to upgrade. */
  | { state: "current" }
  /** The client carries a newer Server; it is installed when the Space is idle at a launch, or now. */
  | { state: "available"; version: string }
  /** Newer, but the Space was busy at launch (`items`: what was running). */
  | { state: "deferred"; version: string; items: string[] }
  | { state: "updating"; version: string }
  | { state: "failed"; version: string; error: string };

export type LocalSpaceView = {
  /** Not looked at yet. */
  loading?: boolean;
  kind: LocalKind;
  running: boolean;
  version?: string;
  /** Where the program is: the release prefix, else the unit's directory. */
  location?: string;
  workspace?: string;
  port?: number;
  /** A log file, or on Linux the journal command. */
  logs?: string;
  /** The Server this copy of the client carries. */
  bundled?: string;
  update: LocalUpdate;
  /** A start, stop, restart or uninstall under way. */
  action?: "start" | "stop" | "restart" | "uninstall";
  /** The last action's error. */
  error?: string;
};

export const LOCAL_LOADING: LocalSpaceView = { loading: true, kind: "none", running: false, update: { state: "current" } };

/** What the client may do with it: only a managed Server is the client's to start, stop, update and remove. */
export function localControls(v: LocalSpaceView): { start: boolean; stop: boolean; restart: boolean; update: boolean; uninstall: boolean; install: boolean } {
  const managed = v.kind === "managed" && !v.action && v.update.state !== "updating";
  return {
    start: managed && !v.running,
    stop: managed && v.running,
    restart: managed && v.running,
    update: managed && (v.update.state === "available" || v.update.state === "deferred" || v.update.state === "failed"),
    uninstall: managed,
    install: v.kind === "none" && !!v.bundled && !v.action,
  };
}

/** The tray's line for this computer's Space, and whether it offers Start; none when there is no Space here. */
export function localTrayLine(v: LocalSpaceView | undefined): { status: "running" | "stopped" | "updating"; start: boolean } | undefined {
  if (!v || v.loading || v.kind === "none") return undefined;
  if (v.update.state === "updating") return { status: "updating", start: false };
  return { status: v.running ? "running" : "stopped", start: localControls(v).start };
}
