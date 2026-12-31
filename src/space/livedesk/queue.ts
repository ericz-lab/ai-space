import { Cancelled, type Tool, type ToolCall } from "./types.ts";

/**
 * The action queue beside the session's event loop (docs/livedesk.md#decision-a-voice-model-on-a-standing-connection-an-operator-that-acts,
 * condition 3): the loop only enqueues, the queue runs.
 *
 * - The serial lane runs one tool at a time, in call order: everything that touches the screen.
 * - The background lane starts each tool at once (slow work that does not touch the screen, `delegate`).
 *
 * Each run has its own AbortController. A run that is aborted is settled as cancelled at once and the lane
 * moves on: what the tool does after its signal fired is ignored, so a tool that never resolves cannot
 * hold the lane (tools stop at their next step and throw `Cancelled`).
 */

export type Job = { call: ToolCall; tool: Tool };

/**
 * Why a run was cancelled: the person spoke over it or pressed stop, the model withdrew it, the person
 * said no to a confirm before it, or the session ended.
 */
export type CancelReason = "interrupted" | "withdrawn" | "declined" | "stopped";

export type Outcome = { kind: "ok"; result: unknown } | { kind: "failed"; error: string } | { kind: "cancelled"; reason: CancelReason };

export type QueueOptions = {
  run: (job: Job, signal: AbortSignal) => Promise<unknown>;
  /** Told once per job, whatever happened to it. */
  done: (job: Job, outcome: Outcome) => void;
  /** The serial lane went empty after it had work (a batch ended). */
  serialIdle?: () => void;
  /** Something about the lanes changed (for the session's state). */
  changed?: () => void;
};

type Run = { job: Job; ac: AbortController; settled: boolean };

export class ActionQueue {
  private waiting: Job[] = [];
  private running: Run | undefined;
  private readonly background = new Map<string, Run>();
  private held = false;
  private stopped = false;

  constructor(private readonly opts: QueueOptions) {}

  /** Work in the serial lane: running or waiting. */
  get serialBusy(): boolean {
    return this.running !== undefined || this.waiting.length > 0;
  }

  get backgroundBusy(): boolean {
    return this.background.size > 0;
  }

  get paused(): boolean {
    return this.held;
  }

  /** Never waits: the run starts on a microtask, after the caller's event handler returned. */
  enqueue(job: Job): void {
    if (this.stopped) return this.tell(job, { kind: "cancelled", reason: "stopped" });
    if (job.tool.lane === "background") {
      const run: Run = { job, ac: new AbortController(), settled: false };
      this.background.set(job.call.id, run);
      queueMicrotask(() => this.start(run));
      this.opts.changed?.();
      return;
    }
    this.waiting.push(job);
    this.opts.changed?.();
    queueMicrotask(() => this.next());
  }

  /** The model withdrew these calls: waiting ones are dropped, running ones aborted. */
  cancel(ids: string[]): void {
    const set = new Set(ids);
    const dropped = this.waiting.filter((j) => set.has(j.call.id));
    this.waiting = this.waiting.filter((j) => !set.has(j.call.id));
    for (const j of dropped) this.tell(j, { kind: "cancelled", reason: "withdrawn" });
    for (const id of ids) {
      const bg = this.background.get(id);
      if (bg) this.abort(bg, "withdrawn");
    }
    if (this.running && set.has(this.running.job.call.id)) this.abort(this.running, "withdrawn");
    // The batch may have run tools before these (their answers can wait on its end, session.ts): it ended.
    else if (dropped.length) this.afterSerial(true);
  }

  /**
   * The person spoke over it: the running serial tool is aborted, the waiting ones dropped, each cancelled.
   * `keep`: jobs that stay (the Operator's steps, when the person only spoke over the voice model).
   */
  clearSerial(reason: CancelReason = "interrupted", keep?: (job: Job) => boolean): void {
    const had = this.serialBusy;
    const dropped = keep ? this.waiting.filter((j) => !keep(j)) : this.waiting;
    this.waiting = keep ? this.waiting.filter(keep) : [];
    const run = this.running && !keep?.(this.running.job) ? this.running : undefined;
    if (run) {
      run.settled = true;
      this.running = undefined;
      run.ac.abort(new Cancelled());
      this.tell(run.job, { kind: "cancelled", reason });
    }
    for (const j of dropped) this.tell(j, { kind: "cancelled", reason });
    if (had) this.afterSerial(true);
  }

  /** The serial jobs still waiting are dropped, each cancelled; the running one goes on (a confirm the person said no to). */
  dropWaiting(reason: CancelReason): void {
    const dropped = this.waiting;
    if (!dropped.length) return;
    this.waiting = [];
    for (const j of dropped) this.tell(j, { kind: "cancelled", reason });
    this.afterSerial(false);
  }

  /** Hold the serial lane: the running tool goes on (the session holds its input), the next does not start. */
  pause(): void {
    if (this.held) return;
    this.held = true;
    this.opts.changed?.();
  }

  resume(): void {
    if (!this.held) return;
    this.held = false;
    this.opts.changed?.();
    queueMicrotask(() => this.next());
  }

  /** The session ended: everything is cancelled and nothing new starts. */
  stop(): void {
    if (this.stopped) return;
    this.clearSerial("stopped");
    this.stopped = true;
    for (const run of [...this.background.values()]) this.abort(run, "stopped");
  }

  private next(): void {
    if (this.stopped || this.held || this.running) return;
    const job = this.waiting.shift();
    if (!job) return;
    const run: Run = { job, ac: new AbortController(), settled: false };
    this.running = run;
    this.opts.changed?.();
    this.start(run);
  }

  private start(run: Run): void {
    if (run.settled) return;
    let p: Promise<unknown>;
    try {
      p = this.opts.run(run.job, run.ac.signal);
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then(
      (result) => this.settle(run, run.ac.signal.aborted ? { kind: "cancelled", reason: "interrupted" } : { kind: "ok", result }),
      (e: unknown) => this.settle(run, run.ac.signal.aborted || e instanceof Cancelled ? { kind: "cancelled", reason: "interrupted" } : { kind: "failed", error: e instanceof Error ? e.message : String(e) }),
    );
  }

  private abort(run: Run, reason: CancelReason): void {
    if (run.settled) return;
    run.ac.abort(new Cancelled());
    this.settle(run, { kind: "cancelled", reason });
  }

  private settle(run: Run, outcome: Outcome): void {
    if (run.settled) return;
    run.settled = true;
    if (run.job.tool.lane === "background") {
      this.background.delete(run.job.call.id);
      this.tell(run.job, outcome);
      this.opts.changed?.();
      return;
    }
    if (this.running === run) this.running = undefined;
    this.tell(run.job, outcome);
    this.afterSerial(true);
  }

  /** After a serial job left: start the next, or say the batch is over. */
  private afterSerial(hadWork: boolean): void {
    this.opts.changed?.();
    if (this.serialBusy) {
      queueMicrotask(() => this.next());
      return;
    }
    if (hadWork && !this.stopped) this.opts.serialIdle?.();
  }

  private tell(job: Job, outcome: Outcome): void {
    try {
      this.opts.done(job, outcome);
    } catch {
      /* a listener's fault must not wedge the lane */
    }
  }
}
