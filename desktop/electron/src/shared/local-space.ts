/**
 * This computer's Space as the window and the tray show it (src/main/features/local-space.ts sends
 * it as `features["local-space"]`). Pure: the rules of what is shown and offered live here, tested
 * without Electron.
 */
import type { LocalKind } from "../core/first-launch.ts";
import { hostOf, isLoopback, parseUrl } from "../core/url.ts";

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
  /** The client's own Server's unit runs, but nothing answers: it is starting up, or hangs. Starting it does nothing. */
  silent?: boolean;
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
  /** The last action's error, and which action it was. */
  error?: string;
  failed?: "start" | "stop" | "restart" | "uninstall";
  /** The saved Spaces (their ids) seen to be this Server (`seenOwn`). */
  own?: readonly string[];
};

export const LOCAL_LOADING: LocalSpaceView = { loading: true, kind: "none", running: false, update: { state: "current" } };

/** What the client may do with it: only a managed Server is the client's to start, stop, update and remove. */
export function localControls(v: LocalSpaceView): { start: boolean; stop: boolean; restart: boolean; update: boolean; uninstall: boolean; install: boolean } {
  const managed = v.kind === "managed" && !v.action && v.update.state !== "updating";
  return {
    start: managed && !v.running && !v.silent,
    stop: managed && (v.running || !!v.silent),
    restart: managed && (v.running || !!v.silent),
    update: managed && (v.update.state === "available" || v.update.state === "deferred" || v.update.state === "failed"),
    uninstall: managed,
    install: v.kind === "none" && !!v.bundled && !v.action,
  };
}

/** The tray's line for this computer's Space, and whether it offers Start; none when there is no Space here. */
export function localTrayLine(v: LocalSpaceView | undefined): { status: "running" | "silent" | "stopped" | "updating"; start: boolean } | undefined {
  if (!v || v.loading || v.kind === "none") return undefined;
  if (v.update.state === "updating") return { status: "updating", start: false };
  return { status: v.running ? "running" : v.silent ? "silent" : "stopped", start: localControls(v).start };
}

/** Whether a saved Space's address is the one this computer's own Server listens on. */
export function isOwnSpace(url: string, port: number | undefined): boolean {
  return port !== undefined && isLoopback(hostOf(url)) && parseUrl(url)?.port === port;
}

/**
 * Which saved Spaces are this computer's own Server, after a look: an address on this computer may as
 * well be a tunnel to another one's Space, on the same port while the Server here is stopped. So a
 * Space is its own only once it was seen at 127.0.0.1 and the unit's port while the unit ran and
 * something answered there, and no longer once something answers there while the unit does not run.
 * `localhost` proves nothing: a tunnel may hold its IPv6 side.
 */
export function seenOwn(own: readonly string[], saved: readonly { id: string; url: string }[], look: { managed: boolean; port?: number | undefined; unitRuns: boolean; answers: boolean }): string[] {
  const kept = own.filter((id) => saved.some((c) => c.id === id));
  if (!look.managed || !look.answers) return kept;
  const there = saved.filter((c) => isOwnSpace(c.url, look.port) && hostOf(c.url) === "127.0.0.1").map((c) => c.id);
  return look.unitRuns ? [...new Set([...kept, ...there])] : kept.filter((id) => !there.includes(id));
}

/** Why this computer's own Space, managed by the client, does not answer: what the window says of it, with Start, or Restart for one that runs and does not answer. */
export type OwnDown = { state: "stopped"; error?: string } | { state: "silent"; error?: string } | { state: "starting" } | { state: "updating"; version: string };

/**
 * A saved Space that cannot be reached, when it is the client's own Server here and is not running;
 * undefined for any other (one elsewhere, one the client does not manage, one that runs, one that was
 * never seen to be it: started, this computer's Space would open in its place).
 */
export function ownDown(conn: { id: string; url: string }, v: LocalSpaceView | undefined): OwnDown | undefined {
  if (!v || v.loading || !isOwn(conn, v)) return undefined;
  if (v.update.state === "updating") return { state: "updating", version: v.update.version };
  if (v.action === "start" || v.action === "restart") return { state: "starting" };
  if (v.running || v.action) return undefined;
  return { state: v.silent ? "silent" : "stopped", ...(v.error && (v.failed === "start" || v.failed === "restart") ? { error: v.error } : {}) };
}

const isOwn = (conn: { id: string; url: string }, v: LocalSpaceView) => v.kind === "managed" && isOwnSpace(conn.url, v.port) && !!v.own?.includes(conn.id);

/** A Space on this computer that is not the client's to start: the person starts it with the `space` command. */
export function startByHand(conn: { id: string; url: string }, v: LocalSpaceView | undefined): boolean {
  return isLoopback(hostOf(conn.url)) && !v?.loading && !(v && isOwn(conn, v));
}
