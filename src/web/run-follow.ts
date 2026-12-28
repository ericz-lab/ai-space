import { useEffect, useRef, useState } from "react";
import { fieldsOrNull } from "../space/decode.ts";
import type { ApprovalScope } from "../space/runtimes/types.ts";
import { peerApi } from "./api.ts";
import { ChatSteps, type ChatStep } from "./chat-steps.ts";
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
    this.buf += chunk;
    const lines = this.buf.split("\n");
    this.buf = lines.pop() ?? "";
    const out: unknown[] = [];
    for (const raw of lines) {
      if (raw.startsWith("id: ")) this.seq = Number(raw.slice(4));
      if (!raw.startsWith("data: ")) continue;
      let ev: unknown;
      try {
        ev = JSON.parse(raw.slice(6));
      } catch {
        continue;
      }
      if (this.seq !== null && Number.isFinite(this.seq)) {
        if (this.seq <= this.lastSeq) { this.seq = null; continue; }
        this.lastSeq = this.seq;
      }
      this.seq = null;
      out.push(ev);
    }
    return out;
  }
}

const RECONNECT_TRIES = 5;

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
  /** After each good answer, the first and every reattach, with the run's id (null if `start`'s named none). */
  onResponse?: (runId: string | null) => void;
  /** Before each wait to reattach. */
  onRetry?: () => void;
  /** The error's words when the stream cannot be had again, read then (the page's language may have changed). */
  lost?: () => string;
};

/**
 * Follow a run until its `done` event: every event to `onEvent`, a dropped connection reattached
 * after the last seq up to five times in a row (1 s·n after a failed open or a 502 to 504, 500 ms·n after a stream
 * that ended early; the count starts again once data arrives). Nothing is retried before the run
 * has an id. Rejects when the run is unknown or refused (the Space's reason), or the stream cannot
 * be had again; an abort rejects with an `AbortError`. Resolves with the run's id.
 */
export async function followRun(base: string, runId: string | null, onEvent: (ev: Record<string, unknown>) => void, opts: FollowOptions = {}): Promise<string | null> {
  const { signal, start, onResponse, onRetry } = opts;
  const parser = new SseParser();
  let id = runId;
  let finished = false;
  let retries = 0;
  const open = () => (id === null && start ? start(signal) : fetch(routeAt(base, `/runs/${encodeURIComponent(id ?? "")}/events?after=${parser.lastSeq}`), { signal }));
  while (!finished) {
    let r: Response;
    try {
      r = await open();
    } catch (e) {
      if ((e as Error).name === "AbortError" || !id || retries >= RECONNECT_TRIES) throw e;
      retries++;
      onRetry?.();
      await new Promise((res) => setTimeout(res, 1000 * retries));
      continue;
    }
    // Its machine is away or starting: the run may still be there when it answers.
    if (id && r.status >= 502 && r.status <= 504 && retries < RECONNECT_TRIES) {
      retries++;
      onRetry?.();
      await r.body?.cancel();
      await new Promise((res) => setTimeout(res, 1000 * retries));
      continue;
    }
    if (!r.ok || !r.body) {
      const j = (await r.json().catch(() => ({}))) as { error?: string };
      throw new Error(j.error || `HTTP ${r.status}`);
    }
    id ||= r.headers.get("x-run-id");
    onResponse?.(id);
    parser.reset();
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        retries = 0;
        for (const ev of parser.push(dec.decode(value, { stream: true }))) {
          if (!ev || typeof ev !== "object") continue;
          onEvent(ev as Record<string, unknown>);
          if ((ev as { type?: unknown }).type === "done") finished = true;
        }
      }
    } catch (e) {
      if ((e as Error).name === "AbortError" || !id || retries >= RECONNECT_TRIES) throw e;
    }
    if (!finished) {
      if (!id || retries >= RECONNECT_TRIES) throw new Error(opts.lost?.() ?? "the run's stream was lost");
      retries++;
      onRetry?.();
      await new Promise((res) => setTimeout(res, 500 * retries));
    }
  }
  return id;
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
      const r = await fetch(routeAt(base, `/runs/${encodeURIComponent(runId)}`), { signal: ctrl.signal });
      const j = (await r.json().catch(() => ({}))) as { run?: { status?: string; message?: string; startedAt?: number } };
      if (gone || j.run?.status !== "running") return;
      const steps = new ChatSteps();
      setState({ steps: [], live: true, message: j.run.message ?? null, error: "", startedAt: typeof j.run.startedAt === "number" ? j.run.startedAt : null });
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
