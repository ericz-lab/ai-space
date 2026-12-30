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

/**
 * Each store that moved to `addMissingColumns` against the copy it replaced, kept here verbatim: on the
 * same pre-migration tables (none of the added columns, then the first half of them) both must run the
 * same ALTER statements in the same order and leave the same `sqlite_master` and `PRAGMA table_info`.
 */
describe("addMissingColumns replaces the stores' hand-rolled copies", () => {
  type Entry = { table: string; column: string; ddl: string };
  type Site = { site: string; entries: Entry[]; old: (db: Database) => void; now: (db: Database) => void };
  const rows = (table: string, cols: Record<string, string>): Entry[] => Object.entries(cols).map(([column, ddl]) => ({ table, column, ddl }));
  const pairs = (table: string, list: [string, string][]): Entry[] => list.map(([column, ddl]) => ({ table, column, ddl }));

  // The ADDED_COLUMNS loop of the scheduler, chat, notify, model, bus and shortcuts stores, as it was.
  const oldLoop = (entries: Entry[]) => (db: Database) => {
    for (const { table, column, ddl } of entries) {
      const cols = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
      if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  };
  const newLoop = (entries: Entry[]) => (db: Database) => {
    for (const { table, column, ddl } of entries) addMissingColumns(db, table, { [column]: ddl });
  };
  const listSite = (site: string, entries: Entry[]): Site => ({ site, entries, old: oldLoop(entries), now: newLoop(entries) });

  const scheduler = [...pairs("tasks", [["notify", "TEXT"], ["triggers", "TEXT"]]), ...pairs("runs", [["trigger", "TEXT"], ["events", "TEXT"]]), ...pairs("events", [["peer", "TEXT"]])];
  const chat = pairs("chat_messages", [["state", "TEXT"], ["omitted", "INTEGER"]]);
  const notify = pairs("notifications", [["reply_to", "TEXT"], ["actions", "TEXT"]]);
  const model = pairs("model_calls", [["runtime", "TEXT"], ["mode", "TEXT"], ["model_source", "TEXT"], ["machine", "TEXT"], ["fallback_from", "TEXT"], ["tries", "INTEGER"], ["trace", "TEXT"], ["price_basis", "TEXT"]]);
  const orders: Entry[] = ([
    ["order_topics", "run_id", "TEXT"], ["order_topics", "summary", "TEXT NOT NULL DEFAULT ''"], ["order_topics", "import_key", "TEXT"], ["orders", "import_key", "TEXT"],
    ["order_topics", "model", "TEXT"], ["orders", "model", "TEXT"], ["order_topics", "agent", "TEXT"], ["order_topics", "mode", "TEXT"], ["order_topics", "effort", "TEXT"],
    ["orders", "queued", "INTEGER NOT NULL DEFAULT 0"], ["orders", "topic_settings", "TEXT"], ["order_topics", "kind", "TEXT"], ["order_topics", "group_lead", "TEXT"],
    ["order_topics", "forked_from", "INTEGER"], ["order_topics", "fork_session", "TEXT"], ["orders", "brief", "TEXT"], ["order_topics", "issue_url", "TEXT"],
    ["order_topics", "issue_repo", "TEXT"], ["order_topics", "issue_number", "INTEGER"],
  ] as const).map(([table, column, ddl]) => ({ table, column, ddl }));
  const worktreeCols: [string, string][] = [["pr_number", "INTEGER"], ["pr_url", "TEXT"], ["pr_state", "TEXT"], ["pr_title", "TEXT"], ["pr_checks_passing", "INTEGER"], ["pr_checks_failing", "INTEGER"], ["pr_checks_pending", "INTEGER"], ["pr_checked_at", "INTEGER"], ["pr_lookup", "TEXT"], ["pr_error", "TEXT"], ["pr_held", "TEXT"], ["pr_tip", "TEXT"]];
  const statusCols: [string, string][] = [["status", "TEXT NOT NULL DEFAULT 'idle'"], ["usage", "TEXT"], ["notice", "TEXT"], ["title_by", "TEXT NOT NULL DEFAULT 'auto'"]];
  const connectionCols = { scopes: "TEXT NOT NULL DEFAULT '[]'", fullTrust: "INTEGER NOT NULL DEFAULT 0", alias: "TEXT", remoteName: "TEXT", headersEnv: "TEXT", fallback: "TEXT" };
  const sessionNames = ["runtime", "model", "intent_id", "intent_timezone", "parent_sid", "cwd"];
  const delegationCols: [string, string][] = [["to_seq", "INTEGER NOT NULL DEFAULT 0"], ["unreachable_since", "INTEGER"], ["race_id", "INTEGER"], ["model", "TEXT"]];

  const sites: Site[] = [
    listSite("scheduler/store.ts", scheduler),
    listSite("chat/store.ts", chat),
    listSite("notify/store.ts", notify),
    listSite("model/store.ts", model),
    listSite("bus/store.ts, shortcuts/store.ts (no columns yet)", []),
    listSite("orders/store.ts", orders),
    {
      site: "speech/store.ts",
      entries: rows("speech_calls", { price_basis: "TEXT" }),
      old: (db) => {
        if (!db.query<{ name: string }, []>("PRAGMA table_info(speech_calls)").all().some((c) => c.name === "price_basis")) db.exec("ALTER TABLE speech_calls ADD COLUMN price_basis TEXT");
      },
      now: (db) => addMissingColumns(db, "speech_calls", { price_basis: "TEXT" }),
    },
    {
      site: "worktrees/store.ts",
      entries: pairs("worktrees", worktreeCols),
      old: (db) => {
        const columns = db.query<{ name: string }, []>("PRAGMA table_info(worktrees)").all();
        for (const [column, decl] of worktreeCols) if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE worktrees ADD COLUMN ${column} ${decl}`);
      },
      now: (db) => addMissingColumns(db, "worktrees", Object.fromEntries(worktreeCols)),
    },
    {
      site: "develop/store.ts (fork_sid, then migrateStatus) and develop/rewind-service.ts (fork_at)",
      entries: [...rows("develop_sessions", { fork_sid: "TEXT" }), ...pairs("develop_sessions", statusCols), ...rows("develop_sessions", { fork_at: "TEXT" })],
      old: (db) => {
        if (!db.query<{ name: string }, []>("PRAGMA table_info(develop_sessions)").all().some((c) => c.name === "fork_sid")) db.exec("ALTER TABLE develop_sessions ADD COLUMN fork_sid TEXT");
        const have = new Set(db.query<{ name: string }, []>("PRAGMA table_info(develop_sessions)").all().map((c) => c.name));
        for (const [name, type] of statusCols) if (!have.has(name)) db.exec(`ALTER TABLE develop_sessions ADD COLUMN ${name} ${type}`);
        if (!db.query<{ name: string }, []>("PRAGMA table_info(develop_sessions)").all().some((c) => c.name === "fork_at")) db.exec("ALTER TABLE develop_sessions ADD COLUMN fork_at TEXT");
      },
      now: (db) => {
        addMissingColumns(db, "develop_sessions", { fork_sid: "TEXT" });
        addMissingColumns(db, "develop_sessions", Object.fromEntries(statusCols));
        addMissingColumns(db, "develop_sessions", { fork_at: "TEXT" });
      },
    },
    {
      site: "packages/connections.ts",
      entries: rows("package_connections", connectionCols),
      old: (db) => {
        const columns = new Set((db.query("PRAGMA table_info(package_connections)").all() as { name: string }[]).map((c) => c.name));
        for (const [name, decl] of [["scopes", "TEXT NOT NULL DEFAULT '[]'"], ["fullTrust", "INTEGER NOT NULL DEFAULT 0"], ["alias", "TEXT"], ["remoteName", "TEXT"], ["headersEnv", "TEXT"], ["fallback", "TEXT"]] as const) {
          if (!columns.has(name)) db.exec(`ALTER TABLE package_connections ADD COLUMN ${name} ${decl}`);
        }
      },
      now: (db) => addMissingColumns(db, "package_connections", connectionCols),
    },
    {
      site: "packages/store.ts",
      entries: rows("package_runtime", { port: "INTEGER" }),
      old: (db) => {
        if (!db.query("SELECT 1 FROM pragma_table_info('package_runtime') WHERE name='port'").get()) db.exec("ALTER TABLE package_runtime ADD COLUMN port INTEGER");
      },
      now: (db) => addMissingColumns(db, "package_runtime", { port: "INTEGER" }),
    },
    {
      site: "usage/store.ts",
      entries: rows("usage_device_segments", { app: "TEXT", sequence: "INTEGER NOT NULL DEFAULT -1" }),
      old: (db) => {
        const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(usage_device_segments)").all().map((c) => c.name));
        if (!columns.has("app")) db.exec("ALTER TABLE usage_device_segments ADD COLUMN app TEXT");
        if (!columns.has("sequence")) db.exec("ALTER TABLE usage_device_segments ADD COLUMN sequence INTEGER NOT NULL DEFAULT -1");
      },
      now: (db) => addMissingColumns(db, "usage_device_segments", { app: "TEXT", sequence: "INTEGER NOT NULL DEFAULT -1" }),
    },
    {
      site: "agents/sessions.ts",
      entries: sessionNames.map((column) => ({ table: "chat_sessions", column, ddl: "TEXT" })),
      old: (db) => {
        const columns = db.query<{ name: string }, []>("PRAGMA table_info(chat_sessions)").all();
        for (const name of sessionNames) {
          if (!columns.some((c) => c.name === name)) db.exec(`ALTER TABLE chat_sessions ADD COLUMN ${name} TEXT`);
        }
      },
      now: (db) => addMissingColumns(db, "chat_sessions", { runtime: "TEXT", model: "TEXT", intent_id: "TEXT", intent_timezone: "TEXT", parent_sid: "TEXT", cwd: "TEXT" }),
    },
    {
      site: "agents/runs.ts",
      entries: rows("agent_runs", { trigger: "TEXT NOT NULL DEFAULT 'user'" }),
      old: (db) => {
        const columns = db.query<{ name: string }, []>("PRAGMA table_info(agent_runs)").all();
        if (!columns.some((c) => c.name === "trigger")) db.exec("ALTER TABLE agent_runs ADD COLUMN trigger TEXT NOT NULL DEFAULT 'user'");
      },
      now: (db) => addMissingColumns(db, "agent_runs", { trigger: "TEXT NOT NULL DEFAULT 'user'" }),
    },
    {
      site: "agents/delegation-store.ts",
      entries: pairs("delegations", delegationCols),
      old: (db) => {
        const columns = db.query<{ name: string }, []>("PRAGMA table_info(delegations)").all();
        for (const [column, decl] of delegationCols) if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE delegations ADD COLUMN ${column} ${decl}`);
      },
      now: (db) => addMissingColumns(db, "delegations", Object.fromEntries(delegationCols)),
    },
    {
      site: "feedback/store.ts",
      entries: rows("feedback", { fix_machine: "TEXT", fix_model: "TEXT", order_id: "INTEGER", topic_id: "INTEGER", images: "TEXT" }),
      old: (db) => {
        const cols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(feedback)").all().map((c) => c.name));
        if (!cols.has("fix_machine")) db.exec("ALTER TABLE feedback ADD COLUMN fix_machine TEXT");
        if (!cols.has("fix_model")) db.exec("ALTER TABLE feedback ADD COLUMN fix_model TEXT");
        if (!cols.has("order_id")) db.exec("ALTER TABLE feedback ADD COLUMN order_id INTEGER");
        if (!cols.has("topic_id")) db.exec("ALTER TABLE feedback ADD COLUMN topic_id INTEGER");
        if (!cols.has("images")) db.exec("ALTER TABLE feedback ADD COLUMN images TEXT");
      },
      now: (db) => addMissingColumns(db, "feedback", { fix_machine: "TEXT", fix_model: "TEXT", order_id: "INTEGER", topic_id: "INTEGER", images: "TEXT" }),
    },
  ];

  /** A pre-migration copy: each table with a row and the first `keep` of its added columns. */
  const preMigration = (entries: Entry[], keep: number): Database => {
    const db = new Database(":memory:");
    const tables = [...new Set(entries.map((e) => e.table))];
    for (const t of tables) {
      const kept = entries.filter((e) => e.table === t).slice(0, keep).map((e) => `, ${e.column} ${e.ddl}`).join("");
      db.exec(`CREATE TABLE ${t} (id INTEGER PRIMARY KEY${kept}); CREATE INDEX ${t}_id ON ${t}(id); INSERT INTO ${t} (id) VALUES (1)`);
    }
    return db;
  };
  /** Runs `step` and returns the ALTER statements it ran, in order, and the schema it left. */
  const run = (db: Database, step: (db: Database) => void) => {
    const alters: string[] = [];
    const exec = db.exec.bind(db);
    db.exec = ((sql: string, ...rest: never[]) => {
      if (/^ALTER /.test(sql)) alters.push(sql);
      return exec(sql, ...rest);
    }) as typeof db.exec;
    step(db);
    const master = db.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name").all();
    const info = Object.fromEntries((master as { type: string; name: string }[]).filter((m) => m.type === "table").map((m) => [m.name, db.query(`PRAGMA table_info(${m.name})`).all()]));
    const data = Object.fromEntries((master as { type: string; name: string }[]).filter((m) => m.type === "table").map((m) => [m.name, db.query(`SELECT * FROM ${m.name}`).all()]));
    db.close();
    return { alters, master, info, data };
  };

  for (const s of sites) {
    test(s.site, () => {
      const most = Math.max(0, ...s.entries.map((e) => s.entries.filter((x) => x.table === e.table).length));
      for (const keep of [0, Math.ceil(most / 2), most]) {
        const before = run(preMigration(s.entries, keep), s.old);
        const after = run(preMigration(s.entries, keep), s.now);
        expect(after).toEqual(before);
        if (keep === 0) expect(after.alters.length).toBe(s.entries.length);
      }
    });
  }
});
