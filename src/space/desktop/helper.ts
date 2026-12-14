import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveHome } from "../workspace.ts";
import { macHelperPath, probeMac } from "./macos.ts";
import { GNOME_SHELL } from "./virtual.ts";

/**
 * The host helper (docs/desktop.md#shape): one process per session that owns the capture, the
 * encoders and input. On Linux it is `linux_helper.py`, run by the system Python, which has
 * PyGObject and GStreamer from the distribution. On macOS it is `macos_helper.swift`, compiled on first
 * use (macos.ts). Other systems have no helper yet.
 *
 * Its stdout carries records (1 byte kind, 4 bytes length, payload): frames and JSON events. Its stdin
 * takes JSON lines. ai-space never interprets a pixel.
 */

export const LINUX_HELPER = join(import.meta.dir, "linux_helper.py");
const SYSTEM_PYTHON = "/usr/bin/python3";
const MAX_RECORD = 16 * 1024 * 1024;

/** What this host can do, found once at boot (`probeHost`). */
export type HostProbe = {
  /** Whether a session can open at all. */
  capture: boolean;
  /** The first H.264 encoder found; undefined = pictures only. */
  encoder?: string;
  /**
   * Wayland's portal, X11, macOS's ScreenCaptureKit, or a headless GNOME Shell's virtual screen through
   * Mutter's own API (SPACE_DESKTOP_VIRTUAL, virtual.ts); undefined when capture is impossible.
   */
  source?: "portal" | "x11" | "screencapturekit" | "virtual";
  /** What to install or change, in words for the status. */
  missing: string[];
  /** macOS: whose Screen Recording and Accessibility grants count, the helper's own ("helper") or the Server's `bun` ("parent"). */
  identity?: "helper" | "parent";
  /** macOS: the program to grant them to, as System Settings lists it ("AI Space Screen" or "bun"). */
  program?: string;
  /** macOS: the helper's app bundle. */
  helperApp?: string;
  /** macOS: the main display's size in pixels (not points), the widest a "full" picture can be. */
  screenWidth?: number;
  screenHeight?: number;
  /** macOS: the main display, in points (width, height) and pixels: the most a "full" picture can be. */
  display?: { width: number; height: number; pixelWidth: number; pixelHeight: number };
  /** The helper lists displays and windows and switches between them on a running session (macOS; docs/desktop.md#sources). */
  sources?: boolean;
};

export const ENCODERS = ["vah264enc", "x264enc", "openh264enc"] as const;

// With "virtual" as its argument the portal is not asked: a virtual screen does not need it, and asking
// could start it.
const PROBE_PY = `
import json, os, sys
out = {"gi": False, "elements": {}, "portal": False}
try:
    import gi
    gi.require_version("Gst", "1.0")
    from gi.repository import Gst, Gio, GLib
    Gst.init(None)
    out["gi"] = True
    for n in ["pipewiresrc", "ximagesrc", "videoconvert", "videoscale", "identity", "valve", "jpegenc", "appsink", "vah264enc", "x264enc", "openh264enc"]:
        out["elements"][n] = Gst.ElementFactory.find(n) is not None
    if "virtual" not in sys.argv[1:]:
        try:
            bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
            v = bus.call_sync("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.DBus.Properties", "Get",
                GLib.Variant("(ss)", ("org.freedesktop.portal.RemoteDesktop", "version")), None, Gio.DBusCallFlags.NONE, 3000, None)
            out["portal"] = v.unpack()[0] >= 2
        except Exception:
            pass
except Exception as e:
    out["error"] = str(e)
out["display"] = bool(os.environ.get("DISPLAY"))
print(json.dumps(out))
`;

/** The Python probe's answer (PROBE_PY). */
export type LinuxProbeAnswer = { gi: boolean; elements: Record<string, boolean>; portal: boolean; display: boolean; error?: string };

/** The systems with a desktop host (a helper): Linux and macOS. Windows has none yet. */
export function hostSupported(platform: string): boolean {
  return platform === "linux" || platform === "darwin";
}

export async function probeHost(
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
  /**
   * macOS: where the helper's bundle is kept (default `<workspace>/run/desktop`), whether a missing
   * permission is asked for, and the signing identity (default `SPACE_DESKTOP_SIGN_IDENTITY`, else ad hoc).
   */
  mac: { cacheDir?: string; requestPermissions?: boolean; signIdentity?: string } = {},
  /** Linux: share a headless GNOME Shell's virtual screen (SPACE_DESKTOP_VIRTUAL) rather than the portal's or X11's. */
  linux: { virtual?: boolean } = {},
): Promise<HostProbe> {
  if (platform === "darwin") {
    return probeMac(mac.cacheDir ?? join(resolveHome(env), "run", "desktop"), { ...mac, signIdentity: mac.signIdentity ?? env.SPACE_DESKTOP_SIGN_IDENTITY });
  }
  if (!hostSupported(platform)) return { capture: false, missing: [`no desktop host for ${platform} yet (Linux and macOS, docs/desktop.md#rollout)`] };
  if (!existsSync(SYSTEM_PYTHON)) return { capture: false, missing: ["/usr/bin/python3"] };
  let r: LinuxProbeAnswer;
  try {
    const p = Bun.spawn([SYSTEM_PYTHON, "-c", PROBE_PY, ...(linux.virtual ? ["virtual"] : [])], { stdout: "pipe", stderr: "pipe", env: env as Record<string, string> });
    const timer = setTimeout(() => p.kill(), 10_000);
    const text = await new Response(p.stdout).text();
    clearTimeout(timer);
    r = JSON.parse(text.trim().split("\n").pop() ?? "{}");
  } catch (e) {
    return { capture: false, missing: [`the probe failed: ${(e as Error).message}`] };
  }
  const virtual = linux.virtual ? { gnomeShell: existsSync(GNOME_SHELL), systemdRun: Boolean(Bun.which("systemd-run")) } : undefined;
  return linuxProbe(r, virtual);
}

/**
 * What a Linux host can do, from the Python probe's answer. `virtual` (SPACE_DESKTOP_VIRTUAL): whether
 * GNOME Shell and `systemd-run` are installed; the source is then the virtual screen, which needs
 * `pipewiresrc` but no portal and no X11.
 */
export function linuxProbe(r: LinuxProbeAnswer, virtual?: { gnomeShell: boolean; systemdRun: boolean }): HostProbe {
  if (!r.gi) return { capture: false, missing: ["PyGObject and GStreamer for the system Python (python3-gi, gir1.2-gstreamer-1.0)"] };
  const el = r.elements ?? {};
  const missing: string[] = [];
  for (const n of ["videoconvert", "videoscale", "identity", "valve", "jpegenc", "appsink"]) if (!el[n]) missing.push(n);
  if (missing.length) return { capture: false, missing: [`GStreamer elements ${missing.join(", ")} (gstreamer1.0-plugins-base, -good)`] };
  let source: HostProbe["source"];
  if (virtual) {
    const lack = [
      ...(el.pipewiresrc ? [] : ["pipewiresrc (gstreamer1.0-pipewire)"]),
      ...(virtual.gnomeShell ? [] : [`${GNOME_SHELL} for the virtual screen (gnome-shell)`]),
      ...(virtual.systemdRun ? [] : ["systemd-run, which starts the virtual screen (systemd)"]),
    ];
    if (lack.length) return { capture: false, missing: lack };
    source = "virtual";
  } else {
    source = r.portal && el.pipewiresrc ? "portal" : r.display && el.ximagesrc ? "x11" : undefined;
    if (!source) {
      const why = !r.portal ? "no xdg-desktop-portal RemoteDesktop on the session bus (is ai-space running in the desktop session?)" : "pipewiresrc (gstreamer1.0-pipewire)";
      return { capture: false, missing: [why] };
    }
  }
  const encoder = ENCODERS.find((e) => el[e]);
  return { capture: true, source, ...(encoder ? { encoder } : {}), missing: encoder ? [] : ["an H.264 encoder for video (gstreamer1.0-plugins-ugly for x264enc); pictures only until then"] };
}

export type HelperOptions = {
  /** The program before its arguments; default: the system Python running linux_helper.py, on macOS the helper the probe built. Tests start a fake. */
  argv?: string[];
  tokenFile: string;
  mode: "video" | "pictures";
  encoder?: string;
  maxWidth: number;
  /** A narrower width for the pictures branch (rate.ts PICTURES_MAX_WIDTH); passed only when under `maxWidth`. */
  picturesMaxWidth?: number;
  fps: number;
  bitrateKbps: number;
  viewOnly: boolean;
  /** macOS: what to capture first (`sources` lists the ids); default the main display. */
  capture?: { display: number } | { window: number };
  /** Linux: capture the virtual screen through Mutter's own API (`--source mutter`) instead of the portal or X11. */
  virtual?: boolean;
  env?: Record<string, string | undefined>;
  onFrame: (branch: number, key: boolean, time: number, data: Uint8Array) => void;
  onEvent: (e: Record<string, unknown>) => void;
  /** The process ended; `detail` is the last line of its stderr, if any. */
  onExit: (code: number | null, detail?: string) => void;
};

export type HelperHandle = {
  send(msg: Record<string, unknown>): void;
  kill(): void;
  readonly pid: number;
};

export function startHelper(o: HelperOptions): HelperHandle {
  const argv = [
    ...(o.argv ?? defaultArgv()),
    "--token-file",
    o.tokenFile,
    "--mode",
    o.mode,
    ...(o.encoder ? ["--encoder", o.encoder] : []),
    "--max-width",
    String(o.maxWidth),
    ...(o.picturesMaxWidth && o.picturesMaxWidth < o.maxWidth ? ["--pictures-max-width", String(o.picturesMaxWidth)] : []),
    "--fps",
    String(o.fps),
    "--bitrate",
    String(o.bitrateKbps),
    ...(o.viewOnly ? ["--view-only"] : []),
    ...(o.capture ? ("window" in o.capture ? ["--window", String(o.capture.window)] : ["--display", String(o.capture.display)]) : []),
    ...(o.virtual ? ["--source", "mutter"] : []),
  ];
  const proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: (o.env ?? process.env) as Record<string, string> });
  let lastErr = "";
  let ended = false;

  (async () => {
    const dec = new TextDecoder();
    for await (const chunk of iterate(proc.stderr)) {
      const lines = dec.decode(chunk).split("\n").map((l) => l.trim()).filter(Boolean);
      if (lines.length) lastErr = lines[lines.length - 1]!.slice(0, 300);
    }
  })().catch(() => {});

  (async () => {
    let buf: Uint8Array = new Uint8Array(0);
    for await (const chunk of iterate(proc.stdout)) {
      buf = concat(buf, chunk);
      let off = 0;
      while (buf.length - off >= 5) {
        const len = new DataView(buf.buffer, buf.byteOffset + off + 1, 4).getUint32(0);
        if (len > MAX_RECORD) {
          proc.kill();
          return;
        }
        if (buf.length - off < 5 + len) break;
        const kind = buf[off]!;
        const body = buf.subarray(off + 5, off + 5 + len);
        off += 5 + len;
        if (kind === 1 && body.length >= 10) {
          const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
          o.onFrame(v.getUint8(0), (v.getUint8(1) & 1) === 1, v.getFloat64(2), body.slice(10));
        } else if (kind === 2) {
          try {
            o.onEvent(JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>);
          } catch {
            /* a broken event is ignored */
          }
        }
      }
      buf = off ? buf.slice(off) : buf;
    }
  })()
    .catch(() => {})
    .finally(async () => {
      const code = await proc.exited;
      if (ended) return;
      ended = true;
      o.onExit(code, lastErr || undefined);
    });

  return {
    pid: proc.pid,
    send(msg) {
      try {
        quiet(proc.stdin.write(JSON.stringify(msg) + "\n"));
        quiet(proc.stdin.flush());
      } catch {
        /* the helper is gone; its exit reports it */
      }
    },
    kill() {
      try {
        quiet(proc.stdin.write('{"type":"quit"}\n'));
        quiet(proc.stdin.end());
      } catch {
        /* closed */
      }
      const t = setTimeout(() => proc.kill(), 1500);
      proc.exited.then(() => clearTimeout(t));
    },
  };
}

function defaultArgv(): string[] {
  if (process.platform !== "darwin") return [SYSTEM_PYTHON, LINUX_HELPER];
  const bin = macHelperPath();
  if (!bin) throw new Error("the macOS helper is not built (see the desktop status)");
  return [bin];
}

/** A write to a helper that already exited fails later, as a rejected promise (EPIPE on Windows): its exit reports it. */
function quiet(r: unknown): void {
  if (r instanceof Promise) r.catch(() => {});
}

async function* iterate(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (!a.length) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
