/**
 * A version's files written out as a folder: an agent's working copy (`<workDir>/<name>/`, which the
 * editor works in and `space pages export` fills by default) or any folder the owner names.
 */
import { mkdir, readdir, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { PageError } from "./errors.ts";
import type { Store } from "./store.ts";

/** Whether `dir` is a working copy: a folder inside `workDir`, not `workDir` itself. */
const isWorkingCopy = (dir: string, workDir: string) => {
  const inside = relative(workDir, dir);
  return inside !== "" && inside.split(/[\\/]/)[0] !== ".." && !isAbsolute(inside);
};

/** Refuses a folder the owner named that already holds something: an export never deletes what it did not write. */
export async function assertExportFolder(dir: string, workDir: string): Promise<void> {
  if (isWorkingCopy(dir, workDir)) return;
  const held = await readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw new PageError("folder_not_empty", 409, `${dir}: ${e.code === "ENOTDIR" ? "is a file" : e.message}`);
  });
  if (held.length) throw new PageError("folder_not_empty", 409, dir);
}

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
