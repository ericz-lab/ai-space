/**
 * The conversations someone looks at now: a visible page says which with its watch stream
 * (`GET /api/conversations/watch?open=<id>`), a hub for its own pages with each reading of the list
 * (peers.ts), which holds for a moment. What is open sends no notification (notices.ts).
 */
export class OpenConversations {
  private readonly pages = new Map<symbol, readonly string[]>();
  private readonly leases = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly leaving = new Set<() => void>();

  /** A page shows these until the returned function is called. */
  look(ids: readonly string[]): () => void {
    const key = Symbol("page");
    if (ids.length) this.pages.set(key, ids);
    return () => {
      if (this.pages.delete(key)) this.left();
    };
  }

  /** Pages elsewhere show these; said again before `ms` are over while they do. */
  hold(ids: readonly string[], ms: number): void {
    for (const id of ids) {
      clearTimeout(this.leases.get(id));
      const timer = setTimeout(() => {
        this.leases.delete(id);
        this.left();
      }, ms);
      timer.unref?.();
      this.leases.set(id, timer);
    }
  }

  has(id: string): boolean {
    return this.leases.has(id) || [...this.pages.values()].some((ids) => ids.includes(id));
  }

  /** All that pages here show. */
  all(): string[] {
    return [...new Set([...this.pages.values()].flat())];
  }

  /** Told when a page stopped showing something. */
  onLeave(fn: () => void): () => void {
    this.leaving.add(fn);
    return () => this.leaving.delete(fn);
  }

  private left(): void {
    for (const fn of this.leaving) fn();
  }
}
