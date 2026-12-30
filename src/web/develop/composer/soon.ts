/**
 * The one save a message box has waiting (docs/develop.md#composer): it runs a moment after the last
 * change, or at once when the conversation is left. What was sent is let go of, so that leaving does
 * not bring it back.
 */
export class Soon {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private save: (() => void) | null = null;

  constructor(private readonly ms = 250) {}

  /** In place of the one that waits. */
  set(save: () => void): void {
    this.drop();
    this.save = save;
    this.timer = setTimeout(() => this.now(), this.ms);
  }

  now(): void {
    const save = this.save;
    this.drop();
    save?.();
  }

  drop(): void {
    clearTimeout(this.timer);
    this.save = null;
  }
}
