/**
 * Saves a board as it is changed: a moment after the last change, one request at a time, again
 * after a failure, and not at all once the page turned out to have changed elsewhere, until
 * someone decides which board stays. No DOM; the editor says what is sent and shows the state.
 */
export type SaveState = "saved" | "waiting" | "saving" | "failed" | "conflict";
export type SaveResult = { rev: string; updatedAt: string } | "conflict";

export type SaverOptions = {
  /** The board.json this started from. */
  rev: string;
  /** Sends the board as it is now, over `base`; `apart`: as a version of its own. */
  send(base: string, apart: boolean): Promise<SaveResult>;
  onState(s: SaveState): void;
  delay?: number;
  retry?: number;
};

export class Saver {
  state: SaveState = "saved";
  /** When the page was last written from here (the site's `updatedAt`). */
  at = "";
  private changes = 0;
  private sent = 0;
  private apart = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | null = null;
  rev: string;

  constructor(private o: SaverOptions) {
    this.rev = o.rev;
  }

  /** Something is not saved yet. */
  get dirty(): boolean {
    return this.changes !== this.sent;
  }

  touch() {
    this.changes++;
    if (this.state === "conflict") return;
    if (!this.running) this.set("waiting");
    this.later(this.o.delay ?? 800);
  }

  /** Saves what there is to save now; done when it is saved or could not be. */
  async flush(): Promise<void> {
    clearTimeout(this.timer);
    // Again: another flush that waited too may have begun the next save.
    while (this.running) await this.running;
    if (this.dirty && this.state !== "conflict") await this.run();
  }

  /** The page changed elsewhere while there are changes here. */
  conflict() {
    clearTimeout(this.timer);
    this.set("conflict");
  }

  /** The board shown is the page's now (read again), with nothing of its own to save. */
  reset(rev: string) {
    clearTimeout(this.timer);
    this.rev = rev;
    this.sent = this.changes;
    this.set("saved");
  }

  /** Keep this board over the page's `rev`; that one stays in the page's versions. */
  keep(rev: string): Promise<void> {
    this.rev = rev;
    this.apart = true;
    this.changes++;
    this.set("waiting");
    return this.flush();
  }

  stop() {
    clearTimeout(this.timer);
  }

  private set(s: SaveState) {
    if (s === this.state) return;
    this.state = s;
    this.o.onState(s);
  }

  private later(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), ms);
  }

  private run(): Promise<void> {
    const upTo = this.changes;
    this.set("saving");
    this.running = this.o.send(this.rev, this.apart).then(
      (r) => {
        this.running = null;
        if (r === "conflict") return this.conflict();
        this.rev = r.rev;
        this.at = r.updatedAt;
        this.apart = false;
        this.sent = upTo;
        if (this.dirty) this.later(this.o.delay ?? 800);
        this.set(this.dirty ? "waiting" : "saved");
      },
      () => {
        this.running = null;
        this.set("failed");
        this.later(this.o.retry ?? 5000);
      },
    );
    return this.running;
  }
}
