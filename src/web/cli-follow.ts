import { useEffect, useRef, useState } from "react";
import { getJson } from "./api.ts";
import { pollWhileVisible } from "./poll.ts";

/** What the Server does with agent CLIs for a person here, each followed to its end: sign-ins (CliSignIn.tsx) and installs (CliInstall.tsx). */

const POLL_MS = 1500;
type Step = { kind: string; state: string };
const running = (s: Step) => s.state !== "done" && s.state !== "failed";

/** Why the last request did not go through, and which CLI it was about. */
export type StepError = { kind: string; error: string };

/** What the page follows after reading the Server's: those that run and those it followed, less what is done. */
export function followed<S extends Step>(mine: S[], read: S[]): { steps: S[]; done: S[] } {
  const known = new Set(mine.map((s) => s.kind));
  const of = read.filter((s) => running(s) || known.has(s.kind));
  return { steps: of.filter((s) => s.state !== "done"), done: of.filter((s) => s.state === "done") };
}

export type Followed<S extends Step> = {
  /** Each one that runs or has just failed: several CLIs may be under way at the same time. */
  steps: S[];
  failed: StepError | null;
  /** Put the one of that kind in place: what a request answered, another state, or null when it is given up. */
  set: (kind: string, change: S | null | ((now: S) => S)) => void;
  /** Make a request; its failure becomes `failed`. */
  ask: (kind: string, what: () => Promise<unknown>) => Promise<void>;
};

/** `list` names the steps in what `path` answers. `onDone` runs once for each that ended well, with its kind. */
export function useFollowed<S extends Step>(path: string, list: string, onDone: (kind: string) => void): Followed<S> {
  const [steps, setSteps] = useState<S[]>([]);
  const [failed, setFailed] = useState<StepError | null>(null);
  const done = useRef(onDone);
  done.current = onDone;
  // What is followed, as of now: two answers may come in one after the other.
  const mine = useRef<S[]>([]);
  const gone = useRef(false);
  // An answer read before the last change says nothing of it.
  const turn = useRef(0);
  const put = (next: S[]) => {
    mine.current = next;
    if (!gone.current) setSteps(next);
  };
  const set: Followed<S>["set"] = (kind, change) => {
    const now = mine.current.find((s) => s.kind === kind);
    if (typeof change === "function") {
      if (now) put(mine.current.map((s) => (s === now ? change(now) : s)));
      return;
    }
    const others = mine.current.filter((s) => s !== now);
    put(change && change.state !== "done" ? [...others, change] : others);
    if (change?.state === "done" && !gone.current) done.current(kind);
  };
  const read = async () => {
    const at = turn.current;
    const a = await getJson<Record<string, S[]>>(path).catch(() => null);
    if (!a || gone.current || at !== turn.current) return;
    const next = followed(mine.current, a[list] ?? []);
    put(next.steps);
    for (const s of next.done) done.current(s.kind);
  };
  const ask = async (kind: string, what: () => Promise<unknown>) => {
    turn.current++;
    setFailed(null);
    try {
      await what();
    } catch (e) {
      setFailed({ kind, error: (e as Error).message });
    } finally {
      turn.current++;
    }
  };
  // One that was begun before the page was loaded again goes on.
  useEffect(() => {
    gone.current = false;
    void read();
    return () => void (gone.current = true);
  }, []);
  const active = steps.some(running);
  useEffect(() => (active ? pollWhileVisible(() => void read(), POLL_MS) : undefined), [active]);
  return { steps, failed, set, ask };
}
