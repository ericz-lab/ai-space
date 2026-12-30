import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Workspace } from "../../workspace.ts";
import { createArchive, requireArchiveTools } from "./archive.ts";
import { listSnapshots } from "./catalog.ts";
import { selectRetained } from "./retention.ts";
import { stageSnapshot } from "./snapshot.ts";
import type { BackupStore } from "./store.ts";
import type { BackupTarget } from "./target.ts";
import { type BackupSpec, type Keep, type SnapshotManifest, archiveKey, sidecarKey, stamp } from "./types.ts";

/**
 * One backup run: stage → archive → upload → record → prune. Everything on
 * disk lives under `<workspace>/backups/<app>/` and is removed at the end,
 * success or failure; a lock file keeps two runs of one app apart.
 */

export type BackupDeps = {
  ws: Workspace;
  target: BackupTarget;
  store: BackupStore;
  log?: (message: string) => void;
  now?: () => Date;
};

export type BackupJob = {
  app: string;
  dataDir: string;
  spec: BackupSpec;
  appDir?: string;
  shallow?: boolean;
  /** More directories, copied whole as plain files under `files/<as>/` (ai-space's: the workspace memory and the built-in parts' files). */
  extra?: { dir: string; as: string }[];
  postgres?: { name: string; url: string }[];
  blobUrl?: string;
  /** false skips retention after the upload: the spec is a fallback, not the app's declared `keep:`. */
  prune?: boolean;
};

export type BackupResult = {
  key: string;
  at: string;
  bytes: number;
  sha256: string;
  entries: number;
  durationMs: number;
  skipped: string[];
  pruned: string[];
};

export function stagingRoot(ws: Workspace): string {
  return join(ws.home, "backups");
}

export async function runBackup(deps: BackupDeps, job: BackupJob): Promise<BackupResult> {
  requireArchiveTools();
  const log = deps.log ?? (() => {});
  const now = (deps.now ?? (() => new Date()))();
  const started = Date.now();
  const root = stagingRoot(deps.ws);
  const appRoot = join(root, job.app);
  const lock = join(root, `${job.app}.lock`);
  await mkdir(root, { recursive: true });
  await acquireLock(lock, job.app);
  const key = archiveKey(job.app, now);
  /** The archive is in the target but its sidecar is not: nothing would ever list or prune it. */
  let orphan = false;
  try {
    await rm(appRoot, { recursive: true, force: true }); // leftovers of a killed run
    const stageDir = join(appRoot, stamp(now));
    const archivePath = `${stageDir}.tar.zst`;

    const manifest = await stageSnapshot({ app: job.app, dataDir: job.dataDir, stageDir, spec: job.spec, appDir: job.appDir, shallow: job.shallow, extra: job.extra, postgres: job.postgres, blobUrl: job.blobUrl, now });
    log(`${job.app}: staged ${manifest.entries.length} entries`);
    const archive = await createArchive(stageDir, archivePath);
    await rm(stageDir, { recursive: true, force: true });
    const sidecar: SnapshotManifest = { ...manifest, key, archive };
    log(`${job.app}: archive ${formatBytes(archive.bytes)}, uploading to ${deps.target.url}${key}`);
    await deps.target.put(key, archivePath);
    orphan = true;
    await deps.target.putText(sidecarKey(key), JSON.stringify(sidecar, null, 2));
    orphan = false;
    const durationMs = Date.now() - started;
    await deps.store.record({ app: job.app, key, at: now.getTime(), bytes: archive.bytes, sha256: archive.sha256, status: "ok", durationMs, entries: manifest.entries.length });

    // The snapshot is safe and recorded; a prune that fails (a key without delete permission) leaves old ones for the next run.
    const pruned = job.prune === false ? [] : await pruneApp(deps, job.app, job.spec.keep).catch((e) => (log(`${job.app}: prune failed: ${(e as Error).message}`), []));
    if (job.prune === false) log(`${job.app}: retention skipped`);
    if (pruned.length) log(`${job.app}: pruned ${pruned.length} old snapshot(s)`);
    return { key, at: manifest.at, bytes: archive.bytes, sha256: archive.sha256, entries: manifest.entries.length, durationMs, skipped: manifest.skipped, pruned };
  } catch (e) {
    const error = (e as Error).message ?? String(e);
    if (orphan) await deps.target.delete(key).catch((r) => log(`${job.app}: ${key} without a sidecar could not be deleted: ${(r as Error).message}`));
    await deps.store.record({ app: job.app, key, at: now.getTime(), bytes: 0, sha256: "", status: "error", error, durationMs: Date.now() - started, entries: 0 })
      .catch((r) => log(`${job.app}: the failed run could not be recorded: ${(r as Error).message}`));
    throw e;
  } finally {
    await rm(appRoot, { recursive: true, force: true });
    await rm(lock, { force: true });
  }
}

/**
 * Delete the snapshots retention does not keep, and the rows of failed runs older than the oldest one kept.
 * Only keys with a sidecar in this module's format are candidates.
 */
export async function pruneApp(deps: BackupDeps, app: string, keep: Keep): Promise<string[]> {
  const refs = await listSnapshots(deps.target, app);
  const candidates = [];
  for (const r of refs) {
    const row = await deps.store.get(r.key);
    candidates.push({ key: r.key, at: r.at.getTime(), failed: row?.verifyOk === false, verified: row?.verifyOk === true });
  }
  const { drop } = selectRetained(candidates, keep);
  for (const key of drop) {
    await deps.target.delete(key);
    await deps.target.delete(sidecarKey(key));
    await deps.store.remove(key);
  }
  const kept = candidates.filter((c) => !drop.includes(c.key)).map((c) => c.at);
  if (kept.length) await deps.store.removeFailed(app, Math.min(...kept));
  return drop;
}

/** Create the lock file, or fail when a live run holds it; a dead run's lock is taken over. */
async function acquireLock(lock: string, app: string): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // `wx` creates the file only when it does not exist: of two runs started together, one wins.
      await writeFile(lock, String(process.pid), { flag: "wx" });
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let pid = 0;
    let age = 0;
    try {
      pid = Number((await readFile(lock, "utf8")).trim());
      age = Date.now() - (await stat(lock)).mtimeMs;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      continue; // released meanwhile
    }
    if (pid && alive(pid) && !(await startedAfter(pid, age))) throw new Error(`backup of ${app} is already running (pid ${pid})`);
    // An empty lock is a run between creating the file and writing its pid, unless it is old.
    if (!pid && age < 60_000) throw new Error(`backup of ${app} is already running`);
    await rm(lock, { force: true }); // left by a run that was killed
  }
  throw new Error(`backup of ${app} is already running`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the process runs for less time than the lock exists: it was then only given the number of
 * the run that made the lock, after a crash or a restart of the machine. False when `ps` does not say
 * (Windows has none).
 */
async function startedAfter(pid: number, lockAgeMs: number): Promise<boolean> {
  if (process.platform === "win32") return false;
  try {
    const out = await new Response(Bun.spawn(["ps", "-o", "etime=", "-p", String(pid)], { stdin: "ignore", stdout: "pipe", stderr: "ignore" }).stdout).text();
    const parts = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(out.trim()); // [[days-]hours:]minutes:seconds
    if (!parts) return false;
    const [days, hours, minutes, seconds] = parts.slice(1).map((n) => Number(n ?? 0)) as [number, number, number, number];
    const ranMs = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
    return ranMs + 5_000 < lockAgeMs;
  } catch {
    return false;
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  // By the rounded figure: one byte under a megabyte is 1.0 MB, not 1024.0 KB.
  const kb = (n / 1024).toFixed(1);
  if (Number(kb) < 1024) return `${kb} KB`;
  const mb = (n / 1024 / 1024).toFixed(1);
  if (Number(mb) < 1024) return `${mb} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
