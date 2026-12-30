import type { Database } from "bun:sqlite";

/**
 * Whether a new Space still has to tell its person that other devices can be connected (docs/remote.md#a-new-space). Said
 * once: open from the first page of a Space nobody had used, over for good once it is answered or remote access is on.
 * A Space from before this has no row, and is never asked.
 */
export class RemoteOffer {
  constructor(private readonly db: Database) {
    db.exec("CREATE TABLE IF NOT EXISTS remote_offer (id INTEGER PRIMARY KEY CHECK (id = 1), open INTEGER NOT NULL)");
  }

  /** This Space is new. */
  begin(): void { this.db.query("INSERT INTO remote_offer (id, open) VALUES (1, 1) ON CONFLICT(id) DO NOTHING").run(); }
  open(): boolean { return this.db.query<{ open: number }, []>("SELECT open FROM remote_offer WHERE id = 1").get()?.open === 1; }
  end(): void { this.db.query("UPDATE remote_offer SET open = 0 WHERE id = 1").run(); }
}
