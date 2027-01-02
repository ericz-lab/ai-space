import { existsSync } from "node:fs";
import { parseProps, type SeatType } from "./screen-lock.ts";

/**
 * The virtual screen (docs/desktop.md#a-virtual-desktop): on a Linux machine where nobody is logged in
 * to a graphical session, `SPACE_DESKTOP_VIRTUAL=1` makes ai-space run a headless GNOME Shell with one
 * virtual monitor as this user, and the helper captures and drives it through Mutter's own D-Bus API
 * (`linux_helper.py --source mutter`): no portal, no dialog, no lock screen.
 *
 * The shell is a transient `systemd --user` unit of a fixed name, started with `systemd-run` when a
 * session first needs it and left running after, so the windows a person opened are there for the next
 * session and outlive an ai-space restart or deploy. `ensure()` reuses the unit when it is up, starts it
 * otherwise and waits (bounded) for `org.gnome.Mutter.RemoteDesktop` on the session bus.
 *
 * It never attaches to a person's own session: the name must be owned by our unit's main process. While a
 * person is logged in at the machine the service shows that session instead and does not come here
 * (service.ts); when logind tells of none and someone else owns the name all the same, no second shell is
 * started and `ensure()` says so. `seatEnv()` is where that person's display is.
 *
 * Every command goes through `run`, injectable as in screen-lock.ts, so the logic is tested without Linux.
 */

/** One command's exit code and its output (stdout, then stderr); null code = it could not run or timed out. */
export type VirtualRun = (argv: string[]) => Promise<{ code: number | null; out: string }>;

export type VirtualResult = { ok: true; started: boolean } | { ok: false; error: string };

export type VirtualScreen = {
  /** The virtual screen is up and ours, started now if it was not; never throws. */
  ensure(): Promise<VirtualResult>;
};

export const VIRTUAL_UNIT = "ai-space-virtual-desktop.service";
/** A Wayland socket name of our own, so the shell cannot take a person's `wayland-0`. */
const VIRTUAL_WAYLAND_DISPLAY = "wayland-ai-space";
const MUTTER_REMOTE_DESKTOP = "org.gnome.Mutter.RemoteDesktop";
export const GNOME_SHELL = "/usr/bin/gnome-shell";
const XWAYLAND = "/usr/bin/Xwayland";

const RUN_TIMEOUT_MS = 5000;
/** A software-rendered shell on a server takes a few seconds to put its names on the bus. */
const START_WAIT_MS = 15_000;
const POLL_MS = 250;

export const REAL_SESSION_ERROR =
  "another GNOME session of this user is running that is not one at this machine's own screen (org.gnome.Mutter.RemoteDesktop is on the session bus and not ai-space's virtual screen); end it, or turn SPACE_DESKTOP_VIRTUAL off";

/** What a program needs to reach a person's display; a login hands them to the user's systemd. */
const SEAT_VARS = ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_SESSION_TYPE"] as const;

/**
 * `base` with the display of the person logged in now, as the user's systemd has it: a Server started at
 * boot, before anyone logged in, has none in its own environment, and one from an earlier login may be gone.
 */
export async function seatEnv(type: SeatType, base: Record<string, string | undefined>, run: VirtualRun = spawnRun): Promise<Record<string, string | undefined>> {
  const r = await run(["systemctl", "--user", "show-environment"]);
  const env = { ...base };
  if (r.code === 0) {
    const now = parseProps(r.out);
    for (const k of SEAT_VARS) if (now[k]) env[k] = now[k];
  }
  env.XDG_SESSION_TYPE = type;
  // The helper takes a Wayland display as a sign of Wayland.
  if (type === "x11") delete env.WAYLAND_DISPLAY;
  return env;
}

export type VirtualScreenOptions = {
  size: { width: number; height: number };
  run?: VirtualRun;
  /** Whether Xwayland is installed (X11 apps on the virtual screen); default: /usr/bin/Xwayland exists. */
  xwayland?: boolean;
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

export function virtualScreen(o: VirtualScreenOptions): VirtualScreen {
  const run = o.run ?? spawnRun;
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  const waitMs = o.waitMs ?? START_WAIT_MS;
  const pollMs = o.pollMs ?? POLL_MS;
  // Two sessions opening at once share one start.
  let pending: Promise<VirtualResult> | undefined;

  /** Our unit: whether it runs (or is starting) and its main process. */
  const unit = async (): Promise<{ active: boolean; failed: boolean; pid: number }> => {
    const r = await run(["systemctl", "--user", "show", VIRTUAL_UNIT, "-p", "ActiveState", "-p", "MainPID"]);
    if (r.code !== 0) return { active: false, failed: false, pid: 0 };
    const p = parseProps(r.out);
    const state = p.ActiveState ?? "";
    return { active: state === "active" || state === "activating" || state === "reloading", failed: state === "failed", pid: Number(p.MainPID) || 0 };
  };

  /** The process that owns Mutter's RemoteDesktop name on the session bus; null when nobody does. */
  const owner = async (): Promise<number | null> => {
    const r = await run(["busctl", "--user", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetConnectionUnixProcessID", "s", MUTTER_REMOTE_DESKTOP]);
    if (r.code !== 0) return null;
    const m = r.out.trim().match(/^u\s+(\d+)/);
    return m ? Number(m[1]) : null;
  };

  const start = async (): Promise<VirtualResult> => {
    const u = await unit();
    const who = await owner();
    if (who !== null && (!u.active || who !== u.pid)) return { ok: false, error: REAL_SESSION_ERROR };
    if (u.active && who !== null) return { ok: true, started: false };
    let started = false;
    if (!u.active) {
      // A unit left failed by an earlier try would refuse the name; --collect should already have removed it.
      if (u.failed) await run(["systemctl", "--user", "reset-failed", VIRTUAL_UNIT]);
      const xwayland = o.xwayland ?? existsSync(XWAYLAND);
      const r = await run([
        "systemd-run",
        "--user",
        `--unit=${VIRTUAL_UNIT}`,
        "--collect",
        "--description=ai-space virtual desktop (headless GNOME Shell)",
        "-p",
        "Environment=XDG_SESSION_TYPE=wayland",
        GNOME_SHELL,
        "--headless",
        "--virtual-monitor",
        `${o.size.width}x${o.size.height}`,
        "--wayland-display",
        VIRTUAL_WAYLAND_DISPLAY,
        ...(xwayland ? [] : ["--no-x11"]),
      ]);
      if (r.code !== 0) return { ok: false, error: `the virtual screen did not start: ${lastLine(r.out) || `systemd-run exited ${r.code ?? "on a timeout"}`}` };
      started = true;
    }
    // Wait for the shell to own the name (a unit already starting is waited for the same way).
    for (let waited = 0; ; waited += pollMs) {
      const now = await unit();
      const by = await owner();
      if (by !== null && now.active && by === now.pid) return { ok: true, started };
      if (by !== null && by !== now.pid) return { ok: false, error: REAL_SESSION_ERROR };
      if (!now.active) return { ok: false, error: `the virtual screen stopped while starting (journalctl --user -u ${VIRTUAL_UNIT})` };
      if (waited >= waitMs) return { ok: false, error: `the virtual screen did not come up within ${Math.round(waitMs / 1000)} s; try again in a moment (journalctl --user -u ${VIRTUAL_UNIT})` };
      await sleep(pollMs);
    }
  };

  return {
    ensure() {
      pending ??= start()
        .catch((e: unknown) => ({ ok: false as const, error: `the virtual screen: ${(e as Error).message ?? e}` }))
        .finally(() => {
          pending = undefined;
        });
      return pending;
    },
  };
}

const lastLine = (out: string): string => out.trim().split("\n").filter(Boolean).pop()?.trim().slice(0, 200) ?? "";

const spawnRun: VirtualRun = async (argv) => {
  try {
    const p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => p.kill(), RUN_TIMEOUT_MS);
    try {
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      const code = await p.exited;
      return { code: p.signalCode ? null : code, out: err ? `${out}\n${err}` : out };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { code: null, out: "" };
  }
};
