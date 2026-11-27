/**
 * Server-sent events as the Space writes them (docs/panel.md): `id: <seq>` then `data: <json>`
 * lines, a blank line between events, `: comment` heartbeats. `lastSeq` outlives a connection so a
 * reconnect with `?after=<lastSeq>` skips what was seen.
 */
export class SseParser {
  lastSeq = 0;
  private buf = "";
  private seq: number | null = null;

  /** A new connection: whatever half line the last one left is dropped. */
  reset(): void {
    this.buf = "";
    this.seq = null;
  }

  /** The events a chunk completes (parsed JSON), without those whose seq was seen already. */
  push(chunk: string): unknown[] {
    this.buf += chunk;
    const lines = this.buf.split("\n");
    this.buf = lines.pop() ?? "";
    const out: unknown[] = [];
    for (const line of lines.map((l) => l.replace(/\r$/, ""))) {
      if (line.startsWith("id:")) this.seq = Number(line.slice(3).trim());
      if (!line.startsWith("data:")) continue;
      let ev: unknown;
      try {
        ev = JSON.parse(line.slice(5).trimStart());
      } catch {
        this.seq = null;
        continue;
      }
      if (this.seq !== null && Number.isFinite(this.seq)) {
        if (this.seq <= this.lastSeq) {
          this.seq = null;
          continue;
        }
        this.lastSeq = this.seq;
      }
      this.seq = null;
      out.push(ev);
    }
    return out;
  }
}
