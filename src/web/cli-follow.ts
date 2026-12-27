import { useEffect, useRef, useState } from "react";
import { getJson } from "./api.ts";
import { pollWhileVisible } from "./poll.ts";

/** What the Server does with an agent CLI for a person here, followed to its end: a sign-in (CliSignIn.tsx) or an install (CliInstall.tsx). */

const POLL_MS = 1500;
type Step = { kind: string; state: string };
const running = (s: Step | null) => s !== null && s.state !== "done" && s.state !== "failed";

export type Followed<S extends Step> = {
  now: S | null;
  set: (change: S | null | ((now: S | null) => S | null)) => void;
  /** Why the last request did not go through. */
  error: string;
  /** Make a request; its failure becomes `error`. */
  ask: (what: () => Promise<unknown>) => Promise<void>;
};

/** `list` names the steps in what `path` answers. `onDone` runs once for each that ended well, with its kind. */
export function useFollowed<S extends Step>(path: string, list: string, onDone: (kind: string) => void): Followed<S> {
  const [now, set] = useState<S | null>(null);
  const [error, setError] = useState("");
  const done = useRef(onDone);
  done.current = onDone;
  const kind = now?.kind;
  const active = running(now);
  const read = () => getJson<Record<string, S[]>>(path).then((a) => a[list] ?? []);
  // One that was begun before the page was loaded again goes on.
  useEffect(() => {
    read().then(
      (steps) => set((s) => s ?? steps.find(running) ?? null),
      () => {},
    );
  }, []);
  useEffect(() => {
    if (!active) return;
    let gone = false;
    const look = () =>
      read().then(
        (steps) => {
          if (gone) return;
          const step = steps.find((s) => s.kind === kind) ?? null;
          set(step?.state === "done" ? null : step);
          if (step?.state !== "done") return;
          gone = true;
          done.current(step.kind);
        },
        () => {},
      );
    const stop = pollWhileVisible(look, POLL_MS);
    return () => {
      gone = true;
      stop();
    };
  }, [active, kind]);
  const ask = async (what: () => Promise<unknown>) => {
    setError("");
    try {
      await what();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return { now, set, error, ask };
}
