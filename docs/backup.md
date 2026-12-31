# Backup design

The backup module is the third part of the storage service (see [storage.md](storage.md)): after "where does an app keep its data" comes "what happens when the machine is gone". This document is the reference for what `src/space/storage/backup/` does and why.

Status: implemented. Snapshots, retention, the weekly verification, `restore`, the API and the panel's Backups list are in place. The PostgreSQL path (`pg_dump` / `pg_restore --list`) is coded but not exercised until a workspace uses postgres; client-side encryption is not done.

## What it replaces

The pattern this module replaces is a shell script on a cron timer: find every `*.db` under the workspace, snapshot each with `sqlite3 .backup` into a staging directory, `rclone sync` the directory to one of seven weekday slots in a bucket, append a line to a log file. It worked, and it had four gaps that shape the design:

1. **Overwriting slots**: a snapshot lived for exactly seven days. A corruption noticed on day eight was permanent.
2. **Nothing but databases**: JSON state files, chat sessions and uploaded images next to the databases were not copied.
3. **Nobody looked**: a snapshot that failed to open would have been found on the day it was needed.
4. **Invisible**: the last run's result lived in a log file on the machine, not in the panel with the other tasks.

## Goals and non-goals

Goals:

- Every app with data under `<workspace>/data/<app>/` is backed up without declaring anything. Opting out is a manifest line; opting in is not required.
- One snapshot is one object: an app's databases, its state files and a manifest of what is inside, in one archive that can be restored on a machine that has never seen the workspace.
- Retention keeps history, not slots. Recent days, recent weeks, recent months.
- Snapshots are verified on a schedule, and restore is a command that is exercised before it is needed.
- Backups are scheduler tasks, so they show in the panel, back off, and alert like every other task.
- No new binaries beyond what a server has: `tar`, `zstd`; the S3 client is Bun's.

Non-goals:

- Continuous replication or point-in-time recovery. The unit is a snapshot on a schedule.
- Copying S3 blob stores. They are already off the machine; a bucket-to-bucket copy is a bucket feature, not this module's.
- Backing up the workspace `.env`. Secrets come from the password manager.
- Encrypting snapshots at rest. The bucket's own encryption applies; client-side encryption can be added later as a step in the pipeline.

## Overview

```
scheduler task (command)
   │  bun <space>/src/index.ts backup <app>
   ▼
snapshot ──► stage ──► archive ──► upload ──► record ──► prune
   │            │          │          │          │          │
   │            │          │          │          │          └─ delete snapshots beyond the keep counts (only ones with a sidecar)
   │            │          │          │          └─ backups table in space.db + <key>.json sidecar next to the object
   │            │          │          └─ Bun S3Client (multipart) or a directory, per SPACE_BACKUP_URL
   │            │          └─ tar | zstd of the staging dir; sha256 of the result
   │            └─ <workspace>/backups/<app>/<stamp>/  (same disk: a full disk fails before any upload)
   └─ VACUUM INTO for each SQLite file; copy of every other file in the data dir
```

Four subcommands and two scheduled tasks:

| Piece | Kind | Purpose |
| --- | --- | --- |
| `backup <app>` | CLI | Snapshot, archive, upload, record, prune one app (`space` for ai-space's own `space.db`, the files its built-in parts keep, and the workspace memory). |
| `backup`, one task per app | scheduler `command` task, source `manifest`, name `backup` | Runs the CLI on the app's schedule. Contributed by the backup module when the manifest syncs; the app does not declare it. |
| `backup-verify` | CLI and a weekly task owned by `space` | Downloads the newest snapshot of every app, opens it, records the result. Fails when any app has no successful snapshot in the last two days; skips an app whose backup task is disabled. |
| `backups [<app>] [--target]` | CLI | Lists snapshots (queries the running Space HTTP API by default; `--target`, or `space backup ls [<app>] --target`, reads target sidecars directly without `space.db` or a running Server). |
| `restore <app>` | CLI | Fetches a snapshot and unpacks it into a directory or in place. |

`space` is a reserved app name: it holds ai-space's own tasks and its own snapshot. A manifest may not use it, and may not declare a task named `backup` unless it sets `backup: false`.

## What goes into a snapshot

For app `<app>` with data dir `D = <workspace>/data/<app>/`, the archive holds:

| Archive path | Source | Method |
| --- | --- | --- |
| `databases/<rel>.db` | Every `*.db` in `D`, at any depth, whether or not it is in the storage inventory. | `VACUUM INTO` through `bun:sqlite`. Consistent under WAL, no writer lock, output already compacted; rows that are still in the WAL are in the copy. `-wal`, `-shm` and `-journal` files are never copied. A `.db` that turns out not to be SQLite is copied as a plain file and noted; one that is SQLite and cannot be copied (locked for longer than `busy_timeout`, damaged) fails the snapshot. |
| `databases/<name>.pgdump` | Inventory rows with backend `postgres`. | `pg_dump -Fc`. The run fails with a clear message when `pg_dump` is missing. |
| `files/<rel>` | Everything else in `D`, recursively. | Plain copy, links followed (one back to a folder it is in is skipped, with a note). Built-in excludes: `blobs/`, `notify/` (image cache the notify service rebuilds), `.snapshot/` (what a restore leaves behind), `space.env` (regenerated on sync; holds the app token and S3 credentials), `*.db-wal`, `*.db-shm`, `*.db-journal`, `*.log`, `*.lock`, `.DS_Store`, plus the manifest's `backup.exclude`. |
| `blobs/<rel>` | `D/blobs/`, the filesystem blob store. | Only when `backup.include` lists `blobs`. Default off: it can be large, and apps that need it opt in. An S3 blob store is never copied; its URL is recorded in the manifest so a restore knows where the objects live. |
| `space.yaml` | The app manifest at snapshot time. | Copy. |
| `manifest.json` | Generated. | Every entry above with kind, size and sha256; the excludes in force; notes on what was skipped; the blob URL. |

The source database is opened read-write but never written: a read-only handle cannot create the `-shm` file a WAL database needs, so it fails on a database whose owner closed cleanly.

`space` (ai-space itself) is snapshotted the same way with `D = <workspace>/data/`, top level only: `space.db`, since every app directory is its own snapshot. Two directories there are no app's but ai-space's own, and hold files that rows of `space.db` name: `pages/` (W-Pages, [pages.md](pages.md)) and `orders/images/` (the orders' screenshots, [orders.md](orders.md)). They go in whole, as `files/pages/` and `files/orders/images/`; a built-in part that begins to keep files of its own is added to `SPACE_FILES` in `cli.ts`. A file that is deleted while the snapshot is made is left out and noted. Beside them goes the workspace memory, `<workspace>/memory/` whole (its `local/` and, on a hub, its git history included), as `files/memory/` ([app-spec.md](app-spec.md#memory-on-several-machines)). The running ai-space writes `space.db` while the backup process reads it; `VACUUM INTO` takes a read transaction, which never blocks a WAL writer. The index write from the subprocess waits `busy_timeout` like every other connection.

## Archive and upload

Staging is `<workspace>/backups/<app>/<stamp>/`, on the same disk as the data on purpose: a full disk fails the snapshot before an upload starts, so no half-written object ever exists. The archive is `tar -cf - . | zstd -q -T0`, both spawned as the system binaries (GNU or BSD tar, any zstd; `setup` checks for them). The sha256 is computed by streaming the finished file. Staging and the archive are removed after the run, success or failure; a lock file keeps two runs of one app apart, and a lock left by a dead process is ignored, also when its number belongs to another process by now (one younger than the lock; not told apart on Windows).

Upload goes to `SPACE_BACKUP_URL`:

| Value | Behaviour |
| --- | --- |
| `s3://<bucket>/<prefix>/` | Bun's `S3Client` with the workspace `SPACE_S3_*` credentials; large files stream as multipart. Default when S3 is configured and `SPACE_S3_BUCKET` is set: `s3://<SPACE_S3_BUCKET>/backups/<SPACE_NAME>/` (the machine name, hostname when unset). |
| `file:///abs/dir/` | A directory on this machine or a mounted volume. Useful for a first run and for tests. Boot logs a warning that a same-machine copy is not a backup. |
| unset, or `off` | Backups are off (`off` also where `SPACE_S3_*` would give a default), an optional extension like the others: boot logs it, no backup or verification task is registered, `GET /api/backups` answers `enabled: false`, and the clients' settings show no backup status (the panel says they are off). Settings → Backups turns them on at once ([Settings](#settings)); after an edit of `.env` by hand, a restart does. |

Object keys:

```
<prefix>/<app>/<yyyy-mm-ddThh-mm-ssZ>.tar.zst
<prefix>/<app>/<yyyy-mm-ddThh-mm-ssZ>.json        the snapshot manifest again, as a sidecar
```

## Several machines

App names are per machine (see [peers.md](peers.md)): every space has a `space` app, and two machines can both run a `media`. Snapshot keys carry only the app name, so two machines writing into one prefix would mix their snapshots, and each machine's prune, verify and restore would see the other's. The rule is therefore **one prefix per machine**. The default target builds it in (`backups/<SPACE_NAME>/`); an explicit `SPACE_BACKUP_URL` must differ per machine, which is also what to set when a machine's snapshots already live under an older, flat prefix. Sharing the bucket and the credentials is fine; sharing the prefix is not. A restore on another machine names the source prefix explicitly: `SPACE_BACKUP_URL=s3://<bucket>/backups/<other>/ bun src/index.ts restore <app> --to <dir>`.

The sidecar makes the target self-describing: `backups`, `backup-verify` and `restore` read sidecars, so they work on a fresh machine before `space.db` has been restored. Only keys in exactly this shape are ever listed, verified, pruned or restored; anything else under the prefix is left alone, which is what makes it safe to point `SPACE_BACKUP_URL` at a prefix that already holds other files. The `backups` table in `space.db` indexes the same information for the API and the panel, and verification indexes a sidecar it did not write.

## Schedule and retention

A `backup` task is registered for every app when its manifest syncs, and for `space` at boot. Defaults, all overridable in `space.yaml`:

```yaml
backup:                       # optional; every key optional
  schedule: "0 3 * * *"       # cron; default: SPACE_BACKUP_SCHEDULE with a per-app minute
  timezone: UTC
  timeout: 90m                # this app's task timeout; default SPACE_BACKUP_TIMEOUT_MIN
  keep: { daily: 1, weekly: 1, monthly: 1 }
  include: [databases, files] # add "blobs" for a filesystem blob store
  exclude: ["cache/", "*.tmp"] # gitignore-style, relative to the data dir
# backup: false               # opt out; nothing of this app is copied
```

The default schedule spreads apps over the hour: `SPACE_BACKUP_SCHEDULE` gives the hour (`0 3 * * *`), and each app gets a minute derived from a hash of its name. A default whose minute field is not a plain number (`*/30 3 * * *`) is used as written. The panel shows the exact time on the task.

Retention is counted, not dated, so a machine that was off for a week does not throw away everything on its first run back. After every successful upload, prune keeps, for that app:

- the newest `daily` snapshots,
- the first snapshot of each of the newest `weekly` ISO weeks,
- the first snapshot of each of the newest `monthly` months,
- the newest snapshot that passed verification,

and deletes the rest, archive and sidecar together; the index rows of failed runs older than the oldest snapshot kept go too. One snapshot can satisfy more than one slot, so the default keeps at most 3 snapshots per app: the newest, the first of this week and the first of this month. A restore can therefore go back to the start of the month at most. Every snapshot is a full copy, so an app costs its size times that count in the bucket; an app that needs more history sets a larger `keep`. A snapshot that failed verification never fills a slot and is dropped, unless it is the only one left. The newest verified snapshot is kept because a new snapshot can fill every slot alone (with the default counts, the first run of a week that is also the first of a month) before any verification has opened it. When a run cannot find the app's manifest while some `space.yaml` in the workspace fails to parse (it may be this app's, half-edited), the snapshot is taken with the default spec but nothing is pruned, so a temporarily broken file never costs snapshots the app's own `keep` would have held.

The task is a `command` target, so the scheduler's timeout (`SPACE_BACKUP_TIMEOUT_MIN`, default 30), backoff and concurrency limit apply. An app whose snapshot is large, or a machine with a slow upload, sets its own `backup.timeout` (between `1m` and `24h`) rather than raising the workspace value for every app; giving it a `schedule` away from the default hour also keeps its upload from sharing the line with the others. A backup that overruns is killed; the next run removes what it left in staging. `SPACE_NOTIFY_TASKS` alerts after three failures in a row, as for every task.

## Verification

`backup-verify` runs weekly (`SPACE_BACKUP_VERIFY_SCHEDULE`, default `0 5 * * 1`), owned by `space`. For `space` and every app with a data directory whose manifest does not opt out, it:

1. Reads the newest sidecar. Fails the app when there is none, or when the snapshot is older than `SPACE_BACKUP_MAX_AGE_HOURS` (default 48); a snapshot that is only old is still checked, and its age is not held against it.
2. Downloads the archive and checks its sha256 against the sidecar.
3. Unpacks it and compares the files with the manifest inside: nothing missing, nothing extra.
4. Opens each SQLite copy and runs `PRAGMA integrity_check`; runs `pg_restore --list` on each postgres dump; re-hashes every other file.
5. Records the snapshot's verdict in the `backups` table and rewrites the sidecar with a `verify` field: failed when a check found a defect, ok only when every check that applies ran and passed. When the host kept a check from running (the download failed, `pg_restore` is not on `PATH`) and nothing was found, the app fails but the stored verdict is left as it was.

An app whose `backup` task the person disabled (`space task disable <id>`; `space task show` says `enabled no`) has no fresh snapshot on purpose, so verifying every app skips it and prints `skip <app>  its backup task is disabled; not verified`, counted in the last line (`3/3 apps verified, 1 skipped`); it does not fail the run. An app named on the command line (`backup-verify <app>`) is verified whatever its task says.

One failing app fails the task, with every app's result in the run output. Verification reads the target's sidecars, so a snapshot written by another machine is indexed and checked too.

## Restore

```
bun src/index.ts backups [<app>]                                 list snapshots (via the running Space HTTP API)
bun src/index.ts backups [<app>] --target                        list snapshots directly from target sidecars (no space.db or running Server; also `space backup ls [<app>] --target`)
bun src/index.ts restore <app> [--at <time>] --to <dir>          unpack only
bun src/index.ts restore <app> [--at <time>] --in-place [--stopped]
```

`--at` takes the stamp form (`2026-09-05T03-00-00Z`) or ISO time; the default is the newest snapshot. Every restore checks the archive's sha256 against the sidecar first.

`--to` unpacks into a directory in the data-dir layout (`databases/` and `files/` at the top, `blobs/` under `blobs/`, the snapshot's own `space.yaml` and `manifest.json` under `.snapshot/`) and stops. It is the path for inspecting old data, for moving an app to another machine, and for the round-trip check after a first backup.

`--in-place` replaces `<workspace>/data/<app>/`:

1. Stops the app through `SPACE_SERVICE_STOP` when that is configured; otherwise the operator stops it and passes `--stopped`.
2. Unpacks into `<workspace>/data/<app>.restoring/` next to the current directory and copies the current `space.env` in (mode 0600; it is regenerated on the next sync anyway). A failure here (a full disk: the archive, the unpacked copy and the live data exist at once) removes `.restoring` and leaves the data directory untouched.
3. Moves the current directory to `<workspace>/data/<app>.pre-restore-<stamp>/`, which ai-space never deletes, and the restored copy into its place; if that second move fails, the current directory is moved back. When the snapshot holds no blobs (they are opt-in), the current `blobs/` directory is moved back from the aside directory into the restored one, so a filesystem blob store is not left behind.
4. Prints the start step. Starting is the operator's, because ai-space does not own the unit.

Under `SPACE_SUPERVISOR=space`, `SPACE_SERVICE_STOP` is disallowed, so `--in-place` uses `space app stop <app>`, then `restore <app> --in-place --stopped`, then `space app start <app>`.

A postgres dump is unpacked, not loaded; the command prints the `pg_restore` line to run. `space` refuses `--in-place`: its snapshot is copied back by hand while ai-space is stopped: `space.db`, `pages/` and `orders/images/` of the restored directory into `<workspace>/data/`, and `memory/` to `<workspace>/memory/`.

There is no restore route in the API. Replacing live data stays a terminal action with the machine's own credentials.

## API and panel

```
GET  /api/backups                every app with a backup task or a snapshot: last snapshot, last ok, last verified, next run; `stale` = the last good snapshot is older than SPACE_BACKUP_MAX_AGE_HOURS and a task should have refreshed it; `retired` = no task will run (the app left the workspace, opted out, or its backup task is disabled), never stale, snapshots kept as history
GET  /api/apps/:app/backups      one app's snapshots from the index, newest first
POST /api/apps/:app/backups      run the app's backup task now (bearer token)
```

The panel's Status section lists every app under Backups with the age of its last successful snapshot, red when older than `SPACE_BACKUP_MAX_AGE_HOURS`; the tooltip carries the last error, the verification result and the next run. The tasks drawer shows the `backup` tasks themselves.

## Settings

Settings → Backups chooses the target in the browser (`settings.ts`, `src/web/BackupSettings.tsx`): off, an S3-compatible bucket, or a directory on the Server's machine. `.env` stays the source of truth; the page edits it and the running Server follows without a restart.

```
GET  /api/backups/settings        the target in force; whether keys are set and the last four characters of the key id, never a key
POST /api/backups/settings/test   {kind: "dir", dir} or {kind: "s3", endpoint, region, bucket, prefix, accessKeyId, secretAccessKey}
PUT  /api/backups/settings        the same, or {kind: "off"}
POST /api/backups/run             snapshot every app now, one after another
```

All four are the Space's manager's only (`auth/manager.ts`): no app, agent turn or other Space may move the backups.

- **Tested first.** Test and save both write, read, list and delete one small object (`.space-test-<uuid>`), since a run, its verification and its retention need all four. A target that fails is not saved.
- **Keys of its own.** Keys typed in the page go to `SPACE_BACKUP_S3_*`. `SPACE_S3_*` is what the apps' S3 blob stores run on, so the page never changes it; while the target is on that same account, no second copy of the keys is written. Empty key fields keep the ones in force.
- **A directory must exist** and lie outside the workspace. A missing one is refused rather than created, because the path of a disk that is not mounted would become a folder on this one. The page says so when it is on the workspace's own disk.
- **A new target starts empty.** Snapshots stay in the old one and are not moved. The `backups` index is cleared and read again from the new target's sidecars, so the status never counts a snapshot that is elsewhere, and every app is backed up once right away.
- **A running backup is waited for** (30 seconds, then the change is refused), or it would be recorded under the wrong target.
- A variable set outside `.env` (the service's unit) wins after every restart, so the page shows it and changes nothing.

Sending snapshots to another connected machine is not offered; mount its disk, or run S3-compatible storage there.

## Configuration

```
SPACE_BACKUP_URL              s3://<bucket>/<prefix>/ or file:///dir/; default s3://<SPACE_S3_BUCKET>/backups/<SPACE_NAME>/ when S3 is configured
SPACE_BACKUP_S3_*              ENDPOINT, REGION, ACCESS_KEY_ID, SECRET_ACCESS_KEY of an account for backups alone; default SPACE_S3_*
SPACE_BACKUP_SCHEDULE         hour of the per-app backup tasks;   default "0 3 * * *"
SPACE_BACKUP_VERIFY_SCHEDULE  the weekly verify task;              default "0 5 * * 1"
SPACE_BACKUP_MAX_AGE_HOURS    verify fails an app older than this; default 48
SPACE_BACKUP_TIMEOUT_MIN      task timeout in minutes, unless the app sets backup.timeout; default 30 (verify: twice it)
```

`SPACE_BACKUP_S3_*`, else `SPACE_S3_*`, supply the credentials for an `s3://` target. All of it lives in the workspace `.env`; nothing in a manifest names a bucket or a key.

## Module layout

```
src/space/storage/backup/
├── types.ts      BackupSpec, Keep, SnapshotManifest, SnapshotEntry, BackupRecord; key and stamp helpers
├── spec.ts       parse `backup:` (absent, bool or mapping), defaults, per-app minute, scheduleFor
├── snapshot.ts   stage one app: VACUUM INTO, pg_dump, file copy with the exclude matcher, manifest.json
├── archive.ts    tar | zstd, extract, unpackedFiles, hashFile
├── config.ts     which target and account the environment names
├── settings.ts   Settings → Backups: read, test, change the target, back up every app
├── target.ts     BackupTarget interface; FileTarget and S3Target (Bun S3Client)
├── catalog.ts    listSnapshots / readSidecar: what the target holds
├── store.ts      the backups table in space.db; summary for the API; index a foreign sidecar
├── retention.ts  pure: selectRetained(candidates, keep)
├── run.ts        runBackup: stage → archive → upload → record → prune; the lock; pruneApp
├── verify.ts     verifyApp / verifyAll, integrityCheck
├── restore.ts    restoreSnapshot, materialize (archive layout → data dir)
├── tasks.ts      backupTask(app, spec) and spaceManifest(): the scheduler tasks
├── api.ts        the three routes
├── cli.ts        the four subcommands
└── index.ts      barrel
```

How it hooks into what exists:

- `index.ts` `provision()` runs for every manifest before the scheduler syncs it and returns the contributed `backup` task; `Scheduler.syncManifest(manifest, extra)` treats it as a manifest task, so it is keyed `app + "backup"`, orphaned when the app goes, and overridable from the panel like any other.
- At boot the scheduler syncs a synthetic manifest for `space` with its `backup` and `backup-verify` tasks, as a built-in app: a workspace sync (`POST /api/apps/sync`) forgets apps whose directory lost its manifest, and must not forget this one.
- Every task's command is the absolute bun binary and entry file (`process.execPath`, `import.meta.path`), run in the ai-space checkout with `SPACE_HOME` pinned, so the subprocess finds the same workspace the scheduler uses.
- `setup` checks for `tar` and `zstd` and mentions the default target in its S3 section.

Tests: `spec`, `retention` and `tasks` are unit-tested, and `target` retries against a fake endpoint that drops connections; `backup.test.ts` runs the whole pipeline on a temporary workspace with a live WAL database against a `FileTarget`, including verification of a tampered archive, of a stale but intact snapshot and of a check the host cannot run, prune after a failed verification and after a prune that fails, an archive whose sidecar upload failed, `--to` on a fresh workspace, and `--in-place`, also one whose unpack fails.

## Failure modes considered

| Situation | Behaviour |
| --- | --- |
| Disk full | `VACUUM INTO` or the copy fails inside staging; nothing uploaded, live data untouched, task fails. |
| Upload interrupted | No sidecar, so nothing lists it; the error row and the task failure are visible. When the archive went up but its sidecar did not, the run deletes the archive again (best effort, logged when that fails too). A stray archive without a sidecar that this run did not write is never touched. |
| Prune fails after an upload | A key without delete permission, say: logged, the run and its row stay ok, and the old snapshots wait for the next prune. |
| Two backups of one app at once | The scheduler never runs one task concurrently with itself; the CLI takes a lock file and exits with a message. A lock from a dead process is ignored. |
| `space.db` locked by the running ai-space | The read side never blocks under WAL; the index write waits `busy_timeout`, then the run fails, but the object and sidecar are already in the target and verification indexes them later. |
| App writes to a `.db` that is not in WAL mode | `VACUUM INTO` waits for the writer's transaction to end, up to `busy_timeout`; a long transaction fails the snapshot, which the task reports. |
| Target unreachable | A connection that fails or drops (Bun's `S3Error` code `ConnectionClosed`, `ConnectionRefused`, an `E…` errno, a timeout) or a service that says try again (`InternalError`, `ServiceUnavailable`, `SlowDown`) is tried again after 15 s, 1 min and 5 min, each retry logged; an answer such as `AccessDenied` fails at once. When the last attempt fails too: staging cleaned, task fails with the S3 code in its error, and the next try is the next daily slot. `backup-verify` catches the growing age. |
| Machine asleep at the slot | A laptop on battery with the lid closed wakes for a few seconds at a time; the overdue task starts in such a wake and the machine sleeps again mid-upload, which drops the connection. The retry waits run on through the sleep, so a later attempt lands on a later wake; `space status` says when the last run failed while the newest good snapshot is still fresh. |
| Corrupt snapshot | Found by the weekly verify; marked; the next prune drops it when a good one exists. |
| Machine lost | `backups --target` (or `space backup ls --target`) and `restore --to` need only the bucket credentials and a checkout of ai-space (no `space.db` or running Server). |
| An operator points `SPACE_BACKUP_URL` at a prefix with other files | Only keys of the form `<app>/<stamp>.tar.zst` with a sidecar are ever listed or deleted. |

## Migrating from the shell script

1. Leave the old objects where they are. The new module writes under its own prefix and never lists or deletes outside it. The old weekday slots stay as a fallback until the first verification passes, then can be deleted by hand.
2. Stop the old timer before the first scheduled run, so the two do not snapshot the same files at the same minute.
3. Databases that are not in `<workspace>/data/<app>/` are not seen by the new module. Move them under an app, or accept that they are not backed up.
4. Run `backup <app>` once for every app by hand, then `backup-verify`, then `restore --to` one of them into a temporary directory and open the copy.
