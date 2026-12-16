import { afterAll, beforeAll, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../space/scheduler/store.ts";
import { WINDOWS, removeTemp } from "../space/testing.ts";
import { type Workspace, ensureWorkspace } from "../space/workspace.ts";
import { before, goldenFile } from "./testing-golden.ts";

// `space backup`: transcripts in __golden__/backup.txt. `ls` asks the Server; `run`, `verify`,
// `restore` and `ls --target` work on a file:// target in a workspace of their own.
const g = goldenFile(import.meta.path);

const at = (ms: number) => Date.parse(before(ms));
const overview = {
  target: "s3://bucket/backups/home/",
  maxAgeHours: 48,
  backups: [
    { app: "notes", count: 7, lastAt: at(3_600_000), lastStatus: "ok", lastOkAt: at(3_600_000), lastOkBytes: 2_400_000, lastVerifiedAt: at(26 * 3_600_000), lastVerifyOk: true, stale: false, retired: false, nextRunAt: at(-15 * 3_600_000), enabled: true },
    { app: "board", count: 2, lastAt: at(3_600_000), lastStatus: "error", lastError: `pg_dump: connection refused ${"x".repeat(60)}`, lastOkAt: at(80 * 3_600_000), lastOkBytes: 900, lastVerifiedAt: at(80 * 3_600_000), lastVerifyOk: false, stale: true, retired: false, nextRunAt: at(-15 * 3_600_000), enabled: true },
    { app: "lab", count: 0, stale: false, retired: true, enabled: false },
    { app: "old", count: 3, lastOkAt: at(400 * 3_600_000), lastOkBytes: 10, stale: false, retired: true },
    { app: "fresh", count: 1, lastAt: at(60_000), lastStatus: "error", lastOkAt: at(60_000), lastOkBytes: 0, stale: false, retired: false },
  ],
};
const snapshots = {
  snapshots: [
    { key: "notes/2026-03-01T110000Z.tar.zst", at: at(3_600_000), bytes: 2_400_000, status: "ok", entries: 12, verifiedAt: at(1000), verifyOk: true },
    { key: "notes/2026-02-28T110000Z.tar.zst", at: at(25 * 3_600_000), bytes: 2_300_000, status: "ok", entries: 11, verifiedAt: at(1000), verifyOk: false, verifyError: "checksum mismatch" },
    { key: "notes/2026-02-26T110000Z.tar.zst", at: at(73 * 3_600_000), bytes: 2_200_000, status: "ok", entries: 11, verifiedAt: at(1000), verifyOk: false },
    { key: "notes/2026-02-27T110000Z.tar.zst", at: at(49 * 3_600_000), bytes: 0, status: "error", entries: 0, error: "disk full" },
  ],
};

g.case("ls: every app's last snapshot", ["backup", "ls"], (t) => t.scripted.reply({ status: 200, body: overview }));
g.case("ls: no target configured", ["backup", "ls"], (t) => t.scripted.reply({ status: 200, body: { target: null, maxAgeHours: 24, backups: [] } }));
g.case("ls --json", ["backup", "ls", "--json"], (t) => t.scripted.reply({ status: 200, body: { target: null, maxAgeHours: 24, backups: [] } }));
g.case("ls APP: one app's snapshots", ["backup", "ls", "notes"], (t) => t.scripted.reply({ status: 200, body: snapshots }));
g.case("ls APP: none yet", ["backup", "ls", "lab"], (t) => t.scripted.reply({ status: 200, body: { snapshots: [] } }));
g.case("ls APP --json", ["backup", "ls", "lab", "--json"], (t) => t.scripted.reply({ status: 200, body: { snapshots: [] } }));
g.case("help: the verbs", ["help", "backup"]);
g.case("ls: one APP at most", ["backup", "ls", "notes", "board"]);

// The disk-bound verbs, against a workspace and a file:// target of this file's own.
let home: string;
let ws: Workspace;
const env = (over: Record<string, string> = {}) => ({ env: { SPACE_HOME: join(home, "space"), SPACE_API_TOKEN: "op-token", SPACE_BACKUP_URL: `file://${join(home, "bucket")}/`, ...over } });
beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "space-backup-golden-"));
  g.mask(home, "<home>");
  // Sizes and times of a real archive differ between machines and compressors.
  g.mask(/\d+(\.\d+)? (B|KB|MB) → /g, "<size> → ");
  g.mask(/ in \d+\.\ds/g, " in <time>");
  g.mask(/archive [\d.]+ (B|KB|MB)/g, "archive <size>");
  g.mask(/(T\d\d-\d\d-\d\dZ) +[\d.]+ (B|KB|MB)/g, "$1  <size>");
  g.mask(/\(\d+ bytes\)/g, "(<n> bytes)");
  ({ ws } = await ensureWorkspace(join(home, "space"), {}));
  await mkdir(join(ws.data, "notes", "files"), { recursive: true });
  await Bun.write(join(ws.data, "notes", "files", "a.md"), "# one\n");
  await Bun.write(join(ws.data, "notes", "state.json"), '{"n":1}');
});
afterAll(async () => {
  await removeTemp(home);
});

test.skipIf(WINDOWS)("run, verify and restore without a target configured", async () => {
  await g.run("run: SPACE_BACKUP_URL not set", ["backup", "run", "notes"], undefined, env({ SPACE_BACKUP_URL: "" }));
});
test.skipIf(WINDOWS)("usage of the disk verbs", async () => {
  await g.run("run: APP is required", ["backup", "run"], undefined, env());
  await g.run("run: an app without data", ["backup", "run", "nothing"], undefined, env());
  await g.run("restore: APP is required", ["backup", "restore", "--to", "x"], undefined, env());
  await g.run("restore: an unknown flag", ["backup", "restore", "notes", "--into", "x"], undefined, env());
  await g.run("restore: --at needs a value", ["backup", "restore", "notes", "--at"], undefined, env());
  await g.run("ls --target: nothing in the target", ["backup", "ls", "--target"], undefined, env());
  await g.run("verify: nothing to verify", ["backup", "verify", "notes"], undefined, env());
});
// A file:// target names a POSIX path here; Windows has the backup suite's own tests.
test.skipIf(WINDOWS)("a snapshot taken, listed, verified and restored", async () => {
  await g.run("run: one app", ["backup", "run", "notes"], undefined, env());
  await g.run("ls --target APP: the snapshot in the target", ["backup", "ls", "notes", "--target"], undefined, env());
  await g.run("verify: the newest snapshot", ["backup", "verify", "notes"], undefined, env());
  await g.run("ls --target: verified", ["backup", "ls", "--target"], undefined, env());
  await g.run("restore --to: unpacked beside", ["backup", "restore", "notes", "--to", join(home, "restored")], undefined, env());
  await g.run("restore --at: no snapshot at that time", ["backup", "restore", "notes", "--at", "2020-01-01", "--to", join(home, "restored-2")], undefined, env());
});
// `space task disable` on an app's backup task: verifying every app skips it and says so; naming the app still verifies it.
test.skipIf(WINDOWS)("verify every app with one backup task disabled", async () => {
  await Bun.write(join(ws.apps, "notes", "space.yaml"), "name: notes\n");
  const tasks = new Store(join(ws.data, "space.db"));
  const now = Date.now();
  tasks.saveTask({ id: "t-space-backup", app: "space", name: "backup", schedule: { kind: "cron", expr: "0 3 * * *" }, target: { kind: "command", command: "true" }, timeoutMs: 60_000, enabled: true, overrides: { enabled: false }, source: "manifest", orphaned: false, state: { consecutiveErrors: 0 }, createdAt: now, updatedAt: now });
  tasks.close();
  await g.run("verify: every app, one backup task disabled", ["backup", "verify"], undefined, env());
  await g.run("verify: the disabled app named", ["backup", "verify", "space"], undefined, env());
});
