/**
 * The Director's running turns as they happen: each followed run's event stream
 * (`GET /api/agents/space/director/runs/:id/events?after=<seq>`, Claude Code's stream-json lines as
 * the Space forwards them) read into its tool calls and its words so far. The thread shows them
 * before the transcript has them, and a working row on Home its current step. A run that ends is
 * kept (its last state) and not followed again; the transcript takes over. No Electron here.
 */
import { callInput, type LiveTurn, type ToolCall } from "../shared/thread.ts";
import type { SpaceClient } from "./space-client.ts";
import { SseParser } from "./sse.ts";

const BASE = "/api/agents/space/director";
const MAX_FOLLOWS = 8;
const MAX_CALLS = 400;
const DEBOUNCE_MS = 800;

type Follow = { turn: LiveTurn; ctrl: AbortController; ended: boolean };

/** One stream event applied to a turn; true when it changed what the page shows. */
export function applyLiveEvent(turn: LiveTurn, ev: unknown): boolean {
  if (!ev || typeof ev !== "object") return false;
  const e = ev as { type?: unknown; message?: { content?: unknown } };
  if (e.type === "assistant" && Array.isArray(e.message?.content)) {
    let changed = false;
    for (const b of e.message.content as Record<string, unknown>[]) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        turn.text = b.text;
        changed = true;
      } else if (b.type === "tool_use" && typeof b.name === "string" && turn.calls.length < MAX_CALLS) {
        turn.calls.push({ name: b.name, input: callInput(b.input) });
        changed = true;
      }
    }
    return changed;
  }
  if (e.type === "user" && Array.isArray(e.message?.content)) {
    for (const b of e.message.content as Record<string, unknown>[]) {
      if (b?.type === "tool_result" && b.is_error === true) {
        const last = turn.calls[turn.calls.length - 1] as ToolCall | undefined;
        if (last) last.failed = true;
      }
    }
  }
  return false;
}

export class LiveRuns {
  private follows = new Map<string, Follow>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly client: SpaceClient,
    private readonly onChange: () => void,
  ) {}

  /** Follow these runs (the working things' turns); stop following any other one that still runs. */
  sync(runIds: readonly string[]): void {
    const wanted = new Set(runIds.slice(0, MAX_FOLLOWS));
    for (const [id, f] of this.follows) {
      if (!wanted.has(id) && !f.ended) {
        f.ctrl.abort();
        this.follows.delete(id);
      }
    }
    for (const id of wanted) this.ensure(id);
  }

  /** Also follow this run (an opened thing's), leaving the others as they are. */
  ensure(runId: string): void {
    if (this.follows.has(runId)) return;
    const f: Follow = { turn: { runId, calls: [], text: "" }, ctrl: new AbortController(), ended: false };
    this.follows.set(runId, f);
    void this.run(f);
    // Ended runs are kept so they are not read again; the oldest go first.
    if (this.follows.size > MAX_FOLLOWS * 4) {
      for (const [id, x] of this.follows) {
        if (x.ended) {
          this.follows.delete(id);
          break;
        }
      }
    }
  }

  /** The run's turn so far; null when it is not followed or nothing came yet. */
  turn(runId: string | null | undefined): LiveTurn | null {
    const f = runId ? this.follows.get(runId) : undefined;
    if (!f || (!f.turn.calls.length && !f.turn.text)) return null;
    return { runId: f.turn.runId, calls: [...f.turn.calls], text: f.turn.text };
  }

  running(runId: string | null | undefined): boolean {
    const f = runId ? this.follows.get(runId) : undefined;
    return !!f && !f.ended;
  }

  stopAll(): void {
    for (const f of this.follows.values()) f.ctrl.abort();
    this.follows.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private changed(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.onChange();
    }, DEBOUNCE_MS);
  }

  private async run(f: Follow): Promise<void> {
    const parser = new SseParser();
    let tries = 0;
    while (!f.ctrl.signal.aborted && !f.ended) {
      try {
        const r = await this.client.stream(`${BASE}/runs/${encodeURIComponent(f.turn.runId)}/events?after=${parser.lastSeq}`, f.ctrl.signal);
        parser.reset();
        const reader = r.body!.getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          tries = 0;
          let changed = false;
          for (const ev of parser.push(dec.decode(value, { stream: true }))) {
            if ((ev as { type?: unknown })?.type === "done") {
              f.ended = true;
              changed = true;
            } else if (applyLiveEvent(f.turn, ev)) changed = true;
          }
          if (changed) this.changed();
        }
      } catch (e) {
        if (f.ctrl.signal.aborted) return;
        const status = (e as { problem?: { status?: number } }).problem?.status;
        if (status === 404 || ++tries > 3) {
          f.ended = true;
          return;
        }
      }
      if (!f.ended && !f.ctrl.signal.aborted) await new Promise((res) => setTimeout(res, 500 * (tries + 1)));
    }
  }
}
