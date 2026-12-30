import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../config.ts";
import { workspacePaths } from "../../workspace.ts";
import { openDatabase, sqliteUrl } from "../db.ts";
import { rebuildIndex } from "./catalog.ts";
import { backupConfig, targetId } from "./config.ts";
import { type BackupSettingsOptions, type BackupSettingsView, createBackupSettingsRoutes } from "./settings.ts";
import { BackupStore } from "./store.ts";
import { FileTarget } from "./target.ts";

/** Settings → Backups (docs/backup.md#settings) against temporary directories and a bucket on loopback. */

const ID = "AKIDEXAMPLE000001234", SECRET = "secret-of-the-test-bucket";
let root: string, home: string, disk: string;
const stops: (() => void)[] = [];
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "space-backup-settings-")));
  home = join(root, "ws");
  disk = join(root, "disk");
  await mkdir(home);
  await mkdir(disk);
});
afterEach(async () => {
  for (const s of stops.splice(0)) s();
  await rm(root, { recursive: true, force: true });
});

/** The five calls a target makes, path style, for one bucket and one key id. */
function bucket(opts: { deletes?: boolean } = {}) {
  const objects = new Map<string, string>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const refuse = (code: string, status: number) => new Response(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`, { status, headers: { "content-type": "application/xml" } });
      if (!req.headers.get("authorization")?.includes(`Credential=${ID}/`)) return refuse("AccessDenied", 403);
      const [, name, ...rest] = decodeURIComponent(url.pathname).split("/");
      if (name !== "box") return refuse("NoSuchBucket", 404);
      const key = rest.join("/");
      if (req.method === "GET" && url.searchParams.has("list-type")) {
        const prefix = url.searchParams.get("prefix") ?? "";
        const found = [...objects].filter(([k]) => k.startsWith(prefix));
        return new Response(`<?xml version="1.0"?><ListBucketResult><Name>box</Name><IsTruncated>false</IsTruncated>${found.map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size></Contents>`).join("")}</ListBucketResult>`, { headers: { "content-type": "application/xml" } });
      }
      if (req.method === "PUT") return objects.set(key, await req.text()), new Response("");
      if (req.method === "DELETE") return opts.deletes === false ? refuse("AccessDenied", 403) : (objects.delete(key), new Response(null, { status: 204 }));
      const body = objects.get(key);
      return body === undefined ? refuse("NoSuchKey", 404) : new Response(req.method === "HEAD" ? null : body, { headers: { "content-length": String(body.length) } });
    },
  });
  stops.push(() => server.stop(true));
  return { endpoint: `http://127.0.0.1:${server.port}`, objects };
}

type Answer = Partial<BackupSettingsView> & { ok: boolean; error?: string };
function setup(env: Record<string, string | undefined> = {}, more: Partial<BackupSettingsOptions> = {}) {
  const ran: string[] = [], running = new Set<string>();
  let applied = 0;
  const envFile = join(home, ".env");
  const routes = createBackupSettingsRoutes({
    name: "box1", home, envFile, env,
    manager: async () => undefined,
    apply: async () => void applied++,
    tasks: () => (backupConfig(env, "box1").url ? ["t1", "t2"] : []),
    runNow: (id) => (ran.push(id), running.add(id), setTimeout(() => running.delete(id), 5), true),
    running: () => [...running],
    pollMs: 1, waitMs: 40, testMs: 3_000, log: () => {},
    ...more,
  });
  const call = async (path: keyof typeof routes, method: string, body?: unknown) => {
    const h = (routes[path] as Record<string, (r: Request) => Promise<Response>>)[method]!;
    const r = await h(new Request(`http://x${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }));
    return { status: r.status, body: (await r.json()) as Answer };
  };
  return { env, envFile, ran, running, applied: () => applied, call, save: (b: unknown) => call("/api/backups/settings", "PUT", b), test: (b: unknown) => call("/api/backups/settings/test", "POST", b), view: async () => (await call("/api/backups/settings", "GET")).body, text: () => Bun.file(envFile).text() };
}

describe("a directory", () => {
  test("is tested, written to .env, used at once, and every app is backed up into it one by one", async () => {
    const s = setup();
    const url = new FileTarget(disk).url; // file:///C:/… on Windows
    expect((await s.view()).kind).toBe("off");
    const r = await s.save({ kind: "dir", dir: disk });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ kind: "dir", dir: disk, sameDisk: true, target: url });
    expect(await s.text()).toContain(`SPACE_BACKUP_URL=${url}`);
    if (process.platform !== "win32") expect((await stat(s.envFile)).mode & 0o777).toBe(0o600);
    expect(s.env.SPACE_BACKUP_URL).toBe(url);
    expect(s.applied()).toBe(1);
    expect(await readdir(disk)).toEqual([]);
    await Bun.sleep(60);
    expect(s.ran).toEqual(["t1", "t2"]);
    expect((await s.view()).pending).toBe(0);
    // The same target again is no new one: nothing runs.
    await s.save({ kind: "dir", dir: disk });
    await Bun.sleep(20);
    expect(s.ran).toHaveLength(2);
  });

  test("that is missing, a file, relative or in the workspace is refused and changes nothing", async () => {
    const s = setup();
    await writeFile(join(root, "file"), "x");
    await mkdir(join(home, "backups"));
    await symlink(join(home, "backups"), join(root, "link"));
    for (const dir of [join(root, "not-mounted"), join(root, "file"), "disk", "", home, join(home, "backups"), join(root, "link")]) {
      expect((await s.save({ kind: "dir", dir })).body.ok).toBe(false);
    }
    expect(await Bun.file(s.envFile).exists()).toBe(false);
    expect(await Bun.file(join(root, "not-mounted")).exists()).toBe(false);
    expect(s.applied()).toBe(0);
  });
});

describe("a bucket", () => {
  const form = (endpoint: string, more = {}) => ({ kind: "s3", endpoint, region: "", bucket: "box", prefix: "", accessKeyId: ID, secretAccessKey: SECRET, ...more });

  test("gets keys of its own, beside the ones the apps' files use, and no answer carries a secret", async () => {
    const b = bucket();
    const s = setup({ SPACE_S3_ACCESS_KEY_ID: "APPS", SPACE_S3_SECRET_ACCESS_KEY: "apps", SPACE_S3_BUCKET: "files" });
    await writeFile(s.envFile, "SPACE_S3_ACCESS_KEY_ID=APPS\nSPACE_S3_SECRET_ACCESS_KEY=apps\nSPACE_S3_BUCKET=files\n");
    const r = await s.save(form(`${b.endpoint}/box/`));
    expect(r.body).toMatchObject({ ok: true, kind: "s3", endpoint: b.endpoint, region: "us-east-1", bucket: "box", prefix: "backups/box1/", hasKey: true, keyLast4: "1234" });
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
    expect(JSON.stringify(r.body)).not.toContain(ID);
    expect(await s.text()).toContain("SPACE_S3_ACCESS_KEY_ID=APPS\n");
    expect(await s.text()).toContain(`SPACE_BACKUP_S3_SECRET_ACCESS_KEY=${SECRET}`);
    expect(b.objects.size).toBe(0);
    // Empty keys are the ones in use.
    expect((await s.save(form(b.endpoint, { prefix: "/other", accessKeyId: "", secretAccessKey: "" }))).body).toMatchObject({ ok: true, prefix: "other/" });
  });

  test("on the workspace's own account writes no second copy of its keys", async () => {
    const b = bucket();
    const own = { SPACE_S3_ENDPOINT: b.endpoint, SPACE_S3_REGION: "auto", SPACE_S3_ACCESS_KEY_ID: ID, SPACE_S3_SECRET_ACCESS_KEY: SECRET };
    const s = setup({ ...own });
    expect((await s.save(form(b.endpoint, { region: "auto", accessKeyId: "", secretAccessKey: "" }))).body.ok).toBe(true);
    expect(await s.text()).not.toContain("SPACE_BACKUP_S3_");
  });

  test("that refuses the key, does not exist, or lets nothing be deleted is not saved", async () => {
    const b = bucket();
    const kept = bucket({ deletes: false });
    const s = setup();
    for (const f of [form(b.endpoint, { accessKeyId: "WRONG" }), form(b.endpoint, { bucket: "nobox" }), form(kept.endpoint), form("http://127.0.0.1:1")]) {
      const t = await s.test(f);
      expect(t.status).toBe(422);
      expect(t.body.error).not.toContain(SECRET);
      expect((await s.save(f)).status).toBe(422);
    }
    expect((await s.save(form(b.endpoint, { accessKeyId: "", secretAccessKey: "" }))).status).toBe(400);
    expect((await s.save(form(b.endpoint, { secretAccessKey: "" }))).status).toBe(400);
    expect((await s.save(form(b.endpoint, { prefix: "../x" }))).status).toBe(400);
    expect((await s.save(form("ftp://x"))).status).toBe(400);
    expect(await Bun.file(s.envFile).exists()).toBe(false);
    expect((await s.test(form(b.endpoint))).body.ok).toBe(true);
    expect(s.applied()).toBe(0);
  });
});

test("off stays off where the workspace's account would give a default target", async () => {
  const s = setup({ SPACE_S3_ACCESS_KEY_ID: "APPS", SPACE_S3_SECRET_ACCESS_KEY: "apps", SPACE_S3_BUCKET: "files" });
  expect((await s.view()).target).toBe("s3://files/backups/box1/");
  expect((await s.save({ kind: "off" })).body).toMatchObject({ ok: true, kind: "off", target: null });
  expect(loadConfig(workspacePaths(home), s.env).backupUrl).toBe("");
  expect((await s.call("/api/backups/run", "POST")).status).toBe(409);
  expect(s.ran).toEqual([]);
});

test("a change waits for a running backup, then gives up, and leaves variables set elsewhere alone", async () => {
  const s = setup({ SPACE_BACKUP_URL: `file://${disk}/` });
  expect((await s.view()).fixed).toEqual(["SPACE_BACKUP_URL"]);
  expect((await s.save({ kind: "off" })).status).toBe(409);
  await writeFile(s.envFile, `SPACE_BACKUP_URL=file://${disk}/\n`);
  s.running.add("t1");
  expect((await s.save({ kind: "off" })).status).toBe(409);
  s.running.delete("t1");
  expect((await s.save({ kind: "off" })).status).toBe(200);
});

test("only the manager gets in", async () => {
  const s = setup({}, { manager: async () => new Response(JSON.stringify({ ok: false }), { status: 403 }) });
  for (const [path, method] of [["/api/backups/settings", "GET"], ["/api/backups/settings", "PUT"], ["/api/backups/settings/test", "POST"], ["/api/backups/run", "POST"]] as const) expect((await s.call(path, method)).status).toBe(403);
});

test("the same bucket name at another provider is another target", () => {
  const at = (endpoint: string) => targetId({ url: "s3://b/p/", s3: { accessKeyId: "a", secretAccessKey: "b", endpoint } });
  expect(at("https://one")).not.toBe(at("https://two"));
});

test("after a change of target the index holds what the new one does", async () => {
  const db = await openDatabase(sqliteUrl(join(root, "space.db")));
  const store = await BackupStore.open(db);
  const row = { bytes: 1, sha256: "", status: "ok" as const, durationMs: 1, entries: 1 };
  await store.record({ app: "old", key: "old/2026-01-01T00-00-00Z.tar.zst", at: 1, ...row });
  const target = new FileTarget(disk);
  const key = "notes/2026-02-01T00-00-00Z.tar.zst";
  await target.putText(key, "archive");
  await target.putText(key.replace(".tar.zst", ".json"), JSON.stringify({ version: 1, app: "notes", key, at: "2026-02-01T00:00:00Z", entries: [], skipped: [] }));
  await target.putText("music/album/song.txt", "someone else's");
  await symlink(join(root, "nowhere"), join(disk, "broken"));
  await store.clear();
  expect(await rebuildIndex(store, target)).toBe(1);
  expect(await store.apps()).toEqual(["notes"]);
  await db.close();
});
