/**
 * The host's screen lock (docs/desktop.md#a-locked-screen): whether the screen is locked, and, when
 * `SPACE_DESKTOP_UNLOCK` is on, unlocking it for a session and locking it again after.
 *
 * On Linux through `loginctl`, as the same user (logind lets a user unlock and lock their own session,
 * no root): the user's graphical session is found by listing this uid's sessions, never by
 * `XDG_SESSION_ID`, which a `systemd --user` service does not have. GNOME follows logind's
 * Lock/Unlock signals and reports its shield back as `LockedHint`. Other systems have no lock to read
 * yet: `state()` answers null and the rest does nothing.
 *
 * Every call is bounded by a short timeout and never throws: a lock that cannot be read is unknown.
 */

/** The display server of a person's own session at the machine. */
export type SeatType = "wayland" | "x11";

export type ScreenLock = {
  /** null: unknown (no graphical session found, another system, loginctl missing or slow). `type`: that session's display server, where it is known. */
  state(): Promise<{ locked: boolean; type?: SeatType } | null>;
  /** Unlock and wait until the session says it is unlocked; false when it did not within a few seconds. */
  unlock(): Promise<boolean>;
  lock(): Promise<void>;
  /** Whether `lock()` locks anything here: false where there is no lock to drive (macOS, Windows). */
  canLock: boolean;
};

/** One command's exit code and stdout; null code = it could not run or timed out. */
export type RunCommand = (argv: string[]) => Promise<{ code: number | null; out: string }>;

export const NO_SCREEN_LOCK: ScreenLock = {
  state: async () => null,
  unlock: async () => false,
  lock: async () => {},
  canLock: false,
};

const RUN_TIMEOUT_MS = 3000;
const UNLOCK_WAIT_MS = 5000;
const POLL_MS = 250;
/** After the shield is down GNOME still needs a moment before the portal answers as unlocked. */
const SETTLE_MS = 300;

export function screenLockFor(platform: string = process.platform): ScreenLock {
  return platform === "linux" ? linuxScreenLock() : NO_SCREEN_LOCK;
}

export type LinuxScreenLockOptions = {
  run?: RunCommand;
  uid?: number;
  waitMs?: number;
  pollMs?: number;
  settleMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

export function linuxScreenLock(o: LinuxScreenLockOptions = {}): ScreenLock {
  const run = o.run ?? spawnRun;
  const uid = o.uid ?? process.getuid?.() ?? -1;
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  // The session last found: `lock()` uses it first, so at shutdown its loginctl starts before any await.
  let known: string | undefined;

  const show = async (id: string): Promise<Record<string, string> | undefined> => {
    const r = await run(["loginctl", "show-session", id, "-p", "Type", "-p", "Class", "-p", "State", "-p", "Remote", "-p", "LockedHint", "-p", "Name"]);
    if (r.code !== 0) return undefined;
    return parseProps(r.out);
  };

  const find = async (): Promise<{ id: string; props: Record<string, string> } | undefined> => {
    const r = await run(["loginctl", "list-sessions", "--no-legend"]);
    if (r.code !== 0) return undefined;
    const ids = sessionsOf(r.out, uid);
    // The one already known first: the same answer with one call fewer.
    if (known && ids.includes(known)) ids.unshift(...ids.splice(ids.indexOf(known), 1));
    for (const id of ids) {
      const props = await show(id);
      if (props && isGraphical(props)) {
        known = id;
        return { id, props };
      }
    }
    known = undefined;
    return undefined;
  };

  return {
    canLock: true,
    async state() {
      try {
        const s = await find();
        if (!s || !("LockedHint" in s.props)) return null;
        return { locked: s.props.LockedHint === "yes", type: s.props.Type === "x11" ? "x11" : "wayland" };
      } catch {
        return null;
      }
    },
    async unlock() {
      try {
        const s = await find();
        if (!s) return false;
        if (s.props.LockedHint === "no") return true;
        const r = await run(["loginctl", "unlock-session", s.id]);
        if (r.code !== 0) return false;
        const waitMs = o.waitMs ?? UNLOCK_WAIT_MS;
        const pollMs = o.pollMs ?? POLL_MS;
        for (let waited = 0; waited <= waitMs; waited += pollMs) {
          const p = await show(s.id);
          if (p?.LockedHint === "no") {
            await sleep(o.settleMs ?? SETTLE_MS);
            return true;
          }
          await sleep(pollMs);
        }
        return false;
      } catch {
        return false;
      }
    },
    async lock() {
      try {
        const id = known ?? (await find())?.id;
        if (id) await run(["loginctl", "lock-session", id]);
      } catch {
        /* nothing to lock */
      }
    },
  };
}

/** The session ids of one uid from `loginctl list-sessions --no-legend` (SESSION UID USER [SEAT TTY STATE …]). */
export function sessionsOf(out: string, uid: number): string[] {
  const ids: string[] = [];
  for (const line of out.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length >= 2 && f[0] && Number(f[1]) === uid) ids.push(f[0]);
  }
  return ids;
}

export function parseProps(out: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) props[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return props;
}

/** A person's own seat session: not a greeter, not ssh, a display server, and not closing. */
export function isGraphical(p: Record<string, string>): boolean {
  return p.Class === "user" && p.Remote === "no" && (p.Type === "wayland" || p.Type === "x11") && (p.State === "active" || p.State === "online");
}

const spawnRun: RunCommand = async (argv) => {
  try {
    const p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => p.kill(), RUN_TIMEOUT_MS);
    try {
      const out = await new Response(p.stdout).text();
      const code = await p.exited;
      return { code: p.signalCode ? null : code, out };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { code: null, out: "" };
  }
};
