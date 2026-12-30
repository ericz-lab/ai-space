/**
 * A version's files written out as a folder: the working copy `space pages export` fills by default
 * (`<workDir>/<name>/`), any folder the owner names, or a comment's own copy (`<workDir>/<name>@<message>-<random>/`).
 */
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { PageError } from "./errors.ts";
import { sha256 } from "./objects.ts";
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

/**
 * The page's current files in a new folder of their own, for the turn message `id` starts. Nothing is
 * replaced, so it does not matter who is working in the page's other folders, nor whether the turn is
 * taken in the end. `@` cannot be in a page's name.
 */
export async function exportCopy(store: Store, name: string, workDir: string, id: number): Promise<string> {
  await mkdir(workDir, { recursive: true });
  const dir = await mkdtemp(join(workDir, `${name}@${id}-`));
  try {
    await exportVersion(store, name, dir);
  } catch (e) {
    await dropCopy(dir);
    throw e;
  }
  return dir;
}

/** Removes a copy nobody was given. */
export async function dropCopy(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch((e: Error) => console.error(`[pages] ${dir}: ${e.message}`));
}

/** Whether `dir` holds exactly the files of a version the page still has, so that removing it loses nothing. */
async function isPublished(store: Store, name: string, dir: string): Promise<boolean> {
  const held = new Map<string, string>();
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (e.isDirectory()) continue;
    if (!e.isFile()) return false;
    const file = join(e.parentPath, e.name);
    held.set(relative(dir, file).split(sep).join("/"), sha256(await Bun.file(file).bytes()));
  }
  return store.versions(name).some((v) => {
    const files = Object.entries(store.files(name, v.num)?.files ?? {});
    return files.length === held.size && files.every(([path, f]) => held.get(path) === f.sha);
  });
}

/** The message a folder in the work directory was made for, when it is a copy of page `name` (exportCopy). */
function copyFor(name: string, entry: string): number | null {
  const id = entry.startsWith(`${name}@`) ? /^(\d+)-/.exec(entry.slice(name.length + 1))?.[1] : undefined;
  return id ? Number(id) : null;
}

/**
 * The copies of a page that is to be deleted: `published` lose nothing with it; `kept` hold something that
 * is in no version, or the turn `running` is at work there. Asked before the deletion, which takes the versions.
 */
export async function copiesOf(store: Store, name: string, workDir: string, running?: number): Promise<{ published: string[]; kept: string[] }> {
  const out = { published: [] as string[], kept: [] as string[] };
  const entries = await readdir(workDir).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") console.error(`[pages] ${workDir}: ${e.message}`);
    return [];
  });
  for (const entry of entries.sort()) {
    const id = copyFor(name, entry);
    if (id === null) continue;
    const dir = join(workDir, entry);
    // One that cannot be read is not known to hold nothing.
    const safe = id !== running && (await isPublished(store, name, dir).catch(() => false));
    out[safe ? "published" : "kept"].push(dir);
  }
  return out;
}

/** Removes the copies made for the messages `ids`, but for those with something unpublished in them and the one `keep` is in. */
export async function tidyCopies(store: Store, name: string, workDir: string, ids: Set<number>, keep?: string): Promise<void> {
  for (const entry of await readdir(workDir)) {
    const id = copyFor(name, entry);
    const dir = join(workDir, entry);
    if (id === null || !ids.has(id) || keep === dir || keep?.startsWith(dir + sep)) continue;
    if (await isPublished(store, name, dir)) await dropCopy(dir);
  }
}
