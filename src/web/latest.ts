/**
 * What the person did last in a place, where the answers come in any order: each act takes a turn in its place
 * (`key`), and what it waited for counts only while no later act took one.
 */
export class Latest {
  private readonly last = new Map<string, number>();

  /** Takes the place's turn; the answer says whether it is still the newest there. */
  take(key: string): () => boolean {
    const mine = (this.last.get(key) ?? 0) + 1;
    this.last.set(key, mine);
    return () => this.last.get(key) === mine;
  }
}
