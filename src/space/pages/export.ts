/**
 * A version's files written out as a folder: an agent's working copy (`<workDir>/<name>/`, which the
 * editor works in and `space pages export` fills by default) or any folder the owner names.
 */
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PageError } from "./errors.ts";
import type { Store } from "./store.ts";

/** Replaces what `dir` held with the files of version `num` (the current one by default); returns the version and the count. */
export async function exportVersion(store: Store, name: string, dir: string, num?: number): Promise<{ version: number; files: number; missing: string[] }> {
  const found = store.files(name, num);
  if (!found) throw new PageError(store.get(name) ? "version_not_found" : "not_found", 404, num === undefined ? name : `${name}@${num}`);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  let files = 0;
  const missing: string[] = [];
  for (const [path, entry] of Object.entries(found.files)) {
    const bytes = await store.objects.get(entry.sha);
    if (!bytes) {
      missing.push(path);
      continue;
    }
    const file = join(dir, path);
    await mkdir(dirname(file), { recursive: true });
    await Bun.write(file, bytes);
    files++;
  }
  return { version: found.num, files, missing };
}
