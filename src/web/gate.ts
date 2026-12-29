import { fieldsOrNull } from "../space/decode.ts";

/**
 * Whether this browser is still let in (docs/auth.md#a-sign-in-that-expired). The Space's own
 * sign-in says so with a 401. An access layer in front of it (Cloudflare Access) sends an expired
 * session to its login on another site, which a `fetch` cannot follow: to the page that looks like a
 * network that failed. So once something fails the page asks for a route that is always open and
 * never redirects, without following a redirect, as the clients do (`SpaceCheck.swift`, `check.ts`).
 */

/** Who wants a sign-in: the Space, whose card opens over the page (`Auth.tsx`), or a layer before it, whose login is a page of its own. */
export type Shut = "card" | "page";

const QUESTION = "/api/auth/session";
const ANSWER_MS = 10_000;
/** The least time between two looks: what fails fails in bursts, and is tried again by itself. */
const LOOK_MS = 3_000;
/** The same while shut, when each request that is held back asks: somebody may have signed in in another tab. */
const SHUT_LOOK_MS = 30_000;

/** What the answer to the look says; null when it lets the page in, or is no word on it. */
export async function shutBy(r: Response): Promise<Shut | null> {
  // The Space answers this route to anyone, so a refusal is a layer's too.
  if (r.type === "opaqueredirect" || (r.status >= 300 && r.status < 400) || r.status === 401 || r.status === 403) return "page";
  const said = fieldsOrNull(await r.json().catch(() => null));
  return said?.mode === "builtin" && said.signedIn === false ? "card" : null;
}

export class Gate {
  shut: Shut | null = null;
  private lookedAt = 0;
  private looking: Promise<void> | null = null;
  /** Raised by a sign-in: a look from before it knows nothing of it. */
  private turn = 0;
  private readonly listeners = new Set<(shut: Shut | null) => void>();

  /** Ask who is in the way; not again right after the last time, unless `now`. */
  look(now = false): Promise<void> {
    if (this.looking) return this.looking;
    if (!now && Date.now() - this.lookedAt < (this.shut ? SHUT_LOOK_MS : LOOK_MS)) return Promise.resolve();
    const { turn } = this;
    this.lookedAt = Date.now();
    this.looking = fetch(QUESTION, { redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(ANSWER_MS) })
      // Nobody answered: an outage, not a sign-in.
      .then(shutBy, () => null)
      .then((shut) => {
        this.looking = null;
        if (turn === this.turn) this.become(shut);
      });
    return this.looking;
  }

  /** The person signed in on the card. */
  opened(): void {
    this.turn++;
    this.looking = null;
    this.become(null);
  }

  /** The page is shown again: whatever fails next asks at once. */
  shown(): void {
    this.lookedAt = 0;
  }

  /** Calls `on` with each change. Returns what ends it. */
  watch(on: (shut: Shut | null) => void): () => void {
    this.listeners.add(on);
    return () => void this.listeners.delete(on);
  }

  private become(shut: Shut | null): void {
    if (shut === this.shut) return;
    this.shut = shut;
    for (const on of [...this.listeners]) on(shut);
  }
}

/** This page's. */
export const gate = new Gate();

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** A route of this Space that needs a sign-in. */
function wantsIn(input: RequestInfo | URL): boolean {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
  return url.origin === location.origin && url.pathname.startsWith("/api/") && !url.pathname.startsWith("/api/auth/");
}

/**
 * `fetch` that knows of the gate: what fails or is refused for want of a sign-in is a reason to look.
 * While it is shut nothing goes out, whatever goes on asking: each request fails as it would have,
 * and only the look is sent now and then.
 */
export function gated(send: Fetch, at: Gate = gate): Fetch {
  return async (input, init) => {
    if (!wantsIn(input)) return send(input, init);
    if (at.shut) {
      await at.look();
      if (at.shut) throw new TypeError("signed out");
    }
    let r: Response;
    try {
      r = await send(input, init);
    } catch (e) {
      if (e instanceof TypeError) void at.look();
      throw e;
    }
    // Known before the answer is read, so that what follows it waits for the sign-in and does not end. A peer's own 401 leaves the gate open.
    if (r.status === 401 && fieldsOrNull(await r.clone().json().catch(() => null))?.auth) await at.look(true);
    return r;
  };
}

/** The part of the address the login never sees: it is put back when the page comes again without it. */
const PLACE = "space.place";
const tab = (): Storage | null => {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
};

/** Sign in at the layer before the Space: the same address again, which it answers with its login, and then with the page. */
export function signInAgain(): void {
  try {
    if (location.hash) tab()?.setItem(PLACE, location.hash);
  } catch {
    /* no room: the browser may keep it itself */
  }
  location.reload();
}

/** Before the page reads its address. */
export function backInPlace(): void {
  const place = tab()?.getItem(PLACE);
  if (!place) return;
  tab()?.removeItem(PLACE);
  if (!location.hash) history.replaceState(history.state, "", location.pathname + location.search + place);
}
