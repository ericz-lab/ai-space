/**
 * `space pages import wpages` (docs/pages.md#importing-the-apps-pages): the wpages app's pages, versions, files,
 * comment threads, messages and conversation bindings, brought into the Space's own tables. The
 * app's database is copied (with its `-wal` and `-shm`) to a temporary directory and the copy is
 * read, so a running wpages is never written to; its files are read from `<from>/objects/`. Nothing
 * of the app is deleted, moved or uninstalled.
 *
 * Every row brought over carries an import key (`wpages/<name>`, `wpages/thread/<id>`,
 * `wpages/message/<id>`; a version is its page and number), so a second run adds nothing. A page
 * whose name is already taken here by a page published in the Space is skipped whole, with the
 * reason. A binding to the app's own `wpages/editor` is not carried over: that agent publishes into
 * the app, so the page's next message starts the Space's editor instead.
 */
import { Database } from "bun:sqlite";
import { copyFile, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { siteUrl, type Config } from "./config.ts";
import { PageError } from "./errors.ts";
import { cleanOrigin } from "./origin.ts";
import { PAGE_EDITOR_AGENT } from "../agents/builtin.ts";
import type { Files, Store } from "./store.ts";

/** The app's own address for its pages, as its manifest set it (`WPAGES_SITE_PORT: 9191`). */
export const WPAGES_OLD_BASE = "http://127.0.0.1:9191";
/** The app's editor agent: a binding to it is not carried over. */
export const WPAGES_EDITOR = "wpages/editor";

export type ImportReport = {
  source: string;
  dryRun: boolean;
  /** Added by this run. */
  added: { sites: number; versions: number; objects: number; threads: number; messages: number; bindings: number };
  /** Already here from an earlier run. */
  already: { sites: number; versions: number; objects: number; threads: number; messages: number; bindings: number };
  skipped: { item: string; reason: string }[];
  /** Each page's address before (the app's) and after (the Space's pages listener). */
  addresses: { name: string; from: string; to: string }[];
};

type Row = Record<string, string | number | null>;

/** The database file in the app's data directory (`main.db` under ai-space's `storage: sqlite`, else `wpages.db`). */
async function findDb(from: string): Promise<string> {
  const st = await stat(from).catch(() => null);
  if (!st) throw new PageError("import_source", 400, `${from}: no such file or directory`);
  if (st.isFile()) return from;
  for (const name of ["main.db", "wpages.db"]) {
    const s = await stat(join(from, name)).catch(() => null);
    if (s?.isFile() && s.size > 0) return join(from, name);
  }
  throw new PageError("import_source", 400, `${from}: no main.db or wpages.db with data`);
}

const has = (db: Database, table: string) => Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
const columns = (db: Database, table: string) => new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((c) => c.name));

export async function importWpages(opts: { store: Store; config: Config; from: string; dryRun?: boolean; oldBase?: string }): Promise<ImportReport> {
  const { store, config } = opts;
  const dryRun = opts.dryRun === true;
  const dbPath = await findDb(opts.from);
  const dataDir = dbPath === opts.from ? join(opts.from, "..") : opts.from;
  const objectsDir = join(dataDir, "objects");
  const tmp = await mkdtemp(join(tmpdir(), "pages-import-"));
  const report: ImportReport = {
    source: dbPath,
    dryRun,
    added: { sites: 0, versions: 0, objects: 0, threads: 0, messages: 0, bindings: 0 },
    already: { sites: 0, versions: 0, objects: 0, threads: 0, messages: 0, bindings: 0 },
    skipped: [],
    addresses: [],
  };
  try {
    const copy = join(tmp, "source.db");
    await copyFile(dbPath, copy);
    for (const ext of ["-wal", "-shm"]) await copyFile(`${dbPath}${ext}`, `${copy}${ext}`).catch(() => {});
    const src = new Database(copy);
    try {
      if (!has(src, "sites") || !has(src, "versions")) throw new PageError("import_source", 400, `${dbPath}: not a W-Pages database (no sites and versions tables)`);
      const vcols = columns(src, "versions");
      const sites = src.query<Row, []>("SELECT * FROM sites ORDER BY created_at").all();
      const versions = src.query<Row, []>(`SELECT site, num, files, bytes, count, note, ${vcols.has("origin") ? "origin" : "NULL AS origin"}, created_at FROM versions ORDER BY site, num`).all();
      const threads = has(src, "threads") ? src.query<Row, []>("SELECT * FROM threads ORDER BY id").all() : [];
      const mcols = has(src, "messages") ? columns(src, "messages") : new Set<string>();
      const messages = mcols.size ? src.query<Row, []>(`SELECT *${mcols.has("thread") ? "" : ", NULL AS thread"} FROM messages ORDER BY id`).all() : [];
      const bindings = has(src, "bindings") ? src.query<Row, []>("SELECT * FROM bindings").all() : [];

      const taken = new Set<string>();
      const db = store.db;
      for (const s of sites) {
        const name = String(s.name);
        const here = db.query<{ import_key: string | null }, [string]>("SELECT import_key FROM pages_sites WHERE name = ?").get(name);
        if (here && here.import_key !== `wpages/${name}`) {
          taken.add(name);
          report.skipped.push({ item: `page ${name}`, reason: "a page of that name was published in the Space already; rename one of them and import again" });
        }
      }
      const wanted = (site: unknown) => !taken.has(String(site));

      // Files first: content-addressed, so copying one twice is harmless, and the rows below only name them.
      const needed = new Set<string>();
      const versionHere = (site: string, num: number) => Boolean(db.query("SELECT 1 FROM pages_versions WHERE site = ? AND num = ?").get(site, num));
      // The files of versions imported before count as already here, once each.
      const present = new Set<string>();
      for (const v of versions) {
        if (!wanted(v.site)) continue;
        const into = versionHere(String(v.site), Number(v.num)) ? present : needed;
        for (const f of Object.values(parseFiles(v.files))) into.add(f.sha);
      }
      for (const sha of present) if (!needed.has(sha)) report.already.objects++;
      const newObjects: { sha: string; size: number }[] = [];
      for (const sha of needed) {
        if (db.query("SELECT 1 FROM pages_objects WHERE sha = ?").get(sha) && (await store.objects.get(sha))) {
          report.already.objects++;
          continue;
        }
        const file = Bun.file(join(objectsDir, sha));
        if (!(await file.exists())) {
          report.skipped.push({ item: `file ${sha.slice(0, 12)}`, reason: `missing from ${objectsDir}; the versions that use it are imported and answer 502 for that file` });
          continue;
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!dryRun) await store.objects.put(sha, bytes);
        newObjects.push({ sha, size: bytes.byteLength });
      }
      report.added.objects = newObjects.length;

      const apply = db.transaction(() => {
        const now = Date.now();
        for (const o of newObjects) db.query("INSERT OR IGNORE INTO pages_objects (sha, size, created_at) VALUES (?, ?, ?)").run(o.sha, o.size, now);
        for (const s of sites) {
          const name = String(s.name);
          if (!wanted(name)) continue;
          const key = `wpages/${name}`;
          if (db.query("SELECT 1 FROM pages_sites WHERE import_key = ?").get(key)) report.already.sites++;
          else {
            db.query("INSERT INTO pages_sites (name, visibility, spa, current, created_at, updated_at, import_key) VALUES (?, ?, ?, ?, ?, ?, ?)").run(name, s.visibility === "unlisted" ? "unlisted" : "public", Number(s.spa) === 1 ? 1 : 0, Number(s.current), Number(s.created_at), Number(s.updated_at), key);
            report.added.sites++;
          }
          report.addresses.push({ name, from: `${(opts.oldBase ?? WPAGES_OLD_BASE).replace(/\/+$/, "")}/p/${name}/`, to: siteUrl(config, name) });
        }
        for (const v of versions) {
          if (!wanted(v.site)) continue;
          const site = String(v.site);
          const num = Number(v.num);
          if (versionHere(site, num)) {
            report.already.versions++;
            continue;
          }
          const origin = cleanOrigin(v.origin);
          db.query("INSERT INTO pages_versions (site, num, files, bytes, count, note, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(site, num, String(v.files), Number(v.bytes), Number(v.count), String(v.note ?? ""), origin ? JSON.stringify(origin) : null, Number(v.created_at));
          report.added.versions++;
        }
        // A page's current version must exist; an older database may point past what it kept.
        for (const s of sites) {
          const name = String(s.name);
          if (!wanted(name)) continue;
          const cur = db.query<{ current: number }, [string]>("SELECT current FROM pages_sites WHERE name = ?").get(name);
          if (cur && !versionHere(name, cur.current)) {
            const last = db.query<{ m: number | null }, [string]>("SELECT MAX(num) AS m FROM pages_versions WHERE site = ?").get(name)?.m;
            if (last != null) db.query("UPDATE pages_sites SET current = ? WHERE name = ?").run(last, name);
          }
        }
        const threadIds = new Map<number, number>();
        for (const t of threads) {
          if (!wanted(t.site)) continue;
          const key = `wpages/thread/${t.id}`;
          const here = db.query<{ id: number }, [string]>("SELECT id FROM pages_threads WHERE import_key = ?").get(key);
          if (here) {
            threadIds.set(Number(t.id), here.id);
            report.already.threads++;
            continue;
          }
          const r = db.query<{ id: number }, (string | number | null)[]>("INSERT INTO pages_threads (site, anchor, resolved, created_at, resolved_at, import_key) VALUES (?, ?, ?, ?, ?, ?) RETURNING id").get(String(t.site), partsOf(String(t.anchor)), Number(t.resolved) === 1 ? 1 : 0, Number(t.created_at), t.resolved_at === null ? null : Number(t.resolved_at), key);
          threadIds.set(Number(t.id), r!.id);
          report.added.threads++;
        }
        for (const m of messages) {
          if (!wanted(m.site)) continue;
          const key = `wpages/message/${m.id}`;
          if (db.query("SELECT 1 FROM pages_messages WHERE import_key = ?").get(key)) {
            report.already.messages++;
            continue;
          }
          // A message from before the app had threads joins one whole-page thread of its page, as the app's own start does.
          let thread = m.thread === null ? null : (threadIds.get(Number(m.thread)) ?? null);
          if (thread === null) {
            const key = `wpages/thread/page-${String(m.site)}`;
            thread = db.query<{ id: number }, [string]>("SELECT id FROM pages_threads WHERE import_key = ?").get(key)?.id ?? null;
            if (thread === null) {
              thread = db.query<{ id: number }, (string | number)[]>("INSERT INTO pages_threads (site, anchor, created_at, import_key) VALUES (?, ?, ?, ?) RETURNING id").get(String(m.site), JSON.stringify({ kind: "page", path: "/", selector: "" }), Number(m.created_at), key)!.id;
              report.added.threads++;
            }
          }
          // A turn the app was still following belongs to the app: here it is over.
          const running = m.status === "running";
          db.query(
            `INSERT INTO pages_messages (site, thread, text, chips, status, reply, steps, mode, agent, session, run_id, last_seq, base, version, error, detail, created_at, finished_at, import_key)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            String(m.site), thread, String(m.text ?? ""), partsOf(String(m.chips ?? "[]")), running ? "failed" : String(m.status), String(m.reply ?? ""), String(m.steps ?? "[]"),
            m.mode === null ? null : String(m.mode), m.agent === null ? null : String(m.agent), m.session === null ? null : String(m.session), m.run_id === null ? null : String(m.run_id),
            Number(m.last_seq ?? 0), Number(m.base), m.version === null ? null : Number(m.version), running ? "interrupted" : String(m.error ?? ""), String(m.detail ?? ""),
            Number(m.created_at), running ? Number(m.created_at) : m.finished_at === null ? null : Number(m.finished_at), key,
          );
          report.added.messages++;
        }
        for (const b of bindings) {
          const site = String(b.site);
          if (!wanted(site)) continue;
          if (b.agent === WPAGES_EDITOR) {
            report.skipped.push({ item: `binding of ${site}`, reason: `${WPAGES_EDITOR} publishes into the app; the next message starts ${PAGE_EDITOR_AGENT}` });
            continue;
          }
          const here = db.query<{ session: string }, [string]>("SELECT session FROM pages_bindings WHERE site = ?").get(site);
          if (here) {
            if (here.session === String(b.session)) report.already.bindings++;
            else report.skipped.push({ item: `binding of ${site}`, reason: "the page is bound to another conversation here already" });
            continue;
          }
          db.query("INSERT INTO pages_bindings (site, agent, session, updated_at) VALUES (?, ?, ?, ?)").run(site, String(b.agent), String(b.session), Number(b.updated_at));
          report.added.bindings++;
        }
        if (dryRun) throw new DryRun();
      });
      try {
        apply();
      } catch (e) {
        if (!(e instanceof DryRun)) throw e;
      }
    } finally {
      src.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  return report;
}

/** Thrown inside the transaction to roll a dry run back after counting. */
class DryRun extends Error {}

/** Comments stored before the app's kinds had parts (`board`, `boardTitle`, `kind: "board"`): the same thing, renamed, as the app's own start does. */
export function partsOf(json: string): string {
  return json.replaceAll('"boardTitle":', '"partTitle":').replaceAll('"board":', '"part":').replaceAll('"kind":"board"', '"kind":"part"');
}

function parseFiles(raw: unknown): Files {
  try {
    const v: unknown = JSON.parse(String(raw ?? "{}"));
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Files = {};
    for (const [path, e] of Object.entries(v)) {
      if (e && typeof e === "object" && typeof (e as { sha?: unknown }).sha === "string") {
        const f = e as { sha: string; size?: unknown; type?: unknown };
        out[path] = { sha: f.sha, size: Number(f.size ?? 0), type: typeof f.type === "string" ? f.type : "application/octet-stream" };
      }
    }
    return out;
  } catch {
    return {};
  }
}
