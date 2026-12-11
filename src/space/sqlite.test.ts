import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addMissingColumns, openSpaceDb } from "./sqlite.ts";
import { removeTemp } from "./testing.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "space-sqlite-"));
});
afterEach(async () => {
  await removeTemp(dir);
});

const pragma = (db: Database, name: string) => Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];

describe("openSpaceDb", () => {
  test("defaults: creates the file, WAL, 5 s busy timeout, foreign keys as SQLite has them", () => {
    const db = openSpaceDb(join(dir, "a.db"));
    expect(pragma(db, "journal_mode")).toBe("wal");
    expect(pragma(db, "busy_timeout")).toBe(5000);
    expect(pragma(db, "foreign_keys")).toBe(0);
    db.close();
  });

  test("options: foreign keys, another timeout, the file's own journal", () => {
    const db = openSpaceDb(join(dir, "b.db"), { foreignKeys: true, busyTimeoutMs: 250, journal: null });
    expect(pragma(db, "journal_mode")).toBe("delete");
    expect(pragma(db, "busy_timeout")).toBe(250);
    expect(pragma(db, "foreign_keys")).toBe(1);
    db.close();
    const plain = openSpaceDb(join(dir, "b.db"), { journal: null, busyTimeoutMs: null });
    expect(pragma(plain, "busy_timeout")).toBe(0);
    plain.close();
  });

  test("create: false refuses a missing file", () => {
    expect(() => openSpaceDb(join(dir, "missing.db"), { create: false })).toThrow();
  });

  test("read-only: sets nothing and cannot write", () => {
    const rw = openSpaceDb(join(dir, "c.db"));
    rw.exec("CREATE TABLE t (x INTEGER)");
    rw.close();
    const ro = openSpaceDb(join(dir, "c.db"), { readonly: true });
    expect(pragma(ro, "busy_timeout")).toBe(0);
    expect(ro.query("SELECT count(*) AS n FROM t").get()).toEqual({ n: 0 });
    expect(() => ro.exec("INSERT INTO t VALUES (1)")).toThrow();
    ro.close();
  });

  test(":memory: opens with the same defaults", () => {
    const db = openSpaceDb(":memory:");
    expect(pragma(db, "journal_mode")).toBe("memory");
    expect(pragma(db, "busy_timeout")).toBe(5000);
    db.close();
  });
});

describe("addMissingColumns", () => {
  test("adds only what is missing, in the order given, and returns the names", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, b TEXT)");
    expect(addMissingColumns(db, "t", { a: "TEXT", b: "TEXT", c: "INTEGER NOT NULL DEFAULT 0" })).toEqual(["a", "c"]);
    expect(db.query<{ name: string }, []>("PRAGMA table_info(t)").all().map((c) => c.name)).toEqual(["id", "b", "a", "c"]);
    expect(addMissingColumns(db, "t", { a: "TEXT", c: "INTEGER NOT NULL DEFAULT 0" })).toEqual([]);
    db.close();
  });

  test("an existing row gets the default", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t (id) VALUES (1)");
    addMissingColumns(db, "t", { kind: "TEXT NOT NULL DEFAULT 'user'" });
    expect(db.query("SELECT kind FROM t").get()).toEqual({ kind: "user" });
    db.close();
  });
});
