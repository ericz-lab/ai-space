/**
 * The brief front (docs/livedesk.md#brief-front): a target window that is not in front is brought forward for
 * the lines of one `computer` call that the covered road cannot do (keys, Enter, a page's scroll, a drag, a
 * click where no element of that name is found), the lines go by the click ladder as on a window in front,
 * and what was in front is put back. The person chose this on 2026-12-16 ("直接短暂切前台"): without asking each
 * time, after a quiet moment of theirs (the helper waits until they have been idle 0.6 s, at most
 * `FRONT_WAIT_MS`), as short as it can be, and never fighting them: when they pressed something or brought
 * another app forward meanwhile, things are left as they put them.
 *
 * Before putting it back, the window is held until its own picture is still (`FRONT_SETTLE`): a browser draws
 * a window only while it shows, so this is when the effect of the lines gets drawn, and the pictures taken
 * after (the evidence, the Operator's next step) show it, where a window that never came forward shows a
 * picture older than the last steps.
 */
import { compare, decodeGray, EVIDENCE_WIDTH, type Gray } from "../evidence.ts";
import { AxError, Cancelled, type AppWindow, type DeskHost, type FrontBegun, type FrontDone, type ToolContext } from "../types.ts";

/**
 * At most this many brief fronts in one request (one task of the Operator, one turn of the voice model):
 * measured 2026-12-16, an Operator that saw no change in a page's scroll sent it 11 times, flashing the window
 * at the person each time.
 */
export const FRONT_MAX = 4;

/** How long the helper waits for the person's quiet moment before it gives up (BUSY). */
export const FRONT_WAIT_MS = 5000;

/**
 * Held in front after the last line until two pictures of the window in a row differ by less than `still` of
 * their pixels, polled every `pollMs`, at least `minMs`, at most `maxMs` (a page that animates never stops).
 */
export const FRONT_SETTLE = { minMs: 150, pollMs: 60, maxMs: 900, still: 0.0015 };

/**
 * After a desktop switch back, macOS gives no picture of the window for a moment (measured 2026-12-16: the
 * capture fails for up to about a second while the desktops slide): waited for, polled every `pollMs`, at most
 * `maxMs`, so the evidence and the Operator's next picture are of the window and not the whole screen.
 */
export const FRONT_READABLE = { pollMs: 80, maxMs: 1500 };

type Point = { x: number; y: number };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The brief front of one `computer` run: begun at most once, ended once. */
export class BriefFront {
  private begun?: FrontBegun;
  private began = 0;
  /** What it came to, once ended (for the result and the trace). */
  done?: FrontDone;

  constructor(
    private readonly host: DeskHost,
    private readonly app: { app: string; pid: number },
    private readonly win: AppWindow,
    private readonly ctx: Pick<ToolContext, "signal" | "front">,
  ) {}

  /** The window is held in front now (begun, not ended, and something was raised). */
  get open(): boolean {
    return this.begun !== undefined && this.done === undefined;
  }

  /**
   * Brings the window forward for `why` (the line the covered road could not do), on top at `points` (the
   * display points of the run's lines from here on). Undefined when it is in front now; else what to tell the
   * model (nothing was sent: the person kept working, or macOS did not bring it).
   */
  async begin(why: string, points: Point[]): Promise<string | undefined> {
    if (this.begun) return undefined;
    if (this.ctx.signal.aborted) throw new Cancelled();
    this.began = performance.now();
    try {
      this.begun = await this.host.frontBegin(this.app.pid, this.win.id, { points, waitMs: FRONT_WAIT_MS });
      return undefined;
    } catch (e) {
      if (e instanceof Cancelled) throw e;
      const code = e instanceof AxError ? e.code : "FAILED";
      if (code === "BUSY")
        return `${why}, which needs the window in front for a moment, but the person kept using the keyboard or the mouse (${errText(e)}), and it is never brought forward while they type: nothing was sent. Try the step once more a little later, or do the rest of the task and finish with needs_person naming this step`;
      return `${why}, which needs the window in front for a moment, but it could not be brought forward (${errText(e)}): nothing was sent. Do the rest of the task, then finish with needs_person naming this step`;
    }
  }

  /**
   * Waits for the window's picture to be still (when `settle`), then puts back what was in front. Never
   * throws: a failure to put back is in `done` (and said in the result). The session is told (`ctx.front`).
   */
  async end(settle: boolean): Promise<FrontDone | undefined> {
    const b = this.begun;
    if (!b || this.done) return this.done;
    if (!b.token) {
      // It was in front already: nothing was raised, nothing to put back.
      this.done = { app: this.app.app, window: this.win.id, frontMs: 0, raiseMs: 0, backMs: 0, restored: true, desktop: false, how: b.how, waitedMs: b.waitedMs };
      return this.done;
    }
    if (settle && !this.ctx.signal.aborted) await this.settle().catch(() => {});
    let back: Awaited<ReturnType<DeskHost["frontEnd"]>> | undefined;
    let why: string | undefined;
    try {
      back = await this.host.frontEnd(b.token);
    } catch (e) {
      why = `putting ${b.prev || "the app before"} back failed: ${errText(e).slice(0, 200)}`;
    }
    const total = Math.round(performance.now() - this.began);
    if (b.desktop && back) await this.readable();
    this.done = {
      app: this.app.app,
      window: this.win.id,
      frontMs: back?.frontMs ?? Math.max(0, total - b.waitedMs - b.raiseMs),
      raiseMs: b.raiseMs,
      backMs: back?.backMs ?? 0,
      restored: back?.restored === true,
      desktop: b.desktop,
      how: b.how,
      waitedMs: b.waitedMs,
      ...(back?.why || why ? { why: (back?.why ?? why) as string } : {}),
    };
    this.ctx.front?.(this.done);
    return this.done;
  }

  /** The window came forward by switching to its desktop (Space): the app's accessibility lags the slide. */
  get switchedDesktop(): boolean {
    return this.begun?.desktop === true && this.done === undefined;
  }

  /** The app in front before, as the helper named it. */
  get prev(): string {
    return this.begun?.prev ?? "";
  }

  private async shot(): Promise<Gray | undefined> {
    try {
      const s = await this.host.windowShot(this.win.id, EVIDENCE_WIDTH);
      return await decodeGray(s.jpeg);
    } catch {
      return undefined;
    }
  }

  /** Until a picture of the window can be taken again (`FRONT_READABLE`). */
  private async readable(): Promise<void> {
    const t0 = performance.now();
    while (performance.now() - t0 < FRONT_READABLE.maxMs && !this.ctx.signal.aborted) {
      if (await this.host.windowShot(this.win.id, EVIDENCE_WIDTH).then(() => true, () => false)) return;
      await sleep(FRONT_READABLE.pollMs);
    }
  }

  /** Until two pictures in a row are the same but for `FRONT_SETTLE.still` of their pixels (the window is drawn and still). */
  private async settle(): Promise<void> {
    const t0 = performance.now();
    let last = await this.shot();
    if (!last) {
      await sleep(FRONT_SETTLE.minMs * 2);
      return;
    }
    while (performance.now() - t0 < FRONT_SETTLE.maxMs) {
      if (this.ctx.signal.aborted) return;
      await sleep(FRONT_SETTLE.pollMs);
      const next = await this.shot();
      if (!next) return;
      const d = compare(last, next);
      last = next;
      if (performance.now() - t0 >= FRONT_SETTLE.minMs && d.comparable && d.share < FRONT_SETTLE.still) return;
    }
  }
}

/** The words a result carries about a brief front: how long, what the person saw, whether it was put back. */
export function frontWords(d: FrontDone, prev: string): string {
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  const seen = d.desktop ? `switched to its desktop and back (${secs(d.raiseMs + d.frontMs)} in all, ${secs(d.frontMs)} with it in front)` : `brought it in front for ${secs(d.frontMs)}`;
  if (!d.frontMs && !d.raiseMs) return "the window was in front already";
  const back = d.restored ? `, then put ${prev || "the app before"} back in front` : `; it was NOT put back (${d.why ?? "unknown"}): say so to the person`;
  return `the window needed to be in front for this, so it ${seen}${back}`;
}
