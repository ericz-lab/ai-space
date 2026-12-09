import { useEffect, useState } from "react";
import { developerBase } from "../develop-api.ts";
import { type SessionReport, decodeReport, readEvent, reportKey } from "../develop-composer-rules.ts";
import { followRun } from "../run-follow.ts";

/**
 * What a session's runs reported that the composer shows (docs/develop.md#composer): the runtime's
 * slash commands and skills, and the context report for the ring. Read from the newest run's own
 * events (a run that ended is replayed while the Space keeps it, 10 minutes), and kept in
 * `localStorage` per session so a reload, or a run the Space no longer holds, still shows the
 * last report. Nothing here is estimated: an event that says nothing leaves the report as it was.
 */
export function useSessionReport(session: number, runId: string | null): SessionReport {
  const [report, setReport] = useState<SessionReport>(() => load(session));
  useEffect(() => setReport(load(session)), [session]);
  useEffect(() => {
    if (!runId) return;
    const ctrl = new AbortController();
    let current = load(session);
    followRun(
      developerBase,
      runId,
      (ev) => {
        const next = readEvent(current, ev);
        if (next === current) return;
        current = next;
        save(session, next);
        if (!ctrl.signal.aborted) setReport(next);
      },
      ctrl.signal,
    ).catch(() => {});
    return () => ctrl.abort();
  }, [session, runId]);
  return report;
}

function load(session: number): SessionReport {
  try {
    return decodeReport(localStorage.getItem(reportKey(session)));
  } catch {
    return { commands: null };
  }
}

function save(session: number, r: SessionReport): void {
  try {
    localStorage.setItem(reportKey(session), JSON.stringify(r));
  } catch {
    // A full or refused storage keeps the report for this page only.
  }
}
