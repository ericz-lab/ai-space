/**
 * Where page files live: one file per object under a directory on local disk, named by its
 * sha256. Objects never change once written, so there is nothing to invalidate.
 */
import { mkdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export interface ObjectStore {
  put(sha: string, bytes: Uint8Array): Promise<void>;
  /** `null` when the object is missing. */
  get(sha: string): Promise<Uint8Array | null>;
  delete(sha: string): Promise<void>;
}

const SHA = /^[0-9a-f]{64}$/;
function checkSha(sha: string) {
  if (!SHA.test(sha)) throw new Error(`not a sha256: ${sha}`);
}

export function sha256(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

export class DiskObjects implements ObjectStore {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }
  private path(sha: string) {
    checkSha(sha);
    return join(this.dir, sha);
  }
  async put(sha: string, bytes: Uint8Array) {
    const tmp = `${this.path(sha)}.${process.pid}.tmp`;
    await Bun.write(tmp, bytes);
    renameSync(tmp, this.path(sha));
  }
  async get(sha: string) {
    const f = Bun.file(this.path(sha));
    return (await f.exists()) ? new Uint8Array(await f.arrayBuffer()) : null;
  }
  async delete(sha: string) {
    try {
      unlinkSync(this.path(sha));
    } catch {
      // already gone
    }
  }
}

/** For tests. */
export class MemoryObjects implements ObjectStore {
  map = new Map<string, Uint8Array>();
  async put(sha: string, bytes: Uint8Array) {
    this.map.set(sha, bytes);
  }
  async get(sha: string) {
    return this.map.get(sha) ?? null;
  }
  async delete(sha: string) {
    this.map.delete(sha);
  }
}
