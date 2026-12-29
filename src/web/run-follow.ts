import { useEffect, useRef, useState } from "react";
import { fieldsOrNull } from "../space/decode.ts";
import type { ApprovalScope } from "../space/runtimes/types.ts";
import { peerApi } from "./api.ts";
import { ChatSteps, type ChatStep } from "../space/agents/steps.ts";
import { failureOf, fetchWhole, keepAsking, keepStream } from "./live-stream.ts";
import { type Send, postOf, sendOnce, taken } from "./send-once.ts";

/**
 * Following an agent's run from outside its chat window (docs/panel.md#chat): the run's events
 * as server-sent events (`GET <base>/runs/<id>/events?after=<seq>`, `id:` lines carry the seq,
 * `data:` lines one JSON event, `{"type":"done"}` last), read again after the last seq seen when
 * the connection drops. The chat window reads its streams with the same parser; the Orders page
 * follows the Director's and the delegates' runs with `useLiveRun`.
 */

/**
 * The event stream's lines to events. `lastSeq` outlives a connection, so a reconnect after it
 * skips what was already seen; `reset` starts the next connection's buffer.
 */
export class SseParser {
  lastSeq = 0;
  private buf = "";
  private seq: number | null = null;

  /** A new connection: whatever half line the last one left is dropped. */
  reset() {
    this.buf = "";
    this.seq = null;
  }

  /** The events a chunk of text completes, without those whose seq was seen already. */
  push(chunk: string): unknown[] {
    return this.read(chunk).map(({ ev }) => ev);
  }

  /** The same with each event's seq; null for a line that has none. */
  read(chunk: string): { ev: unknown; seq: number | null }[] {
    this.buf += chunk;
    const lines = this.buf.split("\n");
    this.buf = lines.pop() ?? "";
    const out: { ev: unknown; seq: number | null }[] = [];
    for (const raw of lines) {
      if (raw.startsWith("id: ")) this.seq = Number(raw.slice(4));
      if (!raw.startsWith("data: ")) continue;
      let ev: unknown;
      try {
        ev = JSON.parse(raw.slice(6));
      } catch {
        continue;
      }
      const seq = this.seq !== null && Number.isFinite(this.seq) ? this.seq : null;
      this.seq = null;
      if (seq !== null) {
        if (seq <= this.lastSeq) continue;
        this.lastSeq = seq;
      }
      out.push({ ev, seq });
    }
    return out;
  }
}

/**
 * A route under a chat's base: `base` may carry a query of its own (the assistant widget's
 * `/_space/assistant?machine=<peer>`, docs/assistant.md#the-widget), which goes after the route's.
 * A base without one is `base + path`, as the panel's always were.
 */
export function routeAt(base: string, path: string): string {
  const q = base.indexOf("?");
  if (q < 0) return `${base}${path}`;
  const own = base.slice(q + 1);
  return `${base.slice(0, q)}${path}${path.includes("?") ? "&" : "?"}${own}`;
}

/** What a follower adds to `followRun` (all optional). */
export type FollowOptions = {
  signal?: AbortSignal;
  /**
   * The first request, in place of reading the run's events while the run has no id yet: the chat's
   * `POST /chat` that starts a turn and answers with its stream. The run's id is then its `x-run-id`.
   */
  start?: (signal?: AbortSignal) => Promise<Response>;
  /** What was read of the run before: it goes on after its last seq, and is where the reading is then counted. */
  read?: SseParser;
  /** What else each request for the events asks (`&tail=…`, `&to=…`), read then. */
  query?: () => string;
  /** After each good answer, the first and every reattach, with the run's id (null if `start`'s named none). */
  onResponse?: (runId: string | null) => void;
  /** Before each wait to reattach. */
  onRetry?: () => void;
  /** The error's words when the first stream ended before it named its run, read then (the page's language may have changed). */
  lost?: () => string;
};

/**
 * Follow a run until its `done` event: every event to `onEvent`. A connection that dropped or fell
 * silent is reattached after the last seq for as long as it takes (`keepStream`). Nothing is asked for
 * again before the run has an id. Rejects when the run is unknown or refused (the Space's reason); an
 * abort rejects with an `AbortError`. Resolves with the run's id.
 */
export async function followRun(base: string, runId: string | null, onEvent: (ev: Record<string, unknown>, seq: number | null) => void, opts: FollowOptions = {}): Promise<string | null> {
  const { signal, start, onResponse, onRetry } = opts;
  const parser = opts.read ?? new SseParser();
  let id = runId;
  let opened = false;
  try {
    await keepStream({
      path: base,
      signal,
      open: (s) => (id === null && start ? start(s) : fetch(routeAt(base, `/runs/${encodeURIComponent(id ?? "")}/events?after=${parser.lastSeq}${opts.query?.() ?? ""}`), { signal: s })),
      again: () => id !== null,
      onOpen: (r) => {
        opened = true;
        id ||= r.headers.get("x-run-id");
        onResponse?.(id);
        parser.reset();
      },
      onText: (text) => {
        let what: "news" | "done" | undefined;
        for (const { ev, seq } of parser.read(text)) {
          if (!ev || typeof ev !== "object") continue;
          onEvent(ev as Record<string, unknown>, seq);
          if ((ev as { type?: unknown }).type === "done") what = "done";
          else what ??= "news";
        }
        return what;
      },
      onDown: onRetry,
    });
  } catch (e) {
    // The first stream ended before it named its run: there is nothing to ask for.
    if (opened && id === null && !signal?.aborted) throw new Error(opts.lost?.() ?? "the run's stream was lost");
    throw e;
  }
  return id;
}

/** The run as its Space keeps it; null when that Space has none of the id. A Space that could not say (a peer that is away) is an error, not an end. */
export async function readRun(base: string, runId: string, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  const r = await fetchWhole(routeAt(base, `/runs/${encodeURIComponent(runId)}`), { signal });
  if (r.status === 404) return null;
  if (!r.ok) throw await failureOf(r);
  return fieldsOrNull(fieldsOrNull(await r.json().catch(() => null))?.run);
}

/** Stop a running turn; rejects when the stop did not reach the Space. */
export async function stopRunAt(base: string, runId: string): Promise<void> {
  const r = await fetch(routeAt(base, `/runs/${encodeURIComponent(runId)}/stop`), { method: "POST" });
  // Read the answer to its end, so the request is finished for the browser and its tools.
  await r.arrayBuffer().catch(() => undefined);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
}

/**
 * Add a message to a running turn (the run's steer route), with what the person attached to it
 * (docs/panel.md#page-context); null when it went through, else why not. Rejects with `AnswerLost`
 * when nobody can say: it is no message for the next turn then, which might say it a second time.
 * The runtime reports it as a `steer` event once it has read it.
 */
export async function steerRun(base: string, runId: string, message: string, images?: unknown[], attach?: unknown, send: Send = sendOnce): Promise<string | null> {
  const r = await send(postOf(routeAt(base, `/runs/${encodeURIComponent(runId)}/steer`), { message, ...(images ? { images } : {}), ...(attach ? { attach } : {}) }));
  // Read either way, so the request is finished for the browser and its tools.
  const error = fieldsOrNull(await r.json().catch(() => null))?.error;
  if (r.ok || taken(r)) return null;
  return (typeof error === "string" && error) || `HTTP ${r.status}`;
}

/**
 * Answer a run's approval or question; null when it went through, else why not. `scope: "session"`
 * allows for the rest of the session, `"always"` from now on, when the request offered it
 * (docs/develop.md#transcript, docs/permissions.md#asking). The Space takes the same answer twice, so it
 * is sent again while none comes back.
 */
export async function postAnswer(base: string, runId: string, requestId: string, decision: "allow" | "deny", answers?: Record<string, string[]>, scope?: ApprovalScope): Promise<string | null> {
  try {
    const r = await sendOnce({ url: routeAt(base, `/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(requestId)}`), body: JSON.stringify({ decision, ...(answers ? { answers } : {}), ...(scope ? { scope } : {}) }) });
    // The body is read either way: an answer left unread keeps the request open for the browser and its tools.
    const j = (await r.json().catch(() => ({}))) as { error?: string };
    if (r.ok) return null;
    return j.error || `HTTP ${r.status}`;
  } catch (e) {
    return (e as Error).message;
  }
}

/** The route base of `<app>/<agent>`'s chat on this Space, or on the peer `machine` names. */
export const agentPath = (agent: string, machine?: string | null) => {
  const [app = "", name = ""] = agent.split("/");
  return peerApi(machine, `/agents/${encodeURIComponent(app)}/${encodeURIComponent(name)}`);
};

/**
 * A session's transcript up to a turn that is still running on it: the transcript is written as
 * the turn goes, so it may already hold the turn, from its own message on, and showing both would
 * show the turn twice. The cut is at the last of the person's messages that holds the run's message
 * (the runtime may have been given a note before it, docs/chat-cards.md); a transcript without it
 * is the history before the turn, whole. An empty message (a turn the agent started by itself) cuts nothing.
 */
export function historyBeforeRun<M extends { role: string; text: string }>(history: M[], message: string | null | undefined): M[] {
  const own = (message ?? "").trim();
  if (!own) return history;
  const at = history.findLastIndex((m) => m.role === "user" && m.text.includes(own));
  return at >= 0 ? history.slice(0, at) : history;
}

/** What `useLiveRun` knows of a run: its steps so far, whether it still runs, its message (to cut a transcript at) and when it started (unix ms). */
export type LiveRun = { steps: ChatStep[]; live: boolean; message: string | null; error: string; startedAt?: number | null };

/**
 * Follow a run while `active` and it is running on the server (`GET <base>/runs/<id>` says so):
 * its events become `ChatSteps`. `onEnd` is called once when it ends while followed.
 */
export function useLiveRun(base: string | null, runId: string | null, active: boolean, onEnd?: () => void): LiveRun {
  const [state, setState] = useState<LiveRun>({ steps: [], live: false, message: null, error: "" });
  const endRef = useRef(onEnd);
  endRef.current = onEnd;
  useEffect(() => {
    setState({ steps: [], live: false, message: null, error: "" });
    if (!base || !runId || !active) return;
    const ctrl = new AbortController();
    let gone = false;
    (async () => {
      const run = await keepAsking(base, () => readRun(base, runId, ctrl.signal), { signal: ctrl.signal });
      if (gone || run?.status !== "running") return;
      const steps = new ChatSteps();
      setState({ steps: [], live: true, message: typeof run.message === "string" ? run.message : null, error: "", startedAt: typeof run.startedAt === "number" ? run.startedAt : null });
      await followRun(base, runId, (ev) => {
        steps.apply(ev as Parameters<ChatSteps["apply"]>[0]);
        if (!gone) setState((s) => ({ ...s, steps: steps.snapshot() }));
      }, { signal: ctrl.signal });
      steps.finish();
      if (gone) return;
      setState((s) => ({ ...s, steps: steps.snapshot(), live: false }));
      endRef.current?.();
    })().catch((e) => {
      if (gone || (e as Error).name === "AbortError") return;
      setState((s) => ({ ...s, live: false, error: (e as Error).message || String(e) }));
    });
    return () => {
      gone = true;
      ctrl.abort();
    };
  }, [base, runId, active]);
  return state;
}
