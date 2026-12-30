import { type Gate, gate } from "./gate.ts";

/**
 * How the page stands with its Space, from what follows it (live-stream.ts) and reads it: whether
 * anything it wants is not to be had now, and which leg of the way is down where that can be known
 * (docs/unified-shell.md#connection). The way is this device, then the Space, then the machine the
 * Space passes a request on to (`/api/peers/<name>/…`).
 */

/** The leg that is down; `unknown` when what failed does not say. `signin`: none is, an access layer wants a sign-in. `host`: none is, the Space does not know the name the page was opened under. */
export type Trouble = { leg: "device" | "space" | "unknown" | "signin" | "host" } | { leg: "machine"; name: string };

/** One thing the page wants of the Space: a stream it follows, a list it reads again and again. */
export type Wanted = {
  /** It came, or something of it did. */
  up: () => void;
  /** It did not. `answer`: the status the Space itself answered with; a tunnel's error page, a network that failed and silence are none. */
  down: (answer?: number) => void;
  /** It is not wanted any more. */
  leave: () => void;
};

/** The Space says it could not reach the machine it passed the request on to. */
const gateway = (answer: number | undefined) => answer === 502 || answer === 503 || answer === 504;

/** The Space answers, but not for the name in the page's address (docs/auth.md#host-names). */
const UNKNOWN_HOST = 421;

const machineOf = (path: string): string | null => {
  const m = /^\/api\/peers\/([^/?]+)\//.exec(path);
  return m ? decodeURIComponent(m[1]!) : null;
};

export class Connection {
  private readonly troubles = new Map<Wanted, { machine: string | null; since: number; answer: number | undefined }>();
  private readonly listeners = new Set<(t: Trouble | null) => void>();
  private readonly backers = new Set<() => void>();
  /** When the Space itself was last heard, over any path. */
  private heardAt = 0;
  private told = "null";

  constructor(private readonly gate: Pick<Gate, "shut" | "watch">) {
    gate.watch((shut) => {
      // What had no answer had none for want of a sign-in, or fails again at once.
      if (!shut) for (const [wanted, x] of this.troubles) if (x.answer === undefined || x.answer === 401) this.troubles.delete(wanted);
      this.tell();
      if (!shut) for (const on of [...this.backers]) on();
    });
  }

  /** Something is wanted at `path`; nothing is said of it before it fails. */
  wants(path: string): Wanted {
    const machine = machineOf(path);
    const wanted: Wanted = {
      up: () => {
        this.heardAt = Date.now();
        if (!this.troubles.delete(wanted)) return;
        this.tell();
        for (const on of [...this.backers]) on();
      },
      down: (answer) => {
        if (answer !== undefined) this.heardAt = Date.now();
        this.troubles.set(wanted, { machine, answer, since: this.troubles.get(wanted)?.since ?? Date.now() });
        this.tell();
      },
      leave: () => {
        this.troubles.delete(wanted);
        this.tell();
      },
    };
    return wanted;
  }

  trouble(): Trouble | null {
    // The Space's own card is over the page and says it.
    if (this.gate.shut) return this.gate.shut === "page" ? { leg: "signin" } : null;
    const all = [...this.troubles.values()];
    if (!all.length) return null;
    if (all.some((x) => !x.machine && x.answer === UNKNOWN_HOST)) return { leg: "host" };
    // Only once something fails: a Space on this very device answers without a network.
    if (typeof navigator !== "undefined" && navigator.onLine === false && all.some((x) => x.answer === undefined)) return { leg: "device" };
    if (all.some((x) => !x.machine && x.answer === undefined)) return { leg: "space" };
    const away = all.find((x) => x.machine && (gateway(x.answer) || (x.answer === undefined && this.heardAt > x.since)));
    return away?.machine ? { leg: "machine", name: away.machine } : { leg: "unknown" };
  }

  /** Calls `on` with each change, and now when there is trouble. Returns what ends it. */
  watch(on: (t: Trouble | null) => void): () => void {
    this.listeners.add(on);
    const now = this.trouble();
    if (now) on(now);
    return () => void this.listeners.delete(on);
  }

  /** Calls `on` each time something that had failed comes again: what else waits need not wait longer. */
  onBack(on: () => void): () => void {
    this.backers.add(on);
    return () => void this.backers.delete(on);
  }

  private tell(): void {
    const now = this.trouble();
    const said = JSON.stringify(now);
    if (said === this.told) return;
    this.told = said;
    for (const on of this.listeners) on(now);
  }
}

/** This page's. */
export const connection = new Connection(gate);

/** Trouble shorter than this is not worth a word; one that is told stays long enough to be read, and goes once it has held for a moment. */
const SAY_AFTER_MS = 5_000;
const SAY_FOR_MS = 2_000;
const WELL_AFTER_MS = 1_000;

/**
 * Say trouble calmly: `say` hears it once it lasted, and null once it is over. A moment in which all
 * is well does not start the count again, so a connection that comes and goes is told. While the page
 * is hidden nobody waits, and a phone fails what it had suspended: the count begins as the page is shown.
 * What does not pass by itself, a sign-in that is wanted or a name the Space does not know, is said at once.
 */
export function calmly(from: Pick<Connection, "watch">, say: (t: Trouble | null) => void): () => void {
  let now: Trouble | null = null;
  let saidAt: number | null = null;
  let toSay: ReturnType<typeof setTimeout> | undefined;
  let toEnd: ReturnType<typeof setTimeout> | undefined;
  /** It lasted, but all is well just now: said if that does not hold. */
  let owed = false;
  const tell = () => {
    owed = false;
    saidAt ??= Date.now();
    say(now);
  };
  const wait = () => {
    clearTimeout(toSay);
    const due = Date.now() + SAY_AFTER_MS;
    toSay = setTimeout(() => {
      // Nobody looks, or it is far too late: the page was suspended meanwhile.
      if (document.hidden || Date.now() - due > WELL_AFTER_MS) return wait();
      toSay = undefined;
      if (toEnd === undefined) tell();
      else owed = true;
    }, SAY_AFTER_MS);
  };
  const over = () => {
    toEnd = undefined;
    clearTimeout(toSay);
    toSay = undefined;
    owed = false;
    if (saidAt === null) return;
    saidAt = null;
    say(null);
  };
  const unwatch = from.watch((t) => {
    now = t ?? now;
    if (!t) {
      if (toSay === undefined && saidAt === null && !owed) return;
      toEnd ??= setTimeout(over, Math.max(WELL_AFTER_MS, saidAt === null ? 0 : saidAt + SAY_FOR_MS - Date.now()));
      return;
    }
    clearTimeout(toEnd);
    toEnd = undefined;
    const stays = t.leg === "signin" || t.leg === "host";
    if (stays) clearTimeout(toSay), (toSay = undefined);
    if (saidAt !== null || owed || stays) tell();
    else if (toSay === undefined) wait();
  });
  const shown = () => toSay !== undefined && !document.hidden && wait();
  document.addEventListener("visibilitychange", shown);
  return () => {
    unwatch();
    clearTimeout(toSay);
    clearTimeout(toEnd);
    document.removeEventListener("visibilitychange", shown);
  };
}
