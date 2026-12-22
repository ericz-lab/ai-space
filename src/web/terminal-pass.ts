// The terminal passphrases typed in this page, in memory only, each kept for the machine it was typed
// for: one machine's passphrase is never sent to another, and a refusal forgets that machine's alone.

const keyOf = (m: { peer?: string }) => m.peer ?? "";

export class Passphrases {
  private kept = new Map<string, string>();
  has(m: { peer?: string }): boolean {
    return this.kept.has(keyOf(m));
  }
  keep(m: { peer?: string }, passphrase: string): void {
    this.kept.set(keyOf(m), passphrase);
  }
  forget(m: { peer?: string }): void {
    this.kept.delete(keyOf(m));
  }
  /** The header a request for a session on this machine carries; none before its passphrase was typed. */
  headers(m: { peer?: string }): Record<string, string> {
    const p = this.kept.get(keyOf(m));
    return p ? { "x-terminal-passphrase": p } : {};
  }
}
