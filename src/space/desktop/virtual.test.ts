import { describe, expect, test } from "bun:test";
import { type LinuxProbeAnswer, linuxProbe } from "./helper.ts";
import { REAL_SESSION_ERROR, VIRTUAL_UNIT, type VirtualRun, seatEnv, virtualScreen } from "./virtual.ts";

// systemctl, busctl and systemd-run scripted: the unit's state, who owns Mutter's name, and what a start does.
function systemd(o: { active?: boolean; pid?: number; owner?: number | null; startCode?: number; startOut?: string; ownsAfterPolls?: number; dies?: boolean } = {}) {
  const calls: string[] = [];
  let active = o.active ?? false;
  let pid = active ? (o.pid ?? 4242) : 0;
  let owner: number | null = o.owner === undefined ? (active ? pid : null) : o.owner;
  let polls = 0;
  let starting = false;
  const run: VirtualRun = async (argv) => {
    calls.push(argv.join(" "));
    const [cmd] = argv;
    if (cmd === "systemctl" && argv.includes("show")) {
      if (starting) {
        polls++;
        if (o.dies && polls > 1) active = false;
        else if (polls >= (o.ownsAfterPolls ?? 2)) owner = pid;
      }
      return { code: 0, out: `ActiveState=${active ? "active" : "inactive"}\nMainPID=${active ? pid : 0}\n` };
    }
    if (cmd === "busctl") return owner === null ? { code: 1, out: "Call failed: The connection does not exist" } : { code: 0, out: `u ${owner}\n` };
    if (cmd === "systemd-run") {
      if (o.startCode) return { code: o.startCode, out: o.startOut ?? "" };
      active = true;
      pid = 5151;
      starting = true;
      return { code: 0, out: `Running as unit: ${VIRTUAL_UNIT}; invocation ID: 1\n` };
    }
    return { code: 0, out: "" };
  };
  return { run, calls, started: () => calls.filter((c) => c.startsWith("systemd-run")) };
}
const SIZE = { width: 1920, height: 1080 };
const fast = { size: SIZE, waitMs: 100, pollMs: 10, xwayland: true, sleep: (ms: number) => Bun.sleep(ms) };

describe("the display of the person logged in", () => {
  const env = (out: string, code = 0): VirtualRun => async () => ({ code, out });

  test("comes from the user's systemd over the Server's own environment, which may predate the login", async () => {
    const r = await seatEnv("x11", { PATH: "/bin", DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }, env("HOME=/home/eric\nDISPLAY=:1\nXAUTHORITY=/run/user/1000/gdm/Xauthority\nXDG_SESSION_TYPE=x11\n"));
    expect(r).toEqual({ PATH: "/bin", DISPLAY: ":1", XAUTHORITY: "/run/user/1000/gdm/Xauthority", XDG_SESSION_TYPE: "x11" });
    const w = await seatEnv("wayland", { PATH: "/bin" }, env("DISPLAY=:0\nWAYLAND_DISPLAY=wayland-0\n"));
    expect(w).toEqual({ PATH: "/bin", DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland" });
  });

  test("without an answer the Server's own stands", async () => {
    expect(await seatEnv("x11", { DISPLAY: ":0" }, env("", 1))).toEqual({ DISPLAY: ":0", XDG_SESSION_TYPE: "x11" });
  });
});

describe("the virtual screen", () => {
  test("a unit already up and owning Mutter's name is reused, nothing started", async () => {
    const s = systemd({ active: true });
    expect(await virtualScreen({ ...fast, run: s.run }).ensure()).toEqual({ ok: true, started: false });
    expect(s.started()).toEqual([]);
  });

  test("no unit: one is started as this user, and ensure waits for the shell to own the name", async () => {
    const s = systemd({ ownsAfterPolls: 3 });
    expect(await virtualScreen({ ...fast, size: { width: 2560, height: 1440 }, run: s.run }).ensure()).toEqual({ ok: true, started: true });
    expect(s.started()).toEqual([
      `systemd-run --user --unit=${VIRTUAL_UNIT} --collect --description=ai-space virtual desktop (headless GNOME Shell) -p Environment=XDG_SESSION_TYPE=wayland /usr/bin/gnome-shell --headless --virtual-monitor 2560x1440 --wayland-display wayland-ai-space`,
    ]);
  });

  test("without Xwayland the shell runs without X11", async () => {
    const s = systemd();
    await virtualScreen({ ...fast, xwayland: false, run: s.run }).ensure();
    expect(s.started()[0]).toEndWith("--wayland-display wayland-ai-space --no-x11");
  });

  test("two sessions opening at once share one start", async () => {
    const s = systemd({ ownsAfterPolls: 3 });
    const v = virtualScreen({ ...fast, run: s.run });
    const [a, b] = await Promise.all([v.ensure(), v.ensure()]);
    expect(a).toEqual({ ok: true, started: true });
    expect(b).toBe(a);
    expect(s.started()).toHaveLength(1);
  });

  test("a person's own GNOME session owns the name: refused, no second shell", async () => {
    const s = systemd({ owner: 1234 });
    const r = await virtualScreen({ ...fast, run: s.run }).ensure();
    expect(r).toEqual({ ok: false, error: REAL_SESSION_ERROR });
    expect(REAL_SESSION_ERROR).toContain("SPACE_DESKTOP_VIRTUAL");
    expect(s.started()).toEqual([]);
    // Our unit up, but the name is someone else's: refused all the same.
    const both = systemd({ active: true, pid: 4242, owner: 1234 });
    expect(await virtualScreen({ ...fast, run: both.run }).ensure()).toEqual({ ok: false, error: REAL_SESSION_ERROR });
  });

  test("a start that fails says why; one that never comes up times out; one that dies says so", async () => {
    const bad = systemd({ startCode: 1, startOut: "Failed to start transient service unit: Unit ai-space-virtual-desktop.service already exists." });
    const r = await virtualScreen({ ...fast, run: bad.run }).ensure();
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain("already exists");
    const slow = systemd({ ownsAfterPolls: 1_000_000 });
    const t = await virtualScreen({ ...fast, run: slow.run }).ensure();
    expect(!t.ok && t.error).toContain("did not come up");
    const dies = systemd({ dies: true, ownsAfterPolls: 1_000_000 });
    const d = await virtualScreen({ ...fast, run: dies.run }).ensure();
    expect(!d.ok && d.error).toContain("stopped while starting");
    // A later session tries again.
    expect(await virtualScreen({ ...fast, run: systemd({ active: true }).run }).ensure()).toEqual({ ok: true, started: false });
  });

  test("a runner that throws is a failure, never an exception", async () => {
    const r = await virtualScreen({ ...fast, run: async () => { throw new Error("boom"); } }).ensure();
    expect(r).toEqual({ ok: false, error: "the virtual screen: boom" });
  });
});

describe("the Linux probe", () => {
  const ALL = ["pipewiresrc", "ximagesrc", "videoconvert", "videoscale", "identity", "valve", "jpegenc", "appsink", "x264enc"];
  const answer = (o: Partial<LinuxProbeAnswer> & { without?: string[] } = {}): LinuxProbeAnswer => ({
    gi: true,
    elements: Object.fromEntries(ALL.filter((n) => !o.without?.includes(n)).map((n) => [n, true])),
    portal: o.portal ?? false,
    display: o.display ?? false,
  });

  test("virtual: no portal needed; GNOME Shell, systemd-run and pipewiresrc are", () => {
    expect(linuxProbe(answer(), { gnomeShell: true, systemdRun: true })).toEqual({ capture: true, source: "virtual", encoder: "x264enc", missing: [] });
    expect(linuxProbe(answer({ without: ["pipewiresrc"] }), { gnomeShell: false, systemdRun: false })).toEqual({
      capture: false,
      missing: ["pipewiresrc (gstreamer1.0-pipewire)", "/usr/bin/gnome-shell for the virtual screen (gnome-shell)", "systemd-run, which starts the virtual screen (systemd)"],
    });
  });

  test("without virtual, as before: the portal, else X11, else why", () => {
    expect(linuxProbe(answer({ portal: true }))).toMatchObject({ capture: true, source: "portal" });
    expect(linuxProbe(answer({ display: true }))).toMatchObject({ capture: true, source: "x11" });
    expect(linuxProbe(answer()).missing[0]).toContain("no xdg-desktop-portal");
    expect(linuxProbe({ ...answer({ portal: true }), gi: false }).capture).toBe(false);
  });
});
