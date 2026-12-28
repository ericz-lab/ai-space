import { useEffect, useMemo, useRef, useState } from "react";
import { type SessionKey, developerBase } from "../develop-api.ts";
import { type SessionReport, decodeReport, readEvent, reportKey } from "../develop-composer-rules.ts";
import { followRun } from "../../run-follow.ts";
import { TAIL } from "../transcript/run-copy.ts";
import { stored } from "../../storage.ts";

/** What the page passes on of the run it follows for the transcript, so the report opens no second stream. */
export type RunTap = { event: (ev: Record<string, unknown>) => void; whole: (runId: string) => void };

/**
 * What a session's runs reported that the composer shows (docs/develop.md#composer): the runtime's
 * slash commands and skills, and the context report for the ring. Read from the newest run's own
 * events: a running one's as the page follows it (`tap`), a run that ended is replayed while the
 * Space keeps it (10 minutes) unless the page saw it whole. Kept in `localStorage` per session so
 * a reload, or a run the Space no longer holds, still shows the last report. Nothing here is
 * estimated: an event that says nothing leaves the report as it was. `base` is the routes of the
 * agent that answers, the Developer's unless given.
 */
export function useSessionReport(session: SessionKey | null, runId: string | null, running: boolean, base = developerBase): { report: SessionReport; tap: RunTap } {
  const [held, setHeld] = useState(() => ({ session, report: load(session) }));
  let shown = held;
  if (held.session !== session) {
    shown = { session, report: load(session) };
    setHeld(shown);
  }
  const whole = useRef<string | null>(null);
  const tap = useMemo<RunTap>(() => {
    let current = load(session);
    return {
      event: (ev) => {
        const next = session === null ? current : readEvent(current, ev);
        if (session === null || next === current) return;
        current = next;
        save(session, next);
        setHeld((h) => (h.session === session ? { session, report: next } : h));
      },
      whole: (id) => {
        whole.current = id;
      },
    };
  }, [session]);
  useEffect(() => {
    if (session === null || !runId || running || whole.current === runId) return;
    const ctrl = new AbortController();
    // Its newest events say what the report needs, and its commands come with them.
    followRun(base, runId, tap.event, { signal: ctrl.signal, query: () => `&tail=${TAIL}` }).then(() => tap.whole(runId), () => {});
    return () => ctrl.abort();
  }, [session, runId, running, tap, base]);
  return { report: shown.report, tap };
}

function load(session: SessionKey | null): SessionReport {
  return decodeReport(session === null ? null : stored.get(reportKey(session)));
}

function save(session: SessionKey, r: SessionReport): void {
  stored.setJson(reportKey(session), r);
}
