import { describe, expect, test } from "bun:test";
import { NO_SCREEN_LOCK, type RunCommand, isGraphical, linuxScreenLock, parseProps, screenLockFor, sessionsOf } from "./screen-lock.ts";

// loginctl scripted: two sessions of uid 1000 (an ssh login and the desktop), one of another user.
function loginctl(o: { locked?: boolean; unlockWorks?: boolean; failList?: boolean } = {}) {
  const calls: string[] = [];
  let locked = o.locked ?? true;
  const run: RunCommand = async (argv) => {
    calls.push(argv.slice(1).join(" "));
    const [, verb, id] = argv;
    if (verb === "list-sessions") {
      if (o.failList) return { code: null, out: "" };
      return { code: 0, out: "     7 1000 eric -     pts/0 active no -\n     2 1000 eric seat0 tty2  active no -\n    c1  120 gdm  seat0 tty1  online no -\n" };
    }
    if (verb === "show-session") {
      const props = id === "2" ? { Type: "wayland", Class: "user", State: "active", Remote: "no", LockedHint: locked ? "yes" : "no", Name: "eric" } : { Type: "tty", Class: "user", State: "active", Remote: "yes", LockedHint: "no", Name: "eric" };
      return { code: 0, out: Object.entries(props).map(([k, v]) => `${k}=${v}`).join("\n") + "\n" };
    }
    if (verb === "unlock-session") {
      if (o.unlockWorks !== false) locked = false;
      return { code: 0, out: "" };
    }
    if (verb === "lock-session") {
      locked = true;
      return { code: 0, out: "" };
    }
    return { code: 1, out: "" };
  };
  return { run, calls, isLocked: () => locked };
}
const fast = { uid: 1000, waitMs: 100, pollMs: 10, settleMs: 0, sleep: (ms: number) => Bun.sleep(ms) };

describe("the screen lock over loginctl", () => {
  test("parsing", () => {
    expect(sessionsOf("  7 1000 eric - pts/0\n  2 1000 eric seat0 tty2\n c1 120 gdm seat0 tty1\n\n", 1000)).toEqual(["7", "2"]);
    expect(parseProps("Type=wayland\nLockedHint=yes\nName=a=b\n")).toEqual({ Type: "wayland", LockedHint: "yes", Name: "a=b" });
    expect(isGraphical({ Type: "x11", Class: "user", State: "online", Remote: "no" })).toBe(true);
    expect(isGraphical({ Type: "wayland", Class: "greeter", State: "active", Remote: "no" })).toBe(false);
    expect(isGraphical({ Type: "wayland", Class: "user", State: "closing", Remote: "no" })).toBe(false);
    expect(isGraphical({ Type: "tty", Class: "user", State: "active", Remote: "yes" })).toBe(false);
  });

  test("finds this user's graphical session and reads its lock", async () => {
    const l = loginctl({ locked: true });
    const screen = linuxScreenLock({ ...fast, run: l.run });
    expect(await screen.state()).toEqual({ locked: true, type: "wayland" });
    expect(l.calls).not.toContain(expect.stringContaining("show-session c1"));
  });

  test("unlocks and waits for the hint, then locks the same session", async () => {
    const l = loginctl({ locked: true });
    const screen = linuxScreenLock({ ...fast, run: l.run });
    expect(await screen.unlock()).toBe(true);
    expect(l.calls).toContain("unlock-session 2");
    expect(l.isLocked()).toBe(false);
    await screen.lock();
    expect(l.calls.at(-1)).toBe("lock-session 2");
    expect(l.isLocked()).toBe(true);
  });

  test("an unlock the session never confirms is a failure", async () => {
    const l = loginctl({ locked: true, unlockWorks: false });
    expect(await linuxScreenLock({ ...fast, run: l.run }).unlock()).toBe(false);
  });

  test("no session, no loginctl: unknown, and nothing throws", async () => {
    const l = loginctl({ failList: true });
    const screen = linuxScreenLock({ ...fast, run: l.run });
    expect(await screen.state()).toBeNull();
    expect(await screen.unlock()).toBe(false);
    await screen.lock();
    const other = linuxScreenLock({ ...fast, uid: 4242, run: loginctl().run });
    expect(await other.state()).toBeNull();
    const broken = linuxScreenLock({ ...fast, run: async () => { throw new Error("boom"); } });
    expect(await broken.state()).toBeNull();
    expect(await broken.unlock()).toBe(false);
  });

  test("other systems have no lock to read", async () => {
    expect(screenLockFor("darwin")).toBe(NO_SCREEN_LOCK);
    expect(NO_SCREEN_LOCK.canLock).toBe(false);
    expect(screenLockFor("linux").canLock).toBe(true);
    expect(await NO_SCREEN_LOCK.state()).toBeNull();
  });
});
