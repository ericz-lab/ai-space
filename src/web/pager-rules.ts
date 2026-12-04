/**
 * The rules of the desktop client's row of pages (Pager.tsx), without the page: one wheel gesture
 * after another, the page quick swipes go to, and how far the row is pulled past its first or last
 * page. The scrolling itself is the browser's.
 *
 * Wheel events say nothing of fingers (no phase). Where a gesture begins is known all the same:
 * Chromium makes its first event cancelable and no other, its momentum included, for a listener
 * that is not passive. That the fingers have left is read from the deltas, which then only fade.
 */

/** A pause this long, in ms, begins a gesture too, for input that does not say where one begins. */
const PAUSE = 500;
/** Events in a row that never grow, and shrink overall, that mean the fingers are off the trackpad. */
const COAST_RUN = 6;

/** Sideways and vertical totals of the gesture in progress, and whether it is only momentum by now. */
export class WheelGesture {
  x = 0;
  y = 0;
  /** The totals of the gesture before it. */
  last = { x: 0, y: 0 };
  /** When it began. */
  start = Number.NEGATIVE_INFINITY;
  /** A page was turned for it. */
  done = false;
  /** The fingers are off: the deltas only fade. Fingers that slow down look the same for a moment. */
  coasting = false;
  /**
   * The fingers have looked gone once in this gesture. Momentum that comes in faster than their
   * last slow events would otherwise read as fingers again: a page pulled past its end would be
   * pulled a second time, and go back late.
   */
  letGo = false;
  /** Its latest sideways delta. */
  speed = 0;
  private at = Number.NEGATIVE_INFINITY;
  private run: number[] = [];

  /** Takes one wheel event, `first` (cancelable) or not; true when it begins a gesture. */
  feed(dx: number, dy: number, at: number, first: boolean): boolean {
    const begins = first || at - this.at > PAUSE;
    if (begins) {
      this.last = { x: this.x, y: this.y };
      this.x = 0;
      this.y = 0;
      this.start = at;
      this.done = false;
      this.letGo = false;
    }
    const size = Math.abs(dx);
    const before = this.run.at(-1) ?? 0;
    if (begins || size > before) this.run = [];
    // A step up of a pixel is rounding; more is fingers.
    if (begins || size > before + 1 || dx * this.x < 0) this.coasting = false;
    this.at = at;
    this.speed = dx;
    this.x += dx;
    this.y += dy;
    this.run.push(size);
    if (this.run.length > COAST_RUN) this.run.shift();
    if (this.run.length === COAST_RUN && size < this.run[0]! * 0.9) this.coasting = true;
    if (this.coasting) this.letGo = true;
    return begins;
  }
}

/** How far, in px, a sideways gesture goes before it turns a page. */
export const TURN_PX = 80;
/** Or how fast, in px in one event: a short flick turns one too. */
const FLICK_PX = 25;

/**
 * Whether a gesture from rest may turn a page, for its latest sideways delta. The browser asks only
 * for a little momentum, however short the swipe: the fingers have to mean it, so momentum does not count.
 */
export function turns(g: WheelGesture, dx: number): boolean {
  if (g.coasting || Math.abs(g.x) < Math.abs(g.y)) return false;
  return Math.abs(g.x) >= TURN_PX || (Math.abs(dx) >= FLICK_PX && dx * g.x > 0);
}

/** How long, in ms, the browser has to scroll for a gesture before the row turns a page itself. */
const TURN_WAIT = 80;

/**
 * The page a gesture that moved nothing turns to (1 the next, -1 the one before, 0 none). A list in
 * a widget that scrolls up and down takes a swipe over it whose first event is as much down as
 * sideways, and drops its sideways part; the row turns the page for it.
 */
export function missedTurn(g: WheelGesture, at: number): -1 | 0 | 1 {
  if (g.done || g.coasting || at - g.start < TURN_WAIT) return 0;
  if (Math.abs(g.x) < TURN_PX || Math.abs(g.x) < 2 * Math.abs(g.y)) return 0;
  return g.x > 0 ? 1 : -1;
}

/** How far, in px, a swipe that caught the row on its way goes before its direction counts. */
export const AIM_PX = 16;

/**
 * Which page swipes in a row go to. A swipe that catches the row still on its way stops it, and
 * from there the browser goes to the next page on: the one it was going to already, so quick swipes
 * would share a page. Here each adds one to where the last one was going, and `aim` says which
 * pages the browser may stop at meanwhile. The row is never scrolled for it: that would fight
 * the momentum, and the page would shake.
 */
export class SwipeGoal {
  /** Where the swipes so far go; null once the row has come to rest. */
  goal: number | null = null;
  private base = 0;
  private chained = false;

  /**
   * A gesture begins with the row `resting` at `page`, or on its way near it: to `going` when the
   * row scrolls there by itself (an arrow). `last` is the gesture before it.
   */
  begin(last: { x: number; y: number }, page: number, resting: boolean, count: number, going: number | null = null): void {
    if (going !== null) this.goal = going;
    else if (resting) this.goal = null;
    // A gesture that only stopped the row, or went down the page, leaves where it was going.
    else if (sideways(last, TURN_PX)) this.goal = clamp(this.base + Math.sign(last.x), count);
    this.chained = !resting && this.goal !== null;
    this.base = this.chained ? this.goal! : page;
  }

  /**
   * The first (`dir` 1) or last (-1) page the gesture may come to rest at, for one that caught the
   * row before it got to where it was going; null when every page will do. `at` is where the row
   * is, in pages.
   */
  aim(g: { x: number; y: number }, at: number, count: number): { page: number; dir: 1 | -1 } | null {
    if (!this.chained || !sideways(g, AIM_PX)) return null;
    const dir = g.x > 0 ? 1 : -1;
    if ((at - this.base) * dir > 0) return null;
    return { page: clamp(this.base + dir, count), dir };
  }

  /** The row has come to rest. */
  rest(): void {
    this.goal = null;
    this.chained = false;
  }
}

/**
 * A gesture up or down that caught the row between two pages: it leaves the sideways way to the row
 * (a swipe that starts a little downwards does not get this far).
 */
export const crosses = (g: { x: number; y: number }) => Math.abs(g.y) >= 12 && Math.abs(g.y) >= 1.5 * Math.abs(g.x);

/** A gesture that scrolls down or up the page, no swipe that starts that way. */
export const downwards = (g: { x: number; y: number }) => Math.abs(g.y) >= 24 && Math.abs(g.y) >= 2 * Math.abs(g.x);

const clamp = (page: number, count: number) => Math.max(0, Math.min(count - 1, page));
const sideways = (g: { x: number; y: number }, px: number) => Math.abs(g.x) >= px && Math.abs(g.x) >= 2 * Math.abs(g.y);

/** With no event for this long, in ms, the fingers no longer hold the row. */
const HOLD = 120;
/** How fast the pull is let go, and how fast the row follows it, in ms to about a third. */
const RELEASE = 90;
const FOLLOW = 24;
/** How hard momentum pulls the page when it runs into the end: so many times its delta, and at most, in px. */
const HIT = 10;
const HIT_MAX = 260;

/**
 * The row pulled past its end (one for sideways, one for up and down). It follows the fingers, stretches less the further it goes, and goes
 * back once they leave or stop. It is drawn a little behind the pull: there is more than one frame
 * to an event, and a row that moved by whole events would shake.
 */
export class EdgePull {
  private raw = 0;
  private drawn = 0;
  private heldAt = Number.NEGATIVE_INFINITY;

  /** A delta towards the end (as a wheel event's: positive scrolls right). */
  add(dx: number, at: number): void {
    this.raw += dx;
    this.heldAt = at;
  }

  /** Momentum runs into the end at `speed` (its delta): one push, and back. */
  hit(speed: number): void {
    this.raw += Math.sign(speed) * Math.min(HIT_MAX, Math.abs(speed) * HIT);
    this.release();
  }

  /** A delta the other way takes back what is pulled, and nothing beyond. */
  back(dx: number): void {
    if (Math.sign(dx) === Math.sign(this.raw)) return;
    this.raw = Math.abs(dx) >= Math.abs(this.raw) ? 0 : this.raw + dx;
  }

  /** The fingers are off. */
  release(): void {
    this.heldAt = Number.NEGATIVE_INFINITY;
  }

  get active(): boolean {
    return this.raw !== 0 || this.drawn !== 0;
  }

  /** Lets `dt` ms pass; how far the row is now drawn from its place, in px, for a row `width` wide. */
  step(dt: number, at: number, width: number): number {
    const t = Math.max(0, dt);
    if (at - this.heldAt > HOLD) this.raw *= Math.exp(-t / RELEASE);
    if (Math.abs(this.raw) < 0.5 || width <= 0) this.raw = 0;
    const pulled = Math.abs(this.raw) * 0.55;
    const to = pulled ? -Math.sign(this.raw) * ((pulled * width) / (width + pulled)) : 0;
    this.drawn += (to - this.drawn) * (1 - Math.exp(-t / FOLLOW));
    if (!this.raw && Math.abs(this.drawn) < 0.25) this.drawn = 0;
    return this.drawn;
  }
}
