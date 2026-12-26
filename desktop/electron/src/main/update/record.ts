/**
 * The files of a hand-over from one version of the client to the next, in `<config>/update/`
 * (docs/electron-desktop.md#updates): `record.json` (core/update.ts `UpdateRecord`), `up`, which the new
 * client writes once it came up, `said`, how native/posix/swap.sh got on, and the copy of that script
 * that runs. Written at once, not queued: the client is quitting, or may not live long.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRecord, type UpdateRecord } from "../../core/update.ts";

const read = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

export class Records {
  readonly up: string;
  readonly said: string;
  private readonly file: string;

  constructor(readonly dir: string) {
    this.up = join(dir, "up");
    this.said = join(dir, "said");
    this.file = join(dir, "record.json");
  }

  get(): UpdateRecord {
    return readRecord(read(this.file));
  }

  put(r: UpdateRecord): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(r), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  outcome(): string {
    return (read(this.said) ?? "").trim();
  }

  /** The new client came up: whoever waits for it can go. */
  sayUp(): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.up, "");
  }

  /** Ready for a hand-over: nothing left of the last one, and the script in a place that is not replaced. */
  begin(script: string): string {
    mkdirSync(this.dir, { recursive: true });
    for (const f of [this.up, this.said]) rmSync(f, { force: true });
    const own = join(this.dir, "swap.sh");
    // Out of the app's archive, where a shell could not read it.
    writeFileSync(own, readFileSync(script), { mode: 0o700 });
    return own;
  }
}
