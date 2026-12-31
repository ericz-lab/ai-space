import { mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { type Fields, isFields } from "../decode.ts";

/**
 * A session's trace (docs/livedesk.md): one structured event per line, with the milliseconds since the
 * session started, so a slow or stuck run can be read afterwards: when the screenshot was asked for and
 * taken, how long it waited, when the held results went out, when the model's next call came, what the
 * tools answered.
 *
 * Always kept in memory (`events`, the tests read it); written to a file only when a sink is given
 * (`SPACE_LIVEDESK_TRACE=1`, index.ts). Never audio, never the key, never a frame's or a screenshot's
 * bytes (only their sizes). Text the model types (`type "…"` lines of `computer`, `setValue` values) is
 * replaced by its length. The person's own typed instruction keeps its first 80 characters: it is their
 * words, and the trace is a debug switch they turn on themself.
 */

export type TraceEvent = { t: number; ev: string } & Record<string, unknown>;

/** Where the lines go: a file (index.ts `traceFiles`) or nothing. */
export type TraceSink = { write(line: string): void; close(): void };

/** The events kept in memory; older ones go (a 30-minute session stays well under it, frames counted per second). */
export const TRACE_MEMORY = 5000;
/** A tool's result in the trace is cut to this many characters. */
export const TRACE_RESULT_CHARS = 500;
/** The person's typed line keeps this many characters. */
export const TRACE_TYPED_CHARS = 80;

export class SessionTrace {
  readonly events: TraceEvent[] = [];
  private t0: number;
  private frames: { second: number; count: number; bytes: number } | undefined;
  private closed = false;

  constructor(
    private readonly now: () => number,
    private readonly sink?: TraceSink,
  ) {
    this.t0 = now();
  }

  /** The session began (`start`): times count from here. */
  restart(): void {
    this.t0 = this.now();
  }

  add(ev: string, fields: Record<string, unknown> = {}): void {
    if (this.closed) return;
    const t = Math.max(0, this.now() - this.t0);
    if (this.frames && Math.floor(t / 1000) !== this.frames.second) this.flushFrames();
    this.push({ t, ev, ...fields });
  }

  /** A low-rate frame went up: counted per second of the session, one line a second at most. */
  frame(bytes: number): void {
    if (this.closed) return;
    const second = Math.floor(Math.max(0, this.now() - this.t0) / 1000);
    if (this.frames && this.frames.second !== second) this.flushFrames();
    this.frames ??= { second, count: 0, bytes: 0 };
    this.frames.count++;
    this.frames.bytes += bytes;
  }

  /** The session's last line (after the frames still counted), then the sink is closed. */
  end(fields: Record<string, unknown>): void {
    if (this.closed) return;
    this.flushFrames();
    this.add("end", fields);
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.flushFrames();
    this.closed = true;
    try {
      this.sink?.close();
    } catch {
      /* a trace must never break the session */
    }
  }

  private flushFrames(): void {
    const f = this.frames;
    if (!f) return;
    this.frames = undefined;
    this.push({ t: f.second * 1000, ev: "frames", count: f.count, bytes: f.bytes });
  }

  private push(e: TraceEvent): void {
    this.events.push(e);
    if (this.events.length > TRACE_MEMORY) this.events.splice(0, this.events.length - TRACE_MEMORY);
    if (!this.sink) return;
    try {
      this.sink.write(`${JSON.stringify(e)}\n`);
    } catch {
      /* a trace must never break the session */
    }
  }
}

/** `type "secret"` and `replace "secret"` lines (computer's commands) become `type <6 chars>`. */
export function redactTyped(s: string): string {
  return s.replace(/(^|\n)([ \t]*(?:type|replace)[ \t]+)"((?:[^"\\\n]|\\.)*)"?/g, (_m, start: string, cmd: string, body: string) => `${start}${cmd}<${body.length} chars>`);
}

/** Any value with typed text in it: strings are redacted, objects and arrays walked; `value` of a setValue and what a typing result read back (`wanted`, `got`) replaced by their length. */
export function redact(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return redactTyped(v);
  if (depth > 6) return v;
  if (Array.isArray(v)) return v.map((x) => redact(x, depth + 1));
  if (!isFields(v)) return v;
  const o = v;
  const out: Fields = {};
  const text = (k: string) => (k === "value" && o.action === "setValue") || ((k === "wanted" || k === "got") && typeof o.match === "boolean");
  for (const [k, x] of Object.entries(o)) out[k] = typeof x === "string" && text(k) ? `<${x.length} chars>` : redact(x, depth + 1);
  return out;
}

/** A tool's result for the trace: redacted, as JSON, cut. */
export function traceResult(v: unknown): string {
  let s: string;
  try {
    s = JSON.stringify(redact(v)) ?? String(v);
  } catch {
    s = String(v);
  }
  return s.length > TRACE_RESULT_CHARS ? `${s.slice(0, TRACE_RESULT_CHARS)}…` : s;
}

/** Trace files kept in the trace directory; the oldest go when a session opens a new one. */
export const TRACE_FILES_KEPT = 20;

/**
 * `SPACE_LIVEDESK_TRACE=1` (index.ts): each session writes `<dir>/<session id>.jsonl`, and only the newest
 * `TRACE_FILES_KEPT` files stay. A directory that cannot be made gives no trace file (the session runs on).
 */
export function traceFiles(dir: string, log: (line: string) => void = () => {}, keep = TRACE_FILES_KEPT): (id: string) => TraceSink | undefined {
  return (id) => {
    try {
      mkdirSync(dir, { recursive: true });
      const old = readdirSync(dir)
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => ({ f, at: statSync(join(dir, f)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      for (const { f } of old.slice(Math.max(0, keep - 1))) unlinkSync(join(dir, f));
      const path = join(dir, `${id.replace(/[^A-Za-z0-9_-]/g, "_")}.jsonl`);
      const w = Bun.file(path).writer();
      log(`trace: ${path}`);
      return {
        write: (line) => {
          w.write(line);
          void w.flush();
        },
        close: () => {
          void w.end();
        },
      };
    } catch (e) {
      log(`no trace file: ${(e as Error).message}`);
      return undefined;
    }
  };
}
