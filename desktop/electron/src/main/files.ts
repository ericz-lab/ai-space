/**
 * The client's files: read as text, written atomically (a temporary file, then a rename) and
 * readable by their owner only. The panel's last answers per Space (src/main/proxy.ts `ProxyCache`)
 * live under the cache folder, one file per request. No Electron here.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CachedAnswer, ProxyCache } from "./proxy.ts";

export async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

export async function writeAtomic(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, path);
}

/** One JSON file; every write queued after the one before, so two saves never interleave. */
export class JsonFile<T> {
  private queue: Promise<void> = Promise.resolve();
  constructor(readonly path: string) {}

  async read(): Promise<string | undefined> {
    return readText(this.path);
  }

  write(value: T | string): Promise<void> {
    const text = typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`;
    this.queue = this.queue.then(() => writeAtomic(this.path, text)).catch(() => {});
    return this.queue;
  }
}

/** What one Space's answers may take on disk. */
export const CACHE_MAX_BYTES = 100 * 1024 * 1024;

/**
 * The panel's last answers of one Space, on disk. Past `maxBytes` those written longest ago are dropped, down
 * to four fifths of it: an address that changes with a version would leave its old picture behind for good.
 * An answer the panel still asks for is written again each time it comes, so it is not among them.
 */
export class FileCache implements ProxyCache {
  /** The folder's size as last measured, with what was written since; undefined before the first write. */
  private bytes: number | undefined;
  private trimming: Promise<void> | undefined;

  constructor(
    readonly dir: string,
    private readonly maxBytes = CACHE_MAX_BYTES,
  ) {}

  private file(key: string) {
    return join(this.dir, createHash("sha256").update(key).digest("hex").slice(0, 32));
  }

  async get(key: string): Promise<CachedAnswer | undefined> {
    try {
      const meta = JSON.parse(await readFile(`${this.file(key)}.json`, "utf8")) as { at: number; status: number; type: string; key: string };
      if (meta.key !== key) return undefined;
      const body = new Uint8Array(await readFile(`${this.file(key)}.bin`));
      return { at: meta.at, status: meta.status, type: meta.type, body };
    } catch {
      return undefined;
    }
  }

  async put(key: string, a: CachedAnswer): Promise<void> {
    await writeAtomic(`${this.file(key)}.bin`, a.body);
    await writeAtomic(`${this.file(key)}.json`, JSON.stringify({ at: a.at, status: a.status, type: a.type, key }));
    if (this.bytes !== undefined) this.bytes += a.body.byteLength;
    if (this.bytes === undefined || this.bytes > this.maxBytes) await (this.trimming ??= this.trim().finally(() => (this.trimming = undefined)));
  }

  /** Measures the folder and drops the oldest answers when it is too large. */
  private async trim(): Promise<void> {
    const answers = new Map<string, { names: string[]; bytes: number; written: number }>();
    let total = 0;
    for (const name of await readdir(this.dir).catch(() => [])) {
      const s = await stat(join(this.dir, name)).catch(() => undefined);
      if (!s?.isFile()) continue;
      // One answer's files (its body, its facts, a half-written one left by a crash) go together.
      const id = name.split(".")[0]!;
      const a = answers.get(id) ?? { names: [], bytes: 0, written: 0 };
      a.names.push(name);
      a.bytes += s.size;
      a.written = Math.max(a.written, s.mtimeMs);
      answers.set(id, a);
      total += s.size;
    }
    if (total > this.maxBytes) {
      for (const a of [...answers.values()].sort((x, y) => x.written - y.written)) {
        if (total <= this.maxBytes * 0.8) break;
        for (const name of a.names) await rm(join(this.dir, name), { force: true });
        total -= a.bytes;
      }
    }
    this.bytes = total;
  }

  async clear(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
    this.bytes = undefined;
  }
}
