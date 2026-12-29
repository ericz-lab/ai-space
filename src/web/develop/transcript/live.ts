import { NO_RUNTIME } from "../../../space/agents/turn.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadDevelopTranscript, loadTranscript, type SessionView } from "../develop-api.ts";
import { buildTurns, messagesToEvents, turnsBeforeRun, type DevTurn, type TurnEnd } from "../develop-turns.ts";
import { Refused, keepAsking } from "../../live-stream.ts";
import { type LiveRun, readRun } from "../../run-follow.ts";
import { RUN_SOURCE } from "../../../space/agents/run-source.ts";
import { lenient } from "../../../space/decode.ts";
import type { RunTap } from "../composer/session-report.ts";
import { type RunCopy, copyOf, keepCopy, leaveCopy, newCopy, playRun, readEarlier, takeCopy } from "./run-copy.ts";

/**
 * The Develop page's transcript as the shell holds it (docs/develop.md#transcript): the session's
 * history (its Claude Code transcript lines, else the agent's transcript route), the running turn
 * built from its event stream, and both as turns.
 */

/** A followed run: what `useLiveRun` knows, with the turn it is so far in place of its steps, and the turn it was once it ended. */
export type DevelopRun = Omit<LiveRun, "steps"> & { turn: DevTurn | null; ended: DevTurn | null; /** The stream dropped and is being had again. */ retrying?: boolean; /** What happened before the page came is still being read. */ catching?: boolean; /** The turn's beginning was left out: it is there to be read (`readEarlier`), or on its way. */ earlier?: "there" | "reading"; readEarlier: () => void; /** The run whose end is known here: `ended` is its turn, or null when nobody here saw its end: then `turn` is as far as it came. */ over?: string; /** Follow it again after `error`. */ again: () => void };
type Followed = Omit<DevelopRun, "again" | "readEarlier">;

const endOf = (status: string): Exclude<TurnEnd, "running"> => (status === "done" ? "done" : status === "stopped" || status === "interrupted" ? "interrupted" : "failed");

const NOTHING: Followed = { live: false, message: null, error: "", turn: null, ended: null };
const asCopied = (c: RunCopy): Followed => ({ ...NOTHING, live: true, message: c.message, startedAt: c.startedAt, turn: c.turn.turn(), ...(c.earlier ? { earlier: "there" } : {}) });

/**
 * Follow a run while `active` and it runs on the server, as `useLiveRun` does, building its turn.
 * When it ends, `ended` keeps the turn it was (with the result line's duration, tokens and cost,
 * which a transcript does not record) until another run is followed. `tap` is given its events too,
 * and a run followed with one is kept as far as it was read (run-copy.ts): opened again, it is there at once.
 * `late`: a run that already ended is played from its kept events all the same.
 * `said`: the message of a run this page just started, whose stream is then opened without asking for the run first, and
 * when it was sent: the run began no earlier, and may be over by now where the answer to the message was lost.
 */
export function useDevelopRun(base: string | null, runId: string | null, active: boolean, onEnd?: () => void, tap?: RunTap, late = false, said?: { message: string; at: number }): DevelopRun {
  const [state, setState] = useState<Followed>(() => {
    const copy = base && runId && active && tap ? copyOf(base, runId) : undefined;
    return copy ? asCopied(copy) : NOTHING;
  });
  const endRef = useRef(onEnd);
  endRef.current = onEnd;
  const tapRef = useRef(tap);
  tapRef.current = tap;
  const saidRef = useRef(said);
  saidRef.current = said;
  const shown = useRef(runId);
  shown.current = runId;
  const [tries, setTries] = useState(0);
  /** The run `state` tells of. */
  const of = useRef<string | null>(null);
  /** The last seq of what is drawn of it. */
  const drawn = useRef(0);
  const again = useCallback(() => setTries((n) => n + 1), []);
  /** Reads the beginning of the turn that is followed now. */
  const more = useRef(() => {});
  useEffect(() => {
    if (!base || !runId || !active) {
      setState((s) => ({ ...NOTHING, ended: s.ended, over: s.over }));
      return;
    }
    // The same run followed again (a lost stream): what is on screen stays, and is only replaced by as much of the turn or more.
    const again = of.current === runId;
    if (!again) drawn.current = 0;
    of.current = runId;
    const report = tapRef.current;
    let copy = report && takeCopy(base, runId);
    const had = copy && asCopied(copy);
    setState((s) => (again && s.turn && !s.ended ? { ...s, live: true, error: "", retrying: true } : (had ?? NOTHING)));
    const ctrl = new AbortController();
    let gone = false;
    const retrying = () => !gone && setState((s) => (s.retrying ? s : { ...s, retrying: true }));
    /** How the stream said it ended, for when the Space cannot be asked. */
    let told = "done";
    (async () => {
      const run = saidRef.current && !copy && !again ? { status: "running", message: saidRef.current.message, startedAt: saidRef.current.at } : await keepAsking(base, () => readRun(base, runId, ctrl.signal), { signal: ctrl.signal, onDown: retrying });
      if (gone) return;
      if (run?.status !== "running" && !(late && run)) {
        if (copy) leaveCopy(base, runId, copy, true);
        setState((s) => ({ ...s, live: false, retrying: false, ...(late ? { over: runId } : { turn: null }) }));
        return;
      }
      if (!copy) {
        copy = newCopy(typeof run.message === "string" ? run.message : null, typeof run.startedAt === "number" ? run.startedAt : null);
        if (report) keepCopy(base, runId, copy);
      }
      const mine = copy;
      more.current = () => {
        setState((s) => ({ ...s, earlier: "reading" }));
        readEarlier(base, runId, mine, ctrl.signal).then(
          () => !gone && setState((s) => ({ ...s, turn: mine.turn.turn(), earlier: undefined })),
          () => !gone && setState((s) => ({ ...s, earlier: "there" })),
        );
      };
      const until = Math.max(drawn.current, "lastSeq" in run && typeof run.lastSeq === "number" ? run.lastSeq : 0);
      const now = asCopied(copy);
      setState((s) => ({ ...now, turn: (again && s.turn) || now.turn, catching: until > mine.read.lastSeq }));
      await playRun(base, runId, copy, {
        until,
        whole: drawn.current > 0,
        draw: (turn) => {
          drawn.current = mine.read.lastSeq;
          setState((s) => ({ ...s, turn, catching: false, earlier: mine.earlier && (s.earlier ?? "there") }));
        },
        event: (ev) => {
          if (ev.type === "error" && typeof ev.status === "string") told = ev.status;
          report?.event(ev);
        },
        signal: ctrl.signal,
        onResponse: () => !gone && setState((s) => (s.retrying ? { ...s, retrying: false } : s)),
        onRetry: retrying,
      });
      leaveCopy(base, runId, copy, true);
      report?.whole(runId);
      if (gone) return;
      const over = await readRun(base, runId).catch(() => null);
      const status = typeof over?.status === "string" ? over.status : told;
      const source = lenient(RUN_SOURCE)(over?.source, "source");
      // Another run is followed since: how this one ended is not its state.
      if (shown.current !== runId) return;
      mine.turn.end(endOf(status));
      // A question before the turn (docs/talks.md#the-question), answered yes: the turn itself says the message.
      const ended = over?.runtime === NO_RUNTIME && status === "done" ? null : { ...mine.turn.turn(), run: { id: runId, ...(source ? { source } : {}) } };
      setState((s) => ({ ...s, live: false, ended, over: runId, ...(ended ? {} : { turn: null }) }));
      endRef.current?.();
    })().catch((e) => {
      if (gone || (e as Error).name === "AbortError") return;
      // Nobody has the run any more: it is over, and the transcript tells it. What was seen of it stays in `turn`.
      if (late && e instanceof Refused && e.status === 404) return setState((s) => ({ ...s, live: false, retrying: false, over: runId }));
      setState((s) => ({ ...s, live: false, retrying: false, error: (e as Error).message || String(e) }));
    });
    return () => {
      gone = true;
      ctrl.abort();
      if (copy) leaveCopy(base, runId, copy);
    };
  }, [base, runId, active, tries]);
  return { ...state, again, readEarlier: useCallback(() => more.current(), []) };
}

/**
 * The session's history as events: read when the session opens and again when a turn ends (the
 * same moments the foundation read its messages). A session made as a copy shows the conversation
 * it copies. Null while it is read.
 */
export function useDevelopHistory(session: SessionView | null, running: boolean): unknown[] | null {
  const [events, setEvents] = useState<unknown[] | null>(null);
  const sid = session?.sid ?? session?.forkOf ?? null;
  useEffect(() => {
    setEvents(null);
    if (!session || !sid) return;
    let gone = false;
    (async () => {
      const own = await loadDevelopTranscript(session.id).catch(() => null);
      if (own?.events) return own.events;
      // Another runtime's conversation: the agent's transcript route, in the same shapes, with the marks
      // the develop route keeps by the runtime's turn id (Codex).
      return loadTranscript(sid).then((d) => messagesToEvents(d.messages, own?.marks, own?.cutAfter), () => []);
    })().then((e) => !gone && setEvents(e), () => !gone && setEvents([]));
    return () => {
      gone = true;
    };
  }, [session?.id, sid, running ? "running" : session?.lastActiveAt]);
  return events;
}

/** What the conversation, the waiting strip and the to-do bar draw. */
export type Transcript = {
  /** The turns before the running one; null while the history is read. */
  history: DevTurn[] | null;
  /** The running turn. */
  live: DevTurn | null;
};

/** The history and the running turn as turns. A turn that just ended keeps its result line's figures. */
export function useTranscript(session: SessionView | null, history: unknown[] | null, run: DevelopRun): Transcript {
  const all = useMemo(() => (history ? buildTurns(history, session?.state === "failed" ? "failed" : undefined) : null), [history, session?.state]);
  const live = run.live ? run.turn : null;
  return useMemo(() => {
    if (!all) return { history: null, live };
    if (live) return { history: turnsBeforeRun(all, run.message), live };
    return { history: withResult(all, run.ended), live: null };
  }, [all, live, run.ended, run.message]);
}

/** The newest history turn of the run that just ended takes its duration, tokens and cost. */
function withResult(turns: DevTurn[], ended: DevTurn | null): DevTurn[] {
  if (!ended || (ended.durationMs === undefined && !ended.usage && ended.costUsd === undefined)) return turns;
  const own = ended.person?.trim();
  const at = own ? turns.findLastIndex((t) => t.person?.includes(own)) : turns.length - 1;
  if (at < 0 || at !== turns.length - 1) return turns;
  const t = turns[at]!;
  const merged: DevTurn = { ...t, ...(ended.durationMs !== undefined ? { durationMs: ended.durationMs } : {}), ...(ended.usage ? { usage: ended.usage } : {}), ...(ended.costUsd !== undefined ? { costUsd: ended.costUsd } : {}), ...(t.model || !ended.model ? {} : { model: ended.model }) };
  return [...turns.slice(0, at), merged];
}
