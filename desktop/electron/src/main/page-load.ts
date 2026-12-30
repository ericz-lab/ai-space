/**
 * A page of a paired Space loaded by the client over a network that loses connections without a word
 * (docs/remote.md#a-phones-network): Chromium waits for minutes on a dead connection, and hands the
 * next load the same one. So a load that brought no page in time is stopped and begun again over a
 * new connection, and one whose page then does not get its scripts too, with more time each: what
 * came the first time is in the cache. Only for loads the client starts itself, which are all GETs: a
 * page's own navigation may be a form sent, and is left alone. No Electron here.
 */
export const PAGE_ENDS_MS = [5_000, 5_000, 6_000, 8_000, 10_000];
export const READY_ENDS_MS = [15_000, 30_000, 60_000];

export type Loading = {
  /** Loads the address (again). */
  load: (url: string) => void;
  stop: () => void;
  renew: () => Promise<void>;
  /** No try brought it. */
  failed: () => void;
};

export class PageLoad {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private url = "";
  private tries = 0;
  private slow = 0;
  /** What the timer running waits for, to begin that wait again. */
  private rest: (() => void) | undefined;

  constructor(private readonly o: Loading, private readonly pageMs = PAGE_ENDS_MS, private readonly readyMs = READY_ENDS_MS) {}

  /** `first`: how the first try is made, when that is not loading the address (a reload). */
  start(url: string, first: () => void = () => this.o.load(url)): void {
    this.url = url;
    this.tries = this.slow = 0;
    this.attempt(first);
  }

  /** The page itself came: its scripts may still not. */
  came(): void {
    if (this.timer === undefined) return;
    this.wait(this.readyMs[this.slow], () => {
      this.slow++;
      this.again();
    });
  }

  /** A load is on its way, or its page's scripts. */
  get under(): boolean {
    return this.timer !== undefined;
  }

  /** The person was asked whether to leave the page before: the time that took was not the network's. */
  asked(): void {
    this.rest?.();
  }

  /** It is there, failed by itself, or the page went elsewhere. */
  over(): void {
    clearTimeout(this.timer);
    this.timer = this.rest = undefined;
  }

  /** The network changed: what is on its way does not come any more. */
  retry(): void {
    if (this.timer === undefined) return;
    this.tries = 0;
    this.again();
  }

  private attempt(load: () => void): void {
    this.wait(this.pageMs[this.tries], () => {
      this.tries++;
      this.again();
    });
    load();
  }

  private wait(ms: number | undefined, late: () => void): void {
    clearTimeout(this.timer);
    this.rest = () => this.wait(ms, late);
    // The last try of the scripts has no end of ours.
    this.timer = setTimeout(late, ms ?? 2 ** 31 - 1);
  }

  private again(): void {
    this.rest = undefined;
    this.o.stop();
    if (this.tries >= this.pageMs.length) {
      this.over();
      return this.o.failed();
    }
    // Held meanwhile, so that what stopping reports does not count as the end.
    const turn = (this.timer = setTimeout(() => {}, 0));
    void this.o
      .renew()
      .catch(() => {})
      .then(() => {
        if (this.timer === turn) this.attempt(() => this.o.load(this.url));
      });
  }
}
