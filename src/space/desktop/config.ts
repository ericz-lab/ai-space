import { isOn, parseIdle } from "../terminal/config.ts";

/**
 * Desktop configuration: `SPACE_DESKTOP_*` in the workspace .env (docs/desktop.md#configuration).
 *
 *   SPACE_DESKTOP_ENABLED=1             off by default: a screen over HTTP is opt-in
 *   SPACE_DESKTOP_MODES=video,pictures  what this host offers; video also needs an H.264 encoder
 *   SPACE_DESKTOP_MAX_WIDTH=1920        the picture is scaled down to this; when set, it also caps the `full` preset,
 *                                       which otherwise sends the screen's own pixels (rate.ts)
 *   SPACE_DESKTOP_FPS=30                most frames per second in video
 *   SPACE_DESKTOP_BITRATE=8M            the most video bitrate any session gets
 *   SPACE_DESKTOP_VIEW_ONLY=1           watch only: input is never injected
 *   SPACE_DESKTOP_PASSPHRASE=…          typed in the viewer before a session opens
 *   SPACE_DESKTOP_IDLE=30m              a session with no input for this long is closed; 0 = never
 *   SPACE_DESKTOP_MAX_SESSIONS=2        open sessions (and unredeemed tickets) at the same time
 *   SPACE_DESKTOP_UNLOCK=1              a session unlocks a locked screen and locks it again after (Linux)
 *   SPACE_DESKTOP_RELOCK_GRACE=30s      a session that drops (no goodbye) leaves the screen unlocked this long for
 *                                       a reconnection; 0 = lock at once
 *   SPACE_DESKTOP_SOURCES=displays,windows  what the viewer may pick to watch, where the helper can switch
 *                                       (macOS); empty = the main display only
 *   SPACE_DESKTOP_SIGN_IDENTITY=…       macOS: the certificate that signs the helper (helper.ts probeHost reads
 *                                       it); unset = ad hoc, and every rebuild needs the grants again
 *   SPACE_DESKTOP_UDP=1                 offer the video a UDP path (docs/desktop.md#the-udp-path), the socket staying the fallback
 *   SPACE_DESKTOP_STUN=stun:host:3478   that path's STUN servers, comma separated, at most four; unset = this machine's own addresses
 *   SPACE_DESKTOP_VIRTUAL=1             Linux: share a headless GNOME Shell's virtual screen, started on demand as
 *                                       this user (virtual.ts), not the machine's own screen; no lock to unlock
 *   SPACE_DESKTOP_VIRTUAL_SIZE=1920x1080  that virtual screen's size
 *
 * The viewer never chooses the encoder or the limits: everything comes from here. Its quality preset
 * only picks a point under them (rate.ts), and it picks a source only among those listed here.
 */

export type DesktopMode = "video" | "pictures";
/** What a viewer may pick to watch besides the main display (docs/desktop.md#sources). */
export type SourceKind = "displays" | "windows";

export type DesktopConfig = {
  enabled: boolean;
  modes: DesktopMode[];
  /** The widest picture of every preset but `full`: SPACE_DESKTOP_MAX_WIDTH, 1920 when unset. */
  maxWidth: number;
  /** SPACE_DESKTOP_MAX_WIDTH as the operator set it, null when unset: only then does `full` send the screen's own width. */
  widthCap: number | null;
  fps: number;
  /** The most video bitrate any session gets, kbit/s; a local session in auto or sharp starts at it. */
  bitrateKbps: number;
  viewOnly: boolean;
  passphrase: string;
  idleMs: number;
  maxSessions: number;
  /** A session against a locked screen unlocks it (loginctl), and the screen locks again after (docs/desktop.md#a-locked-screen). */
  unlock: boolean;
  /** How long a screen a dropped session unlocked stays unlocked for a reconnection; 0 = locked at once (docs/desktop.md#a-locked-screen). */
  relockGraceMs: number;
  /** The kinds of source a viewer may pick, where the host's helper can switch (macOS); empty = the main display only. */
  sources: SourceKind[];
  /** Offer the video a UDP path (a WebRTC data channel, direct where the network allows), the socket staying the fallback (docs/desktop.md#the-udp-path). Off by default. */
  udp: boolean;
  /** STUN servers both ends ask for their public address on the UDP path (`stun:host:port`); none = addresses of this machine's own interfaces only. */
  stun: string[];
  /** Linux: a virtual screen of a headless GNOME Shell instead of the person's session (docs/desktop.md#a-virtual-desktop); false elsewhere. */
  virtual: boolean;
  /** The virtual screen's size in pixels. */
  virtualSize: { width: number; height: number };
};

/** A STUN server as WebRTC names one: `stun:` and a host name or address, with an optional port. */
const STUN_URL = /^stun:(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?$/;

export const DEFAULT_DESKTOP_IDLE_MS = 30 * 60_000;
export const DEFAULT_RELOCK_GRACE_MS = 30_000;
/** A longer grace than this would leave an unlocked screen nobody watches for too long. */
const MAX_RELOCK_GRACE_MS = 10 * 60_000;
export const DEFAULT_DESKTOP_MAX_SESSIONS = 2;
const DEFAULT_VIRTUAL_SIZE = { width: 1920, height: 1080 };
/** A virtual screen's bounds: at least VGA, at most 8K, each side even. */
const VIRTUAL_MIN = { width: 640, height: 480 };
const VIRTUAL_MAX = { width: 7680, height: 4320 };

export type DesktopLoad = { config: DesktopConfig; warnings: string[] };

export function loadDesktopConfig(env: Record<string, string | undefined> = process.env, platform: string = process.platform): DesktopLoad {
  const warnings: string[] = [];
  const int = (name: string, raw: string | undefined, min: number, max: number, def: number): number => {
    const v = raw?.trim();
    if (!v) return def;
    const n = Number(v);
    if (Number.isInteger(n) && n >= min && n <= max) return n;
    warnings.push(`${name} must be an integer from ${min} to ${max}; using ${def}`);
    return def;
  };

  let modes: DesktopMode[] = ["video", "pictures"];
  const rawModes = env.SPACE_DESKTOP_MODES?.trim();
  if (rawModes) {
    const list = rawModes.split(/[\s,]+/).filter(Boolean);
    const known = list.filter((m): m is DesktopMode => m === "video" || m === "pictures");
    if (known.length && known.length === list.length) modes = [...new Set(known)];
    else warnings.push(`SPACE_DESKTOP_MODES "${rawModes}" names something other than video and pictures; using video,pictures`);
  }

  let bitrateKbps = 8000;
  const rawRate = env.SPACE_DESKTOP_BITRATE?.trim();
  if (rawRate) {
    const k = parseBitrate(rawRate);
    if (k !== undefined) bitrateKbps = k;
    else warnings.push(`SPACE_DESKTOP_BITRATE "${rawRate}" is not a bitrate from 200k to 50M; using 8M`);
  }

  let idleMs = DEFAULT_DESKTOP_IDLE_MS;
  try {
    idleMs = parseIdle(env.SPACE_DESKTOP_IDLE);
  } catch {
    warnings.push(`SPACE_DESKTOP_IDLE "${env.SPACE_DESKTOP_IDLE}" is not a duration (30m, 2h, 90s, 0); using 30m`);
  }

  let relockGraceMs = DEFAULT_RELOCK_GRACE_MS;
  const rawGrace = env.SPACE_DESKTOP_RELOCK_GRACE?.trim();
  if (rawGrace) {
    try {
      const ms = parseIdle(rawGrace);
      if (ms <= MAX_RELOCK_GRACE_MS) relockGraceMs = ms;
      else warnings.push(`SPACE_DESKTOP_RELOCK_GRACE "${rawGrace}" is longer than 10m; using 30s`);
    } catch {
      warnings.push(`SPACE_DESKTOP_RELOCK_GRACE "${rawGrace}" is not a duration (30s, 1m, 0); using 30s`);
    }
  }

  let sources: SourceKind[] = ["displays", "windows"];
  const rawSources = env.SPACE_DESKTOP_SOURCES;
  if (rawSources !== undefined) {
    const list = rawSources.split(/[\s,]+/).filter(Boolean);
    const known = list.filter((k): k is SourceKind => k === "displays" || k === "windows");
    if (known.length === list.length) sources = [...new Set(known)];
    else warnings.push(`SPACE_DESKTOP_SOURCES "${rawSources.trim()}" names something other than displays and windows; using displays,windows`);
  }

  let stun: string[] = [];
  const rawStun = env.SPACE_DESKTOP_STUN?.trim();
  if (rawStun) {
    const list = rawStun.split(/[\s,]+/).filter(Boolean);
    if (list.length <= 4 && list.every((u) => STUN_URL.test(u))) stun = [...new Set(list)];
    else warnings.push(`SPACE_DESKTOP_STUN "${rawStun}" is not a list of up to four stun:host:port addresses; using none`);
  }

  const maxWidthSet = Boolean(env.SPACE_DESKTOP_MAX_WIDTH?.trim());
  const maxWidth = int("SPACE_DESKTOP_MAX_WIDTH", env.SPACE_DESKTOP_MAX_WIDTH, 320, 7680, 1920);
  // A bad value is replaced by the default and caps nothing more than the unset variable would.
  const widthCap = maxWidthSet && !warnings.some((w) => w.startsWith("SPACE_DESKTOP_MAX_WIDTH")) ? maxWidth : null;

  let virtual = isOn(env.SPACE_DESKTOP_VIRTUAL);
  if (virtual && platform !== "linux") {
    warnings.push(`SPACE_DESKTOP_VIRTUAL is Linux only (a headless GNOME Shell); ignored on ${platform}`);
    virtual = false;
  }
  let virtualSize = { ...DEFAULT_VIRTUAL_SIZE };
  const rawSize = env.SPACE_DESKTOP_VIRTUAL_SIZE?.trim();
  if (rawSize) {
    const size = parseVirtualSize(rawSize);
    if (size) virtualSize = size;
    else warnings.push(`SPACE_DESKTOP_VIRTUAL_SIZE "${rawSize}" is not WIDTHxHEIGHT from ${VIRTUAL_MIN.width}x${VIRTUAL_MIN.height} to ${VIRTUAL_MAX.width}x${VIRTUAL_MAX.height}, both even; using 1920x1080`);
  }
  // A virtual screen has no lock: unlocking is not something to turn on there.
  if (virtual && isOn(env.SPACE_DESKTOP_UNLOCK)) warnings.push("SPACE_DESKTOP_UNLOCK is ignored with SPACE_DESKTOP_VIRTUAL: a virtual screen has no lock");

  const passphrase = env.SPACE_DESKTOP_PASSPHRASE ?? "";
  if (passphrase && passphrase.length < 8) warnings.push("SPACE_DESKTOP_PASSPHRASE is shorter than 8 characters");

  return {
    config: {
      enabled: isOn(env.SPACE_DESKTOP_ENABLED),
      modes,
      maxWidth,
      widthCap,
      fps: int("SPACE_DESKTOP_FPS", env.SPACE_DESKTOP_FPS, 1, 60, 30),
      bitrateKbps,
      viewOnly: isOn(env.SPACE_DESKTOP_VIEW_ONLY),
      passphrase,
      idleMs,
      maxSessions: int("SPACE_DESKTOP_MAX_SESSIONS", env.SPACE_DESKTOP_MAX_SESSIONS, 1, 16, DEFAULT_DESKTOP_MAX_SESSIONS),
      unlock: isOn(env.SPACE_DESKTOP_UNLOCK) && !virtual,
      relockGraceMs,
      sources,
      udp: isOn(env.SPACE_DESKTOP_UDP),
      stun,
      virtual,
      virtualSize,
    },
    warnings,
  };
}

/** `1920x1080` (an `x` or `×`), each side even and within the bounds; undefined otherwise. */
export function parseVirtualSize(raw: string): { width: number; height: number } | undefined {
  const m = raw.trim().match(/^(\d{3,5})\s*[xX×]\s*(\d{3,5})$/);
  if (!m) return undefined;
  const width = Number(m[1]);
  const height = Number(m[2]);
  const inside = width >= VIRTUAL_MIN.width && width <= VIRTUAL_MAX.width && height >= VIRTUAL_MIN.height && height <= VIRTUAL_MAX.height;
  return inside && width % 2 === 0 && height % 2 === 0 ? { width, height } : undefined;
}

/** `8M`, `1500k`, or plain kbit/s; undefined outside 200k..50M. */
export function parseBitrate(raw: string): number | undefined {
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
  if (!m) return undefined;
  const n = Number(m[1]);
  const kbps = Math.round(m[2]?.toLowerCase() === "m" ? n * 1000 : n);
  return kbps >= 200 && kbps <= 50_000 ? kbps : undefined;
}
