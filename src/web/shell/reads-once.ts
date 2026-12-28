/**
 * What the shell's lists are asked for, made one read where several ask around one moment: when a turn
 * ends the page sees its last words, the news stream says so, and marking it read is news once more. On a
 * phone's network each read is one more answer before the next thing on the same connection.
 */
export class ReadsOnce {
  private due: { rest: boolean; timer: ReturnType<typeof setTimeout> | undefined } | null = null;
  private held = 0;

  /** `read` is given whether the rest of the lists is wanted too; it comes `ms` after the first asked. */
  constructor(private readonly read: (rest: boolean) => void, private readonly ms: number, /** The longest a change holds a read back. */ private readonly holdMs = 3_000) {}

  soon(rest = false): void {
    if (this.due) return void (this.due.rest ||= rest);
    this.due = { rest, timer: undefined };
    if (!this.held) this.start();
  }

  /** While `change` is on its way to the Server a read waits for it: the answer would be from before it, and the change is news of its own. */
  after(change: Promise<unknown>): void {
    this.held++;
    if (this.due) clearTimeout(this.due.timer);
    let over = false;
    const end = () => {
      if (over) return;
      over = true;
      clearTimeout(limit);
      if (--this.held === 0 && this.due) this.start();
    };
    const limit = setTimeout(end, this.holdMs);
    change.then(end, end);
  }

  /** Everything is read now, or nobody waits any more. */
  drop(): void {
    clearTimeout(this.due?.timer);
    this.due = null;
  }

  private start(): void {
    const due = this.due!;
    clearTimeout(due.timer);
    due.timer = setTimeout(() => {
      this.due = null;
      this.read(due.rest);
    }, this.ms);
  }
}
