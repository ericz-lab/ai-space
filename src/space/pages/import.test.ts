import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { importWpages, partsOf } from "./import.ts";
import { sha256 } from "./objects.ts";
import { enc, memoryStore } from "./testing.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A wpages data directory as the app leaves it: its tables (the app's own schema, threads and
 * origins included), one file under objects/, and rows of each kind, an old one among them.
 */
function appData(opts: { thread?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wpages-data-"));
  dirs.push(dir);
  mkdirSync(join(dir, "objects"));
  const html = enc("<h1>report</h1>");
  const sha = sha256(html);
  writeFileSync(join(dir, "objects", sha), html);
  const db = new Database(join(dir, "main.db"));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`
    CREATE TABLE sites (name TEXT PRIMARY KEY, visibility TEXT NOT NULL DEFAULT 'public', spa INTEGER NOT NULL DEFAULT 0, current INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE versions (site TEXT NOT NULL, num INTEGER NOT NULL, files TEXT NOT NULL, bytes INTEGER NOT NULL, count INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, origin TEXT, PRIMARY KEY (site, num));
    CREATE TABLE objects (sha TEXT PRIMARY KEY, size INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT NOT NULL, text TEXT NOT NULL, chips TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, reply TEXT NOT NULL DEFAULT '', steps TEXT NOT NULL DEFAULT '[]', mode TEXT, agent TEXT, session TEXT, run_id TEXT, last_seq INTEGER NOT NULL DEFAULT 0, base INTEGER NOT NULL, version INTEGER, error TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, finished_at INTEGER${opts.thread === false ? "" : ", thread INTEGER"});
    CREATE TABLE threads (id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT NOT NULL, anchor TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, resolved_at INTEGER);
    CREATE TABLE bindings (site TEXT PRIMARY KEY, agent TEXT NOT NULL, session TEXT NOT NULL, updated_at INTEGER NOT NULL);
  `);
  const files = JSON.stringify({ "index.html": { sha, size: html.byteLength, type: "text/html;charset=utf-8" } });
  db.query("INSERT INTO sites VALUES (?, ?, ?, ?, ?, ?)").run("report", "public", 0, 2, 100, 200);
  db.query("INSERT INTO sites VALUES (?, ?, ?, ?, ?, ?)").run("design", "unlisted", 0, 1, 100, 100);
  db.query("INSERT INTO versions VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("report", 1, files, html.byteLength, 1, "", 100, JSON.stringify({ claudeSession: "sess-writer-01", spaceAgent: "notes/writer", source: "/w/report.html" }));
  db.query("INSERT INTO versions VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("report", 2, files, html.byteLength, 1, "second", 200, null);
  db.query("INSERT INTO versions VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("design", 1, files, html.byteLength, 1, "", 100, null);
  db.query("INSERT INTO objects VALUES (?, ?, ?)").run(sha, html.byteLength, 100);
  db.query("INSERT INTO threads (site, anchor, created_at) VALUES (?, ?, ?)").run("report", '{"kind":"board","path":"/a.html","selector":"","board":"a","boardTitle":"A"}', 150);
  if (opts.thread === false) {
    db.query("INSERT INTO messages (site, text, status, base, created_at) VALUES (?, ?, ?, ?, ?)").run("report", "older", "done", 1, 140);
  } else {
    db.query("INSERT INTO messages (site, thread, text, status, base, created_at, agent, session) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("report", 1, "bigger title", "done", 1, 150, "notes/writer", "sess-writer-01");
    db.query("INSERT INTO messages (site, thread, text, status, base, created_at, run_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run("report", 1, "and red", "running", 2, 160, "run-9");
  }
  db.query("INSERT INTO bindings VALUES (?, ?, ?, ?)").run("report", "notes/writer", "sess-writer-01", 170);
  db.query("INSERT INTO bindings VALUES (?, ?, ?, ?)").run("design", "wpages/editor", "sess-editor-01", 170);
  db.close(false);
  return { dir, sha };
}

describe("import wpages", () => {
  test("a dry run counts and writes nothing; the import brings everything over; a second run adds nothing", async () => {
    const { dir, sha } = appData();
    const { store, objects } = memoryStore();
    const config = loadConfig("/d", 8700, {});
    const dry = await importWpages({ store, config, from: dir, dryRun: true });
    expect(dry.added).toEqual({ sites: 2, versions: 3, objects: 1, threads: 1, messages: 2, bindings: 1 });
    expect(store.list()).toEqual([]);
    expect(objects.map.size).toBe(0);

    const r = await importWpages({ store, config, from: dir });
    expect(r.added).toEqual(dry.added);
    expect(r.skipped).toEqual([{ item: "binding of design", reason: "wpages/editor publishes into the app; the next message starts space/page-editor" }]);
    expect(r.addresses).toContainEqual({ name: "report", from: "http://127.0.0.1:9191/p/report/", to: "http://127.0.0.1:8703/p/report/" });
    expect(store.get("report")).toMatchObject({ current: 2, versions: 2, visibility: "public" });
    expect(store.get("design")).toMatchObject({ visibility: "unlisted" });
    expect(store.versions("report").find((v) => v.num === 1)!.origin).toEqual({ claudeSession: "sess-writer-01", spaceAgent: "notes/writer", source: "/w/report.html" });
    expect(objects.map.has(sha)).toBe(true);
    // Old comments get the app's own renames; a turn the app was following is over here.
    expect(store.threads("report")[0]!.anchor).toEqual({ kind: "part", path: "/a.html", selector: "", part: "a", partTitle: "A" });
    const msgs = store.messages("report");
    expect(msgs.map((m) => [m.text, m.status, m.error, m.thread])).toEqual([["bigger title", "done", "", store.threads("report")[0]!.id], ["and red", "failed", "interrupted", store.threads("report")[0]!.id]]);
    expect(store.binding("report")).toMatchObject({ agent: "notes/writer", session: "sess-writer-01" });
    expect(store.binding("design")).toBeNull();
    expect(store.pinnedSessions("notes/writer")).toEqual(["sess-writer-01"]);

    const again = await importWpages({ store, config, from: dir });
    expect(again.added).toEqual({ sites: 0, versions: 0, objects: 0, threads: 0, messages: 0, bindings: 0 });
    expect(again.already).toMatchObject({ sites: 2, versions: 3, objects: 1, threads: 1, messages: 2, bindings: 1 });
  });

  test("a page of the same name published here is kept and the app's is skipped", async () => {
    const { dir } = appData();
    const { store } = memoryStore();
    await store.publish({ name: "report", uploads: [{ path: "index.html", bytes: enc("mine") }] });
    const r = await importWpages({ store, config: loadConfig("/d", 8700, {}), from: dir });
    expect(r.skipped[0]!.item).toBe("page report");
    expect(r.added.sites).toBe(1);
    expect(store.versions("report")).toHaveLength(1);
    expect(store.messages("report")).toEqual([]);
  });

  test("messages from before threads join one whole-page thread", async () => {
    const { dir } = appData({ thread: false });
    const { store } = memoryStore();
    await importWpages({ store, config: loadConfig("/d", 8700, {}), from: dir });
    const page = store.threads("report").find((t) => t.anchor.kind === "page")!;
    expect(page.createdAt).toBe(140);
    expect(store.messages("report").map((m) => m.thread)).toEqual([page.id]);
  });

  test("a source that is not W-Pages' is refused with a code", async () => {
    const { store } = memoryStore();
    const empty = mkdtempSync(join(tmpdir(), "wpages-empty-"));
    dirs.push(empty);
    await expect(importWpages({ store, config: loadConfig("/d", 8700, {}), from: empty })).rejects.toThrow("import_source");
    await expect(importWpages({ store, config: loadConfig("/d", 8700, {}), from: join(empty, "nope") })).rejects.toThrow("import_source");
  });

  test("partsOf renames the board fields only", () => {
    expect(partsOf('[{"kind":"board","board":"a","boardTitle":"A","text":"board"}]')).toBe('[{"kind":"part","part":"a","partTitle":"A","text":"board"}]');
  });
});
