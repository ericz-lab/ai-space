import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { type Workspace, ensureWorkspace } from "../../workspace.ts";
import { type Db, openDatabase, sqliteUrl } from "../db.ts";
import { StorageService } from "../storage.ts";
import { createBackupRoutes } from "./api.ts";
import { jobFor } from "./cli.ts";
import { listSnapshots, readSidecar } from "./catalog.ts";
import { restoreSnapshot } from "./restore.ts";
import { formatBytes, type BackupDeps, pruneApp, runBackup, stagingRoot } from "./run.ts";
import { createArchive, extractArchive, unpackedFiles } from "./archive.ts";
import { excludeMatcher, splitPassword, stageSnapshot } from "./snapshot.ts";
import { parseBackupSpec } from "./spec.ts";
import { BackupStore } from "./store.ts";
import { FileTarget, openBackupTarget, parseTargetUrl } from "./target.ts";
import { SPACE_APP } from "../../space-app.ts";
import { DEFAULT_SPEC, archiveKey, parseKey, sidecarKey, stamp } from "./types.ts";
import { verifyApp } from "./verify.ts";
import { CAN_SYMLINK, WINDOWS, removeTemp } from "../../testing.ts";

/** Tests that make or read an archive need tar and zstd. A Windows machine often lacks zstd; anywhere else its absence must fail. */
const NO_ARCHIVE = WINDOWS && !Bun.which("zstd");

let home: string;
let ws: Workspace;
let db: Db;
let deps: BackupDeps;
let targetDir: string;
let clock: Date;
/** The databases `seedApp` leaves open: the running app. `stopApps` is the app stopping. */
const running: Database[] = [];
const stopApps = () => {
  for (const d of running.splice(0)) d.close();
  Bun.gc(true); // Windows keeps a closed database's file open until its statements are collected
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "space-backup-"));
  ws = (await ensureWorkspace(home)).ws;
  db = await openDatabase(sqliteUrl(join(ws.data, "space.db")));
  targetDir = join(home, "bucket");
  clock = new Date("2026-09-05T03:00:00Z");
  deps = { ws, target: new FileTarget(targetDir), store: await BackupStore.open(db), now: () => clock };
});

afterEach(async () => {
  stopApps();
  await db.close();
  await removeTemp(home);
});

/** An app data dir the way storage leaves it: a live WAL database, state files, things that must not be copied. */
async function seedApp(app: string): Promise<string> {
  const dir = join(ws.data, app);
  await mkdir(join(dir, "blobs", "img"), { recursive: true });
  await mkdir(join(dir, "notify"), { recursive: true });
  await mkdir(join(dir, "sessions"), { recursive: true });
  const live = new Database(join(dir, "main.db"), { create: true });
  live.run("PRAGMA journal_mode = WAL");
  live.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
  live.run("INSERT INTO notes (body) VALUES ('one'), ('two')");
  // Left open on purpose: the app is running while the snapshot is taken, and the WAL is not checkpointed.
  running.push(live);
  await Bun.write(join(dir, "watchlist.json"), '{"a":1}');
  await Bun.write(join(dir, "sessions", "tg.session"), "binary");
  await Bun.write(join(dir, "blobs", "img", "x.png"), "png");
  await Bun.write(join(dir, "notify", "cache.png"), "png");
  await Bun.write(join(dir, "space.env"), "SPACE_APP=x\n");
  await Bun.write(join(dir, "debug.log"), "noise");
  return dir;
}

async function tree(dir: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const name of (await readdir(dir)).sort()) {
    const p = join(dir, name);
    const r = rel ? `${rel}/${name}` : name;
    if ((await stat(p)).isDirectory()) out.push(...(await tree(p, r)));
    else out.push(r);
  }
  return out;
}

describe.skipIf(NO_ARCHIVE)("runBackup", () => {
  test("snapshots databases and state files, skips the rest, records and uploads with a sidecar", async () => {
    const dataDir = await seedApp("keep");
    await Bun.write(join(ws.apps, "keep", "space.yaml"), "name: keep\n");
    const live = new Database(join(dataDir, "main.db"));
    live.run("INSERT INTO notes (body) VALUES ('three')"); // in the WAL, not yet in the main file

    const r = await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined), appDir: join(ws.apps, "keep"), blobUrl: "s3://media/keep/" });
    expect(r.key).toBe("keep/2026-09-05T03-00-00Z.tar.zst");
    expect(r.entries).toBe(4); // main.db, watchlist.json, sessions/tg.session, space.yaml
    expect(r.bytes).toBeGreaterThan(0);
    expect(r.skipped).toEqual(["blobs/: not in backup.include", "blob store s3://media/keep/ is on S3 and is not copied"]);

    expect(await tree(targetDir)).toEqual(["keep/2026-09-05T03-00-00Z.json", "keep/2026-09-05T03-00-00Z.tar.zst"]);
    const sidecar = (await readSidecar(deps.target, r.key))!;
    expect(sidecar.key).toBe(r.key);
    expect(sidecar.archive).toEqual({ bytes: r.bytes, sha256: r.sha256 });
    expect(sidecar.entries.map((e) => `${e.kind}:${e.path}`)).toEqual(["sqlite:databases/main.db", "file:files/sessions/tg.session", "file:files/watchlist.json", "manifest:space.yaml"]);
    expect(sidecar.blobUrl).toBe("s3://media/keep/");

    const rows = await deps.store.list("keep");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ app: "keep", key: r.key, status: "ok", bytes: r.bytes, entries: 4 });

    // Staging is gone, the live database untouched and still open.
    expect(await readdir(stagingRoot(ws))).toEqual([]);
    expect(live.query("SELECT count(*) AS n FROM notes").get()).toEqual({ n: 3 });
    live.close();
  });

  test("the snapshot is consistent: rows in the WAL are in the copy", async () => {
    const dataDir = await seedApp("keep");
    const live = new Database(join(dataDir, "main.db"));
    live.run("INSERT INTO notes (body) VALUES ('three')");
    const r = await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) });
    const out = join(home, "out");
    await restoreSnapshot(deps, { app: "keep", to: out });
    const copy = new Database(join(out, "main.db"), { readonly: true });
    expect(copy.query("SELECT count(*) AS n FROM notes").get()).toEqual({ n: 3 });
    expect(copy.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    copy.close();
    live.close();
    expect((await readSidecar(deps.target, r.key))!.entries[0]!.kind).toBe("sqlite");
  });

  test("a WAL database whose owner closed cleanly (no -shm on disk) is still snapshotted", async () => {
    const dataDir = join(ws.data, "keep");
    await mkdir(dataDir, { recursive: true });
    const owner = new Database(join(dataDir, "main.db"), { create: true });
    owner.run("PRAGMA journal_mode = WAL");
    owner.run("CREATE TABLE t (x)");
    owner.close();
    for (const side of ["main.db-wal", "main.db-shm"]) await rm(join(dataDir, side), { force: true }); // what a clean shutdown leaves
    expect(await readdir(dataDir)).toEqual(["main.db"]);
    const r = await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) });
    expect(r.skipped).toEqual([]);
    expect((await readSidecar(deps.target, r.key))!.entries[0]).toMatchObject({ kind: "sqlite", path: "databases/main.db" });
  });

  test("blobs are included on request; manifest excludes apply on top of the defaults", async () => {
    const dataDir = await seedApp("keep");
    const r = await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec({ include: ["databases", "files", "blobs"], exclude: ["sessions/"] }) });
    const sidecar = (await readSidecar(deps.target, r.key))!;
    expect(sidecar.entries.map((e) => e.path)).toEqual(["blobs/img/x.png", "databases/main.db", "files/watchlist.json"]);
    expect(sidecar.excluded).toContain("sessions/");
  });

  test.skipIf(!CAN_SYMLINK)("a link back to a folder it is in is not followed, any other link is", async () => {
    const dir = await seedApp("loops");
    await symlink(".", join(dir, "again"));
    await symlink("..", join(dir, "sessions", "up"));
    await symlink("..", join(dir, "blobs", "img", "up"));
    await symlink("sessions", join(dir, "alias"));
    await symlink(join(dir, "watchlist.json"), join(dir, "copy.json"));
    const spec = { ...DEFAULT_SPEC, include: ["databases", "files", "blobs"] as const };
    const stageDir = join(home, "stage");
    const m = await stageSnapshot({ app: "loops", dataDir: dir, stageDir, spec: { ...spec, include: [...spec.include] } });
    expect(m.entries.map((e) => e.path)).toEqual(["blobs/img/x.png", "databases/main.db", "files/alias/tg.session", "files/copy.json", "files/sessions/tg.session", "files/watchlist.json"]);
    expect(m.skipped.filter((s) => s.includes("a link back"))).toEqual(["again", "alias/up", "sessions/up", "blobs/img/up"].map((p) => `${p}: a link back to a folder it is in`));
  });

  test("a file named .db that is not SQLite is copied as a plain file, with a note", async () => {
    const dataDir = await seedApp("keep");
    await Bun.write(join(dataDir, "export.db"), "not a database at all");
    const r = await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) });
    expect(r.skipped.some((s) => s.startsWith("export.db: not a SQLite database"))).toBe(true);
    const sidecar = (await readSidecar(deps.target, r.key))!;
    expect(sidecar.entries.find((e) => e.path === "files/export.db")?.kind).toBe("file");
  });

  test("a database that is locked or damaged fails the snapshot instead of being copied raw", async () => {
    const dataDir = await seedApp("keep");
    const path = join(dataDir, "bad.db");
    const db = new Database(path, { create: true });
    db.run("CREATE TABLE t (x)");
    for (let i = 0; i < 200; i++) db.run("INSERT INTO t VALUES (?)", ["x".repeat(200)]);
    db.close();
    const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
    await Bun.write(path, bytes.fill(0xff, 4096, 12_288));
    await expect(runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) })).rejects.toThrow("bad.db: ");
  });

  test("a blob that is gone by the time it is read does not end the snapshot", async () => {
    const dataDir = await seedApp("keep");
    await symlink(join(dataDir, "nowhere"), join(dataDir, "blobs", "img", "gone.png"));
    const r = await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec({ include: ["blobs"] }) });
    expect((await readSidecar(deps.target, r.key))!.entries.map((e) => e.path)).toEqual(["blobs/img/x.png"]);
  });

  test("the space app is shallow: space.db only, never the app directories", async () => {
    await seedApp("keep");
    const r = await runBackup(deps, { app: SPACE_APP, dataDir: ws.data, spec: { ...DEFAULT_SPEC }, shallow: true });
    const sidecar = (await readSidecar(deps.target, r.key))!;
    expect(sidecar.entries.map((e) => e.path)).toEqual(["databases/space.db"]);
  });

  test("the space app's snapshot carries the workspace memory, its history too, and a restore puts it back under memory/", async () => {
    const memory = join(ws.home, "memory");
    await Bun.write(join(memory, "prefers-zh.md"), "---\nname: Zh\n---\nAnswer in Chinese.\n");
    await Bun.write(join(memory, "local", "ports.md"), "mine");
    await Bun.write(join(memory, ".git", "HEAD"), "ref: refs/heads/main\n");
    await Bun.write(join(memory, "index.lock"), "x");
    const storage = await StorageService.open({ ws, db, log: () => {} });
    const job = await jobFor(SPACE_APP, { ws, storage, appDirs: async () => [] });
    expect(job.extra?.[0]).toEqual({ dir: memory, as: "memory" });
    const r = await runBackup(deps, job);
    const sidecar = (await readSidecar(deps.target, r.key))!;
    expect(sidecar.entries.map((e) => e.path)).toEqual(["databases/space.db", "files/memory/.git/HEAD", "files/memory/local/ports.md", "files/memory/prefers-zh.md"]);
    const out = join(ws.home, "restored");
    await restoreSnapshot(deps, { app: SPACE_APP, to: out });
    expect(await Bun.file(join(out, "memory", "prefers-zh.md")).text()).toContain("Answer in Chinese.");
    await expect(restoreSnapshot(deps, { app: SPACE_APP, inPlace: true })).rejects.toThrow("restore it with --to");
    // No memory yet: noted, not an error.
    await rm(memory, { recursive: true });
    const again = await runBackup(deps, job);
    expect(again.skipped).toContain(`memory/: ${memory} does not exist`);
  });

  test("the space app's snapshot carries the files W-Pages and the orders keep beside space.db, and no app's", async () => {
    const sha = "a".repeat(64);
    await Bun.write(join(ws.data, "pages", "objects", sha), "<h1>Hi</h1>");
    await Bun.write(join(ws.data, "pages", "work", "plan", "index.html"), "draft");
    await Bun.write(join(ws.data, "orders", "images", "1.png"), "png");
    await Bun.write(join(ws.data, "keep", "note.txt"), "an app's");
    const storage = await StorageService.open({ ws, db, log: () => {} });
    const r = await runBackup(deps, await jobFor(SPACE_APP, { ws, storage, appDirs: async () => [] }));
    const sidecar = (await readSidecar(deps.target, r.key))!;
    expect(sidecar.entries.map((e) => e.path)).toEqual(["databases/space.db", "files/orders/images/1.png", `files/pages/objects/${sha}`, "files/pages/work/plan/index.html"]);
    const out = join(ws.home, "restored");
    await restoreSnapshot(deps, { app: SPACE_APP, to: out });
    expect(await Bun.file(join(out, "pages", "objects", sha)).text()).toBe("<h1>Hi</h1>");
    expect(await Bun.file(join(out, "orders", "images", "1.png")).text()).toBe("png");
  });

  test("a failed run leaves an error row and no half objects", async () => {
    const dataDir = await seedApp("keep");
    const broken: BackupDeps = { ...deps, target: { ...deps.target, url: deps.target.url, kind: "file", put: async () => { throw new Error("bucket unreachable"); } } as typeof deps.target };
    await expect(runBackup(broken, { app: "keep", dataDir, spec: parseBackupSpec(undefined) })).rejects.toThrow("bucket unreachable");
    const rows = await deps.store.list("keep");
    expect(rows[0]).toMatchObject({ status: "error", error: "bucket unreachable" });
    expect(await readdir(stagingRoot(ws))).toEqual([]);
  });

  test("an archive whose sidecar upload failed is taken out of the target again", async () => {
    const dataDir = await seedApp("keep");
    const target = new (class extends FileTarget {
      override async putText(): Promise<void> {
        throw new Error("sidecar refused");
      }
    })(targetDir);
    await expect(runBackup({ ...deps, target }, { app: "keep", dataDir, spec: parseBackupSpec(undefined) })).rejects.toThrow("sidecar refused");
    expect(await tree(targetDir).catch(() => [])).toEqual([]);
  });

  test("a prune that fails leaves the run and its row ok", async () => {
    const dataDir = await seedApp("keep");
    const spec = parseBackupSpec({ keep: { daily: 1, weekly: 0, monthly: 0 } });
    await runBackup(deps, { app: "keep", dataDir, spec });
    const target = new (class extends FileTarget {
      override async delete(): Promise<void> {
        throw new Error("AccessDenied");
      }
    })(targetDir);
    clock = new Date("2026-09-06T03:00:00Z");
    const r = await runBackup({ ...deps, target }, { app: "keep", dataDir, spec });
    expect(r.pruned).toEqual([]);
    expect(await deps.store.get(r.key)).toMatchObject({ status: "ok", bytes: r.bytes });
  });

  test("two runs of one app do not overlap", async () => {
    const dataDir = await seedApp("keep");
    await mkdir(stagingRoot(ws), { recursive: true });
    await Bun.write(join(stagingRoot(ws), "keep.lock"), String(process.pid));
    await expect(runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) })).rejects.toThrow(/already running/);
    await Bun.write(join(stagingRoot(ws), "keep.lock"), "999999999"); // a dead pid is a stale lock
    await expect(runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) })).resolves.toBeDefined();
  });

  test.skipIf(WINDOWS)("a lock whose number now belongs to a younger process does not hold a run back", async () => {
    const dataDir = await seedApp("keep");
    await mkdir(stagingRoot(ws), { recursive: true });
    const lock = join(stagingRoot(ws), "keep.lock");
    const stranger = Bun.spawn(["sleep", "30"]);
    try {
      await Bun.write(lock, String(stranger.pid));
      const run = () => runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) });
      await expect(run()).rejects.toThrow(/already running/); // as old as its lock: it may be the run
      const old = new Date(Date.now() - 3_600_000);
      await utimes(lock, old, old);
      await expect(run()).resolves.toBeDefined();
    } finally {
      stranger.kill();
    }
  });

  test("of two runs started together, one takes the lock", async () => {
    const dataDir = await seedApp("keep");
    const runs = await Promise.allSettled([0, 1].map(() => runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) })));
    expect(runs.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(String((runs.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/already running/);
  });
});

describe("archive", () => {
  test.skipIf(NO_ARCHIVE)("a failure on either side of the pipe fails the step", async () => {
    const dir = await mkdtemp(join(tmpdir(), "archive-"));
    try {
      await expect(createArchive(join(dir, "missing"), join(dir, "a.tar.zst"))).rejects.toThrow(/tar exited/);
      await Bun.write(join(dir, "bad.tar.zst"), "not zstd");
      await expect(extractArchive(join(dir, "bad.tar.zst"), join(dir, "bad"))).rejects.toThrow(/zstd exited/);
      await mkdir(join(dir, "stage"));
      await Bun.write(join(dir, "stage", "x.txt"), "x");
      await createArchive(join(dir, "stage"), join(dir, "ok.tar.zst"));
      await extractArchive(join(dir, "ok.tar.zst"), join(dir, "ok"));
      expect(await unpackedFiles(join(dir, "ok"))).toEqual(["x.txt"]);
    } finally {
      await removeTemp(dir);
    }
  });

  test("pg_dump gets the password in the environment, not the URL", () => {
    expect(splitPassword("postgres://app:s%40cret@127.0.0.1:5432/app_db?sslmode=disable")).toEqual({ url: "postgres://app@127.0.0.1:5432/app_db?sslmode=disable", password: "s@cret" });
    expect(splitPassword("postgres://app@127.0.0.1/app_db")).toEqual({ url: "postgres://app@127.0.0.1/app_db", password: "" });
  });
});

describe.skipIf(NO_ARCHIVE)("retention in the target", () => {
  test("prune keeps by count and only touches snapshots with a sidecar", async () => {
    const dataDir = await seedApp("keep");
    const spec = parseBackupSpec({ keep: { daily: 2, weekly: 0, monthly: 0 } });
    for (let i = 0; i < 4; i++) {
      clock = new Date(Date.UTC(2026, 8, 1 + i, 3));
      await runBackup(deps, { app: "keep", dataDir, spec });
    }
    await Bun.write(join(targetDir, "keep", "stray.tar.zst"), "someone else's");
    await Bun.write(join(targetDir, "keep", "notes.txt"), "left alone");
    const refs = await listSnapshots(deps.target, "keep");
    expect(refs.map((r) => stamp(r.at))).toEqual(["2026-09-04T03-00-00Z", "2026-09-03T03-00-00Z"]);
    expect(await tree(join(targetDir, "keep"))).toEqual(["2026-09-03T03-00-00Z.json", "2026-09-03T03-00-00Z.tar.zst", "2026-09-04T03-00-00Z.json", "2026-09-04T03-00-00Z.tar.zst", "notes.txt", "stray.tar.zst"]);
    expect((await deps.store.list("keep")).map((r) => r.key)).toEqual(["keep/2026-09-04T03-00-00Z.tar.zst", "keep/2026-09-03T03-00-00Z.tar.zst"]);
    // A failed run is not a snapshot, and its row goes with the snapshots of its time.
    const failed = (day: number) => ({ app: "keep", key: `keep/2026-09-0${day}T04-00-00Z.tar.zst`, at: Date.UTC(2026, 8, day, 4), bytes: 0, sha256: "", status: "error" as const, error: "bucket unreachable", durationMs: 1, entries: 0 });
    await deps.store.record(failed(1));
    await deps.store.record(failed(3));
    expect(await pruneApp(deps, "keep", spec.keep)).toEqual([]);
    expect((await deps.store.list("keep")).filter((r) => r.status === "error").map((r) => r.key)).toEqual([failed(3).key]);
    expect((await deps.store.summary()).find((s) => s.app === "keep")?.count).toBe(2);
  });

  test("an unreadable space.yaml keeps every snapshot instead of pruning by the default", async () => {
    await seedApp("keep");
    const appDir = join(ws.apps, "keep");
    await Bun.write(join(appDir, "space.yaml"), "name: keep\nbackup:\n  keep: { daily: 10, weekly: 0, monthly: 0 }\n");
    const storage = await StorageService.open({ ws, db, log: () => {} });
    const ctx = { ws, storage, appDirs: async () => [appDir] };
    for (let i = 0; i < 5; i++) {
      clock = new Date(Date.UTC(2026, 8, 1 + i, 3));
      await runBackup(deps, await jobFor("keep", ctx));
    }
    expect(await listSnapshots(deps.target, "keep")).toHaveLength(5);

    // Mid-edit: the manifest does not parse. The default keeps 3 dailies; this run must not apply it.
    await Bun.write(join(appDir, "space.yaml"), "name: keep\nbackup: [unclosed\n");
    const job = await jobFor("keep", ctx);
    expect(job.prune).toBe(false);
    clock = new Date(Date.UTC(2026, 8, 6, 3));
    const r = await runBackup(deps, job);
    expect(r.pruned).toEqual([]);
    expect(await listSnapshots(deps.target, "keep")).toHaveLength(6);

    // A directory without any manifest is not a reason to hold back.
    const plain = await jobFor("keep", { ...ctx, appDirs: async () => [join(ws.apps, "elsewhere")] });
    expect(plain.prune).toBeUndefined();
  });
});

describe.skipIf(NO_ARCHIVE)("verify", () => {
  test("passes on a sound snapshot and records it in the index and the sidecar", async () => {
    const dataDir = await seedApp("keep");
    const r = await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) });
    clock = new Date("2026-09-05T05:00:00Z");
    const v = await verifyApp(deps, "keep", { maxAgeMs: 48 * 3600_000, now: () => clock });
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.checks).toContain("databases/main.db: integrity ok");
    expect((await deps.store.get(r.key))?.verifyOk).toBe(true);
    expect((await readSidecar(deps.target, r.key))?.verify).toEqual({ at: "2026-09-05T05:00:00.000Z", ok: true });
  });

  // Not on Windows: its tar ends with code 5 on such names whatever the locale, so the backup itself fails there (not fixed).
  test.skipIf(process.platform === "win32")("passes on file names outside ASCII in a process without a UTF-8 locale", async () => {
    const dataDir = await seedApp("keep");
    await Bun.write(join(dataDir, "sessions", "中文 笔记.txt"), "note");
    const saved = Object.fromEntries(["LC_ALL", "LANG", "LC_CTYPE"].map((k) => [k, process.env[k]]));
    for (const k of Object.keys(saved)) delete process.env[k];
    process.env.LC_ALL = "C"; // as under launchd or systemd: tar then prints such names escaped
    try {
      const r = await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) });
      expect((await readSidecar(deps.target, r.key))?.entries.some((e) => e.path.endsWith("中文 笔记.txt"))).toBe(true);
      expect((await verifyApp(deps, "keep", { maxAgeMs: 48 * 3600_000, now: () => clock })).errors).toEqual([]);
      expect((await deps.store.get(r.key))?.verifyOk).toBe(true);
    } finally {
      delete process.env.LC_ALL;
      for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
    }
  });

  test("fails on a tampered archive and marks the snapshot", async () => {
    const dataDir = await seedApp("keep");
    const r = await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) });
    await Bun.write(join(targetDir, r.key), "garbage");
    const v = await verifyApp(deps, "keep", { maxAgeMs: 48 * 3600_000, now: () => clock });
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => e.includes("sha256"))).toBe(true);
    expect((await deps.store.get(r.key))?.verifyOk).toBe(false);
    expect((await readSidecar(deps.target, r.key))?.verify?.ok).toBe(false);
  });

  test("fails on a stale snapshot and an app without one, without marking an intact snapshot failed", async () => {
    const dataDir = await seedApp("keep");
    const r = await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) });
    clock = new Date("2026-09-09T05:00:00Z");
    const v = await verifyApp(deps, "keep", { maxAgeMs: 48 * 3600_000, now: () => clock });
    expect(v.ok).toBe(false);
    expect(v.errors).toEqual(["newest snapshot is 98 h old"]);
    expect((await deps.store.get(r.key))?.verifyOk).toBe(true);
    expect((await readSidecar(deps.target, r.key))?.verify).toEqual({ at: "2026-09-09T05:00:00.000Z", ok: true });
    const none = await verifyApp(deps, "nothing", { maxAgeMs: 1 });
    expect(none.errors).toEqual(["no snapshot in the target"]);
  });

  test("a check the host cannot run fails the run and leaves the snapshot's verdict alone", async () => {
    // A snapshot holding a postgres dump, verified on a host without pg_restore.
    const stage = join(home, "stage");
    await Bun.write(join(stage, "databases", "app.dump"), "dump");
    const archivePath = join(home, "pg.tar.zst");
    const archive = await createArchive(stage, archivePath);
    const key = archiveKey("keep", clock);
    const entry = { kind: "postgres", path: "databases/app.dump", bytes: 4, sha256: "" };
    await deps.target.put(key, archivePath);
    await deps.target.putText(sidecarKey(key), JSON.stringify({ version: 1, app: "keep", at: clock.toISOString(), key, entries: [entry], excluded: [], skipped: [], archive }));
    const which = Bun.which;
    const hidden = spyOn(Bun, "which").mockImplementation((cmd, opts) => (cmd === "pg_restore" ? null : which(cmd, opts)));
    try {
      const v = await verifyApp(deps, "keep", { maxAgeMs: 48 * 3600_000, now: () => clock });
      expect(v.ok).toBe(false);
      expect(v.errors).toEqual(["databases/app.dump: pg_restore is not on PATH"]);
    } finally {
      hidden.mockRestore();
    }
    expect((await deps.store.get(key))?.verifyOk).toBeUndefined();
    expect((await readSidecar(deps.target, key))?.verify).toBeUndefined();
  });

  test("a failed snapshot is dropped by the next prune when a good one exists", async () => {
    const dataDir = await seedApp("keep");
    const spec = parseBackupSpec({ keep: { daily: 5, weekly: 0, monthly: 0 } });
    const first = await runBackup(deps, { app: "keep", dataDir, spec });
    await Bun.write(join(targetDir, first.key), "garbage");
    await verifyApp(deps, "keep", { maxAgeMs: 48 * 3600_000, now: () => clock });
    clock = new Date("2026-09-06T03:00:00Z");
    const second = await runBackup(deps, { app: "keep", dataDir, spec });
    expect(second.pruned).toEqual([first.key]);
    expect(await readSidecar(deps.target, first.key)).toBeUndefined();
  });
});

describe.skipIf(NO_ARCHIVE)("restore", () => {
  test("--to unpacks into the data-dir layout and needs nothing but the target", async () => {
    const dataDir = await seedApp("keep");
    await Bun.write(join(ws.apps, "keep", "space.yaml"), "name: keep\n");
    await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined), appDir: join(ws.apps, "keep") });
    // A fresh workspace with an empty index, as after losing the machine.
    const other = await mkdtemp(join(tmpdir(), "space-restore-"));
    const otherWs = (await ensureWorkspace(other)).ws;
    const otherDb = await openDatabase(sqliteUrl(join(otherWs.data, "space.db")));
    try {
      const fresh: BackupDeps = { ws: otherWs, target: new FileTarget(targetDir), store: await BackupStore.open(otherDb) };
      const out = join(other, "inspect");
      const r = await restoreSnapshot(fresh, { app: "keep", to: out });
      expect(r.files).toBe(5);
      expect(await tree(out)).toEqual([".snapshot/manifest.json", ".snapshot/space.yaml", "main.db", "sessions/tg.session", "watchlist.json"]);
      expect(await Bun.file(join(out, "watchlist.json")).text()).toBe('{"a":1}');
    } finally {
      await otherDb.close();
      await removeTemp(other);
    }
  });

  test("--at picks a snapshot by time, in either spelling", async () => {
    const dataDir = await seedApp("keep");
    await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) });
    await Bun.write(join(dataDir, "watchlist.json"), '{"a":2}');
    clock = new Date("2026-09-06T03:00:00Z");
    await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) });
    const out = join(home, "out");
    await restoreSnapshot(deps, { app: "keep", to: out, at: "2026-09-05T03:00:00Z" });
    expect(await Bun.file(join(out, "watchlist.json")).text()).toBe('{"a":1}');
    await rm(out, { recursive: true });
    await restoreSnapshot(deps, { app: "keep", to: out, at: "2026-09-06T03-00-00Z" });
    expect(await Bun.file(join(out, "watchlist.json")).text()).toBe('{"a":2}');
    await expect(restoreSnapshot(deps, { app: "keep", to: out, at: "2026-01-01T00:00:00Z" })).rejects.toThrow(/no snapshot of keep at 2026-01-01T00-00-00Z/);
  });

  test("--in-place restores blobs from a snapshot that includes them", async () => {
    const dataDir = await seedApp("keep");
    await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec({ include: ["databases", "files", "blobs"] }) });
    await Bun.write(join(dataDir, "blobs", "img", "x.png"), "changed");
    await Bun.write(join(dataDir, "blobs", "new.png"), "new");
    stopApps(); // what `stopped: true` says happened; Windows will not move a directory with an open file
    const r = await restoreSnapshot(deps, { app: "keep", inPlace: true, stopped: true });
    expect(await Bun.file(join(dataDir, "blobs", "img", "x.png")).text()).toBe("png");
    expect(await Bun.file(join(dataDir, "blobs", "new.png")).exists()).toBe(false);
    expect(await Bun.file(join(r.asideDir!, "blobs", "new.png")).text()).toBe("new");
  });

  test("--in-place that fails while unpacking leaves the data directory as it was", async () => {
    const dataDir = await seedApp("keep");
    stopApps();
    // A snapshot that cannot be laid out: `databases/a` is a file and `files/a/b` needs `a` to be a directory.
    const stage = join(home, "stage");
    await Bun.write(join(stage, "databases", "a"), "db");
    await Bun.write(join(stage, "files", "a", "b"), "file");
    const archivePath = join(home, "bad.tar.zst");
    const archive = await createArchive(stage, archivePath);
    const key = archiveKey("keep", clock);
    await deps.target.put(key, archivePath);
    await deps.target.putText(sidecarKey(key), JSON.stringify({ version: 1, app: "keep", at: clock.toISOString(), key, entries: [], excluded: [], skipped: [], archive }));
    const before = await tree(dataDir);
    await expect(restoreSnapshot(deps, { app: "keep", inPlace: true, stopped: true })).rejects.toThrow();
    expect(await tree(dataDir)).toEqual(before);
    expect(await Bun.file(join(dataDir, "watchlist.json")).text()).toBe('{"a":1}');
    expect((await readdir(ws.data)).filter((n) => n.startsWith("keep."))).toEqual([]);
  });

  test("--in-place moves the current data aside, keeps space.env, and refuses without a stop", async () => {
    const dataDir = await seedApp("keep");
    await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) });
    await Bun.write(join(dataDir, "watchlist.json"), '{"a":"changed"}');
    await expect(restoreSnapshot(deps, { app: "keep", inPlace: true })).rejects.toThrow(/stop the app first/);
    const stopped: string[] = [];
    clock = new Date("2026-09-06T10:00:00Z");
    const r = await restoreSnapshot(deps, { app: "keep", inPlace: true, stopService: async (a) => { stopApps(); stopped.push(a); }, now: () => clock });
    expect(stopped).toEqual(["keep"]);
    expect(r.dir).toBe(dataDir);
    expect(r.asideDir).toBe(`${dataDir}.pre-restore-2026-09-06T10-00-00Z`);
    expect(await Bun.file(join(dataDir, "watchlist.json")).text()).toBe('{"a":1}');
    expect(await Bun.file(join(dataDir, "space.env")).text()).toBe("SPACE_APP=x\n");
    expect(await Bun.file(join(r.asideDir!, "watchlist.json")).text()).toBe('{"a":"changed"}');
    // blobs/ is not in the default snapshot, so the current store comes back with the restored data.
    expect(await Bun.file(join(dataDir, "blobs", "img", "x.png")).text()).toBe("png");
    expect(await Bun.file(join(r.asideDir!, "blobs", "img", "x.png")).exists()).toBe(false);
    await expect(restoreSnapshot(deps, { app: SPACE_APP, inPlace: true, stopped: true })).rejects.toThrow(/--to/);
  });
});

describe.skipIf(NO_ARCHIVE)("api", () => {
  test("overview marks apps without a fresh snapshot stale, retired or disabled ones not, and runs a backup on POST", async () => {
    const dataDir = await seedApp("keep");
    await runBackup(deps, { app: "keep", dataDir, spec: parseBackupSpec(undefined) });
    // Two apps with old snapshots and no future: one left the workspace (task orphaned), one opted out (no task).
    await runBackup(deps, { app: "left", dataDir: await seedApp("left"), spec: parseBackupSpec(undefined) });
    await runBackup(deps, { app: "optout", dataDir: await seedApp("optout"), spec: parseBackupSpec(undefined) });
    const ran: string[] = [];
    const routes = createBackupRoutes({
      store: deps.store,
      target: deps.target,
      token: "t",
      maxAgeMs: 48 * 3600_000,
      taskFor: (app) =>
        app === "keep" || app === "hive"
          ? { id: `${app}:backup`, nextRunAt: 1, enabled: true }
          : app === "left"
            ? { id: "left:backup", enabled: false, orphaned: true }
            : app === "paused"
              ? { id: "paused:backup", nextRunAt: 1, enabled: false, orphaned: false }
              : undefined,
      runNow: (id) => (ran.push(id), true),
      apps: () => ["hive", "keep", "paused", "space"],
      now: () => Date.UTC(2026, 8, 8),
    });
    const call = async (path: string, method = "GET", headers: Record<string, string> = {}) => {
      const route = routes[path.replace(/\/keep\//, "/:app/").replace(/\/nothing\//, "/:app/")] as Record<string, (req: unknown) => Promise<Response>>;
      const res = await route[method]!(Object.assign(new Request(`http://x${path}`, { method, headers }), { params: { app: path.split("/")[3] ?? "" } }));
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const overview = await call("/api/backups");
    expect(overview.status).toBe(200);
    const byApp = Object.fromEntries((overview.body.backups as { app: string; stale: boolean; retired: boolean; taskId?: string; count: number }[]).map((b) => [b.app, b]));
    expect(byApp.keep).toMatchObject({ stale: true, retired: false, taskId: "keep:backup", count: 1 }); // three days later
    expect(byApp.hive).toMatchObject({ stale: true, retired: false, taskId: "hive:backup", count: 0 });
    expect(byApp.space).toMatchObject({ stale: false, retired: true, count: 0 }); // no task in this fixture: retired, never stale
    expect(byApp.left).toMatchObject({ stale: false, retired: true, taskId: "left:backup", enabled: false, count: 1 });
    expect(byApp.optout).toMatchObject({ stale: false, retired: true, count: 1 });
    expect(byApp.optout?.taskId).toBeUndefined();
    // The person disabled the task (`space task disable`): no snapshot on purpose, like an opt-out; backup-verify skips it too.
    expect(byApp.paused).toMatchObject({ stale: false, retired: true, taskId: "paused:backup", enabled: false, count: 0 });

    expect((await call("/api/apps/keep/backups")).body).toMatchObject({ app: "keep", taskId: "keep:backup" });
    expect((await call("/api/apps/keep/backups", "POST")).status).toBe(401);
    expect((await call("/api/apps/keep/backups", "POST", { authorization: "Bearer t" })).status).toBe(202);
    expect(ran).toEqual(["keep:backup"]);
    expect((await call("/api/apps/nothing/backups", "POST", { authorization: "Bearer t" })).status).toBe(404);
  });
});

describe("helpers", () => {
  test("keys round-trip and foreign keys are rejected", () => {
    const at = new Date("2026-09-05T03:00:00Z");
    expect(archiveKey("keep", at)).toBe("keep/2026-09-05T03-00-00Z.tar.zst");
    expect(sidecarKey("keep/2026-09-05T03-00-00Z.tar.zst")).toBe("keep/2026-09-05T03-00-00Z.json");
    expect(parseKey("keep/2026-09-05T03-00-00Z.json")).toEqual({ app: "keep", at, archive: "keep/2026-09-05T03-00-00Z.tar.zst" });
    expect(parseKey("keep/stray.tar.zst")).toBeUndefined();
    expect(parseKey("notes.txt")).toBeUndefined();
    expect(parseKey("david/space/2026-09-05T03-00-00Z.json")).toBeUndefined(); // another machine's prefix nested under ours
  });

  test("target urls", () => {
    expect(parseTargetUrl("s3://bucket/backups")).toEqual({ kind: "s3", bucket: "bucket", prefix: "backups/" });
    expect(parseTargetUrl("s3://bucket")).toEqual({ kind: "s3", bucket: "bucket", prefix: "" });
    expect(parseTargetUrl("file:///tmp/x/")).toEqual({ kind: "file", dir: resolve("/tmp/x") });
    expect(() => parseTargetUrl("ftp://x")).toThrow(/SPACE_BACKUP_URL/);
    expect(() => openBackupTarget("s3://b/p/")).toThrow(/SPACE_S3_ACCESS_KEY_ID/);
    expect(openBackupTarget("s3://b/p/", { accessKeyId: "a", secretAccessKey: "s" }).url).toBe("s3://b/p/");
  });

  test("exclude matcher", () => {
    const m = excludeMatcher(["blobs/", "*.log", "cache/*.tmp", "*.db-wal"]);
    expect(m("blobs", true)).toBe(true);
    expect(m("blobs/x/y", false)).toBe(true);
    expect(m("a/debug.log", false)).toBe(true);
    expect(m("cache/a.tmp", false)).toBe(true);
    expect(m("cache/deep/a.tmp", false)).toBe(false);
    expect(m("main.db-wal", false)).toBe(true);
    expect(m("main.db", false)).toBe(false);
    expect(m("watchlist.json", false)).toBe(false);
  });
});

test("a size just below a unit is said in the next one", () => {
  expect([1023, 1024, 1_048_474, 1_048_575, 1_073_741_823, 5 * 1024 ** 3].map(formatBytes)).toEqual(["1023 B", "1.0 KB", "1023.9 KB", "1.0 MB", "1.00 GB", "5.00 GB"]);
});
