/**
 * The client's files: read as text, written atomically (a temporary file, then a rename) and
 * readable by their owner only. The panel's last answers per Space (src/main/proxy.ts `ProxyCache`)
 * live under the cache folder, one file per request. No Electron here.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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

/** The panel's last answers of one Space, on disk. */
export class FileCache implements ProxyCache {
  constructor(readonly dir: string) {}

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
  }

  async clear(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
  }
}
