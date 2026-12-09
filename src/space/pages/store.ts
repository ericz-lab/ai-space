/**
 * Sites, their versions and the conversation about each. A version is a map of path -> object
 * plus where it came from (origin.ts); publishing writes the missing objects, adds a version and
 * moves the site's pointer. Rollback only moves the pointer. Messages are what the person sent
 * from the viewer and what the agent answered; a binding says which agent conversation a page
 * continues in.
 */
import { Database } from "bun:sqlite";
import { kindOf, kindSql } from "./kinds/index.ts";
import type { Warning } from "./kinds/types.ts";
import { PageError } from "./errors.ts";
import type { Origin } from "./origin.ts";
import { sha256, type ObjectStore } from "./objects.ts";

export type Visibility = "public" | "unlisted";
export type FileEntry = { sha: string; size: number; type: string };
export type Files = Record<string, FileEntry>;
export type Site = {
  name: string;
  visibility: Visibility;
  spa: boolean;
  current: number;
  versions: number;
  bytes: number;
  files: number;
  /** The current version's kind (src/kinds): "page", "design", ... */
  kind: string;
  createdAt: number;
  updatedAt: number;
};
/** `kind`: the version's kind (src/kinds), from the marker file at its root. */
export type Version = { num: number; bytes: number; files: number; note: string; origin: Origin | null; createdAt: number; current: boolean; kind: string };
export type Upload = { path: string; bytes: Uint8Array };

/** A part of the page someone selected and attached to a message. */
export type Chip = {
  /** `page`: a thread about the whole page (only as a thread's anchor, never on a message). */
  kind: "element" | "text" | "page" | "part" | "item";
  /** The URL path inside the page (`/`, `/about.html`). */
  path: string;
  /** A CSS selector for the element (for text: the element around the selection). */
  selector: string;
  tag?: string;
  /** The element's text and a cut of its outer HTML, so the agent can find it in the source. */
  text?: string;
  html?: string;
  /** The selected words, for `text`. */
  quote?: string;
  /** Where in the element the person clicked, as fractions of its box (0..1); the pin sits there. */
  x?: number;
  y?: number;
  /**
   * On a kind with parts (a design's boards, ...): the part (its id and title) the element is on,
   * and the element's box in that part's px when it was picked. `kind: "part"` is a whole part
   * (`selector` empty; x/y place its pin).
   */
  part?: string;
  partTitle?: string;
  /**
   * `kind: "item"`: an anchor the page's kind owns (a cell or range, a whiteboard item, a block, a
   * moment): its stable `key`, a `label` for people, a `detail` for the agent, and the kind's own
   * `data` to re-find it on another version (at most 2000 characters of JSON).
   */
  key?: string;
  label?: string;
  detail?: string;
  data?: Record<string, unknown>;
  box?: { x: number; y: number; w: number; h: number };
};
export type MessageStatus = "running" | "done" | "failed" | "stopped";
/** How a message reached an agent: into the conversation that made the page, or a new one with W-Pages' editor. */
export type MessageMode = "continued" | "new";
export type Message = {
  id: number;
  site: string;
  /** The thread this message belongs to; `null` for a message about the whole page. */
  thread: number | null;
  text: string;
  chips: Chip[];
  status: MessageStatus;
  /** The agent's answer as it streams, and one line per step it took (tools), the newest last. */
  reply: string;
  steps: string[];
  mode: MessageMode | null;
  agent: string | null;
  session: string | null;
  runId: string | null;
  lastSeq: number;
  /** The version shown when the message was sent, and the version published while it ran. */
  base: number;
  version: number | null;
  error: string;
  detail: string;
  createdAt: number;
  finishedAt: number | null;
};
/**
 * A thread: messages about one element of the page, shown as a pin beside it. The anchor is the
 * first selection of the message that opened it; it is found again by its selector in each version.
 */
export type Thread = { id: number; site: string; anchor: Chip; resolved: boolean; createdAt: number; resolvedAt: number | null };
/** The conversation a page is bound to after W-Pages sent a message there. */
export type Binding = { site: string; agent: string; session: string; updatedAt: number };

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set(["www", "api", "admin", "app", "mail", "smtp", "static", "cdn", "ns1", "ns2", "status", "p", "preview"]);

export function checkName(name: string): string {
  const n = name.trim().toLowerCase();
  if (!NAME.test(n)) throw new PageError("name_invalid", 400, n);
  if (RESERVED.has(n)) throw new PageError("name_reserved", 400, n);
  return n;
}

export function isName(s: string): boolean {
  return NAME.test(s);
}

/** A name from a file or folder name: `My Report.html` -> `my-report`. */
export function slug(s: string): string {
  const base = s.replace(/\.(html?|zip)$/i, "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return base.slice(0, 40).replace(/-+$/, "") || "page";
}

function randomSuffix(n = 6): string {
  const abc = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, (b) => abc[b % abc.length]).join("");
}

export function cleanPath(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/").filter((s) => s !== "" && s !== ".");
  if (parts.some((s) => s === ".." || s.includes("\0"))) throw new PageError("bad_path", 400, p);
  if (!parts.length) throw new PageError("bad_path", 400, p);
  return parts.join("/");
}

/** A version's kind from its file map (the registry builds the SQL). */
const KIND_SQL = kindSql("v.files");

const JUNK = /(^|\/)(\.DS_Store|Thumbs\.db|__MACOSX(\/.*)?|\.git(\/.*)?)$/;

/**
 * Clean paths, drop junk, strip one shared top folder, and make a lone HTML file the index. The
 * marker file at the root decides the page's kind (src/kinds); that kind checks the files.
 */
export function normalize(uploads: Upload[]): Upload[] {
  return checkUpload(uploads).files;
}

/** normalize, with the kind's warnings (problems that still publish). */
export function checkUpload(uploads: Upload[]): { files: Upload[]; warnings: Warning[] } {
  let files = uploads.map((u) => ({ path: cleanPath(u.path), bytes: u.bytes })).filter((f) => !JUNK.test(f.path) && !f.path.startsWith("__MACOSX/"));
  if (!files.length) throw new PageError("no_files");
  const rooted = () => kindOf((p) => files.some((f) => f.path === p)) !== null;
  const first = files[0]!.path.split("/")[0]!;
  if (!rooted() && files.every((f) => f.path.startsWith(`${first}/`))) {
    files = files.map((f) => ({ ...f, path: f.path.slice(first.length + 1) }));
  }
  const htmls = files.filter((f) => /\.html?$/i.test(f.path));
  if (!rooted() && htmls.length === 1 && !htmls[0]!.path.includes("/")) {
    htmls[0]!.path = "index.html";
  }
  if (!rooted()) throw new PageError("no_index");
  // `_k/` belongs to the page's kind (src/kinds: `serveExtra`), never to a published file.
  const reserved = files.find((f) => f.path === "_k" || f.path.startsWith("_k/"));
  if (reserved) throw new PageError("reserved_path", 400, reserved.path);
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  const warnings = kindOf((p) => byPath.has(p))!.validate?.(byPath) ?? [];
  const seen = new Set<string>();
  for (const f of files) {
    if (seen.has(f.path)) throw new PageError("duplicate_path", 400, f.path);
    seen.add(f.path);
  }
  return { files, warnings };
}

export function contentType(path: string): string {
  const t = Bun.file(path).type;
  if (t && t !== "application/octet-stream") return t;
  return /\.(md|txt)$/i.test(path) ? "text/plain;charset=utf-8" : "application/octet-stream";
}

export type StoreOptions = { maxSiteBytes: number; maxFiles: number; keepVersions: number; now?: () => number };

export class Store {
  readonly db: Database;
  private now: () => number;
  constructor(path: string, readonly objects: ObjectStore, readonly opts: StoreOptions) {
    this.db = new Database(path, { create: true, strict: true });
    this.now = opts.now ?? Date.now;
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sites (
        name TEXT PRIMARY KEY,
        visibility TEXT NOT NULL DEFAULT 'public',
        spa INTEGER NOT NULL DEFAULT 0,
        current INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS versions (
        site TEXT NOT NULL REFERENCES sites(name) ON DELETE CASCADE,
        num INTEGER NOT NULL,
        files TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        count INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (site, num)
      );
      CREATE TABLE IF NOT EXISTS objects (
        sha TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site TEXT NOT NULL REFERENCES sites(name) ON DELETE CASCADE,
        text TEXT NOT NULL,
        chips TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        reply TEXT NOT NULL DEFAULT '',
        steps TEXT NOT NULL DEFAULT '[]',
        mode TEXT,
        agent TEXT,
        session TEXT,
        run_id TEXT,
        last_seq INTEGER NOT NULL DEFAULT 0,
        base INTEGER NOT NULL,
        version INTEGER,
        error TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS messages_site ON messages (site, id);
      CREATE TABLE IF NOT EXISTS threads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site TEXT NOT NULL REFERENCES sites(name) ON DELETE CASCADE,
        anchor TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS threads_site ON threads (site, id);
      CREATE TABLE IF NOT EXISTS bindings (
        site TEXT PRIMARY KEY REFERENCES sites(name) ON DELETE CASCADE,
        agent TEXT NOT NULL,
        session TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    this.migrate();
  }

  /**
   * Older databases (this app was called Galley): versions get an origin column, and the one-shot
   * revisions, which this version no longer has, are folded into the notes of the versions they
   * made before their table goes.
   */
  private migrate() {
    const cols = this.db.query("PRAGMA table_info(versions)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "origin")) this.db.exec("ALTER TABLE versions ADD COLUMN origin TEXT");
    const mcols = this.db.query("PRAGMA table_info(messages)").all() as { name: string }[];
    if (!mcols.some((c) => c.name === "thread")) this.db.exec("ALTER TABLE messages ADD COLUMN thread INTEGER REFERENCES threads(id) ON DELETE CASCADE");
    // Design comments were stored with board fields before kinds had parts: the same thing, renamed.
    const part = (col: string) => `replace(replace(replace(${col}, '"boardTitle":', '"partTitle":'), '"board":', '"part":'), '"kind":"board"', '"kind":"part"')`;
    this.db.exec(`UPDATE threads SET anchor = ${part("anchor")} WHERE anchor LIKE '%"board":%'`);
    this.db.exec(`UPDATE messages SET chips = ${part("chips")} WHERE chips LIKE '%"board":%'`);
    // Messages from the old top bar had no thread: they become one thread about the whole page, per page.
    const loose = this.db.query("SELECT site, MIN(created_at) AS at FROM messages WHERE thread IS NULL GROUP BY site").all() as { site: string; at: number }[];
    for (const l of loose) {
      this.db.transaction(() => {
        const r = this.db.query("INSERT INTO threads (site, anchor, created_at) VALUES (?, ?, ?) RETURNING id").get(l.site, JSON.stringify({ kind: "page", path: "/", selector: "" }), l.at) as { id: number };
        this.db.query("UPDATE messages SET thread = ? WHERE site = ? AND thread IS NULL").run(r.id, l.site);
      })();
    }
    const old = this.db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'revisions'").get();
    if (!old) return;
    this.db.transaction(() => {
      const rows = this.db.query("SELECT site, base, version, annotations FROM revisions WHERE status = 'done' AND version IS NOT NULL").all() as { site: string; base: number; version: number; annotations: string }[];
      for (const r of rows) {
        let notes: string[] = [];
        try {
          notes = (JSON.parse(r.annotations) as { note?: string }[]).map((a) => String(a.note ?? "").trim()).filter(Boolean);
        } catch {
          // unreadable: the note says only where it came from
        }
        const note = `AI edit from v${r.base}${notes.length ? `: ${notes.join("; ")}` : ""}`.slice(0, 200);
        this.db.query("UPDATE versions SET note = ? WHERE site = ? AND num = ? AND note = ''").run(note, r.site, r.version);
      }
      this.db.exec("DROP INDEX IF EXISTS revisions_site; DROP TABLE revisions;");
    })();
  }

  private listeners = new Set<(name: string) => void>();
  /** Told after a page is published, rolled back, changed or removed. */
  onChange(fn: (name: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private changed(name: string) {
    for (const fn of this.listeners) {
      try {
        fn(name);
      } catch (e) {
        console.error("[wpages] listener", e);
      }
    }
  }

  close() {
    this.db.close();
  }

  private siteQuery(where = "") {
    return `SELECT s.*, v.bytes, v.count, ${KIND_SQL} AS kind, (SELECT COUNT(*) FROM versions x WHERE x.site = s.name) AS nversions
      FROM sites s JOIN versions v ON v.site = s.name AND v.num = s.current ${where}`;
  }

  list(): Site[] {
    return (this.db.query(`${this.siteQuery()} ORDER BY s.updated_at DESC`).all() as Row[]).map(toSite);
  }

  get(name: string): Site | null {
    const r = this.db.query(this.siteQuery("WHERE s.name = ?")).get(name) as Row | null;
    return r ? toSite(r) : null;
  }

  /** The files of a version (the current one by default); `null` when there is no such site or version. */
  files(name: string, num?: number): { site: Site; num: number; files: Files } | null {
    const site = this.get(name);
    if (!site) return null;
    const n = num ?? site.current;
    const r = this.db.query("SELECT files FROM versions WHERE site = ? AND num = ?").get(name, n) as { files: string } | null;
    if (!r) return null;
    return { site, num: n, files: JSON.parse(r.files) as Files };
  }

  versions(name: string): Version[] {
    const site = this.get(name);
    if (!site) throw new PageError("not_found", 404, name);
    const rows = this.db.query(`SELECT num, bytes, count, note, origin, created_at, ${KIND_SQL} AS kind FROM versions v WHERE site = ? ORDER BY num DESC`).all(name) as Row[];
    return rows.map((r) => ({
      num: Number(r.num),
      bytes: Number(r.bytes),
      files: Number(r.count),
      note: String(r.note),
      origin: parseOrigin(r.origin),
      createdAt: Number(r.created_at),
      current: Number(r.num) === site.current,
      kind: String(r.kind),
    }));
  }

  /** A free name for a new page: the wish, or the wish with `-2`, `-3`; secret links get a random tail. */
  private freeName(wish: string, unlisted: boolean): string {
    const base = slug(wish);
    if (unlisted) {
      for (;;) {
        const n = `${base.slice(0, 50)}-${randomSuffix()}`;
        if (!this.get(n)) return n;
      }
    }
    let n = RESERVED.has(base) ? `${base}-page` : base;
    for (let i = 2; this.get(n); i++) n = `${base}-${i}`;
    return n;
  }

  /**
   * `name` set: update that page, or create it with exactly that name.
   * `name` unset: a new page named after `hint` (a file or folder name).
   */
  /** `warnings` receives the kind's warnings (the page publishes anyway). */
  async publish(input: { name?: string; hint?: string; uploads: Upload[]; visibility?: Visibility; spa?: boolean; note?: string; origin?: Origin | null; warnings?: (w: Warning[]) => void }): Promise<Site> {
    const { files, warnings } = checkUpload(input.uploads);
    input.warnings?.(warnings);
    if (files.length > this.opts.maxFiles) throw new PageError("too_many_files", 400, `${files.length} > ${this.opts.maxFiles}`);
    const bytes = files.reduce((s, f) => s + f.bytes.byteLength, 0);
    if (bytes > this.opts.maxSiteBytes) throw new PageError("too_large", 413, `${Math.round(this.opts.maxSiteBytes / 1048576)} MB`);
    if (input.visibility && input.visibility !== "public" && input.visibility !== "unlisted") throw new PageError("bad_request", 400, "visibility");

    let name: string;
    let existing: Site | null = null;
    if (input.name) {
      name = checkName(input.name);
      existing = this.get(name);
    } else {
      name = this.freeName(input.hint ?? "page", input.visibility === "unlisted");
    }

    const map: Files = {};
    for (const f of files) {
      const sha = sha256(f.bytes);
      map[f.path] = { sha, size: f.bytes.byteLength, type: contentType(f.path) };
      if (!this.db.query("SELECT 1 FROM objects WHERE sha = ?").get(sha)) {
        await this.objects.put(sha, f.bytes);
        this.db.query("INSERT OR IGNORE INTO objects (sha, size, created_at) VALUES (?, ?, ?)").run(sha, f.bytes.byteLength, this.now());
      }
    }

    const at = this.now();
    this.db.transaction(() => {
      const num = existing ? (this.db.query("SELECT MAX(num) AS m FROM versions WHERE site = ?").get(name) as { m: number }).m + 1 : 1;
      if (!existing) {
        this.db.query("INSERT INTO sites (name, visibility, spa, current, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
          .run(name, input.visibility ?? "public", input.spa ? 1 : 0, num, at, at);
      }
      this.db.query("INSERT INTO versions (site, num, files, bytes, count, note, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(name, num, JSON.stringify(map), bytes, files.length, (input.note ?? "").slice(0, 200), input.origin ? JSON.stringify(input.origin) : null, at);
      this.db.query("UPDATE sites SET current = ?, updated_at = ? WHERE name = ?").run(num, at, name);
      if (existing && input.visibility) this.db.query("UPDATE sites SET visibility = ? WHERE name = ?").run(input.visibility, name);
      if (existing && input.spa !== undefined) this.db.query("UPDATE sites SET spa = ? WHERE name = ?").run(input.spa ? 1 : 0, name);
      // Keep the newest versions and always the current one.
      this.db.query(`DELETE FROM versions WHERE site = ? AND num <> ? AND num NOT IN (SELECT num FROM versions WHERE site = ? ORDER BY num DESC LIMIT ?)`)
        .run(name, num, name, this.opts.keepVersions);
    })();
    this.changed(name);
    return this.get(name)!;
  }

  update(name: string, patch: { visibility?: Visibility; spa?: boolean; current?: number }): Site {
    const site = this.get(name);
    if (!site) throw new PageError("not_found", 404, name);
    if (patch.visibility !== undefined) {
      if (patch.visibility !== "public" && patch.visibility !== "unlisted") throw new PageError("bad_request", 400, "visibility");
      this.db.query("UPDATE sites SET visibility = ? WHERE name = ?").run(patch.visibility, name);
    }
    if (patch.spa !== undefined) this.db.query("UPDATE sites SET spa = ? WHERE name = ?").run(patch.spa ? 1 : 0, name);
    if (patch.current !== undefined) {
      if (!this.db.query("SELECT 1 FROM versions WHERE site = ? AND num = ?").get(name, patch.current)) throw new PageError("version_not_found", 404, String(patch.current));
      this.db.query("UPDATE sites SET current = ?, updated_at = ? WHERE name = ?").run(patch.current, this.now(), name);
    }
    this.changed(name);
    return this.get(name)!;
  }

  remove(name: string): void {
    const r = this.db.query("DELETE FROM sites WHERE name = ?").run(name);
    if (!r.changes) throw new PageError("not_found", 404, name);
    this.changed(name);
  }

  /** Delete objects no version refers to any more. Returns how many went. */
  async gc(): Promise<number> {
    const used = new Set<string>();
    for (const r of this.db.query("SELECT files FROM versions").all() as { files: string }[]) {
      for (const f of Object.values(JSON.parse(r.files) as Files)) used.add(f.sha);
    }
    let n = 0;
    for (const { sha } of this.db.query("SELECT sha FROM objects").all() as { sha: string }[]) {
      if (used.has(sha)) continue;
      await this.objects.delete(sha);
      this.db.query("DELETE FROM objects WHERE sha = ?").run(sha);
      n++;
    }
    return n;
  }

  /** The newest version that says which conversation made it. */
  latestOrigin(name: string): { num: number; origin: Origin; createdAt: number } | null {
    const r = this.db.query("SELECT num, origin, created_at FROM versions WHERE site = ? AND origin IS NOT NULL ORDER BY num DESC LIMIT 1").get(name) as Row | null;
    const origin = r ? parseOrigin(r.origin) : null;
    return r && origin ? { num: Number(r.num), origin, createdAt: Number(r.created_at) } : null;
  }

  /** The newest version of a page published at or after `since`, if any. */
  versionSince(name: string, since: number): number | null {
    const r = this.db.query("SELECT MAX(num) AS m FROM versions WHERE site = ? AND created_at >= ?").get(name, since) as { m: number | null } | null;
    return r?.m ?? null;
  }

  // ---- the conversation

  binding(site: string): Binding | null {
    const r = this.db.query("SELECT * FROM bindings WHERE site = ?").get(site) as Row | null;
    return r ? { site: String(r.site), agent: String(r.agent), session: String(r.session), updatedAt: Number(r.updated_at) } : null;
  }

  bind(site: string, agent: string, session: string): void {
    this.db.query("INSERT INTO bindings (site, agent, session, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(site) DO UPDATE SET agent = excluded.agent, session = excluded.session, updated_at = excluded.updated_at")
      .run(site, agent, session, this.now());
  }

  unbind(site: string): void {
    this.db.query("DELETE FROM bindings WHERE site = ?").run(site);
  }

  /** A new message, running; one at a time per page. */
  addMessage(site: string, input: { text: string; chips: Chip[]; base: number; thread?: number | null }): Message {
    if (this.db.query("SELECT 1 FROM messages WHERE site = ? AND status = 'running'").get(site)) throw new PageError("busy", 409, site);
    const r = this.db.query("INSERT INTO messages (site, thread, text, chips, status, base, created_at) VALUES (?, ?, ?, ?, 'running', ?, ?) RETURNING id")
      .get(site, input.thread ?? null, input.text, JSON.stringify(input.chips), input.base, this.now()) as { id: number };
    return this.message(r.id)!;
  }

  // ---- threads

  addThread(site: string, anchor: Chip): Thread {
    const r = this.db.query("INSERT INTO threads (site, anchor, created_at) VALUES (?, ?, ?) RETURNING id").get(site, JSON.stringify(anchor), this.now()) as { id: number };
    return this.thread(r.id)!;
  }

  thread(id: number): Thread | null {
    const r = this.db.query("SELECT * FROM threads WHERE id = ?").get(id) as Row | null;
    return r ? toThread(r) : null;
  }

  threads(site: string): Thread[] {
    return (this.db.query("SELECT * FROM threads WHERE site = ? ORDER BY id").all(site) as Row[]).map(toThread);
  }

  /** Resolve or reopen; a resolved thread loses its pin and stays in the page's history. */
  resolveThread(id: number, resolved: boolean): Thread {
    this.db.query("UPDATE threads SET resolved = ?, resolved_at = ? WHERE id = ?").run(resolved ? 1 : 0, resolved ? this.now() : null, id);
    return this.thread(id)!;
  }

  /** A thread and its messages; refused while one of them runs. */
  deleteThread(id: number): void {
    if (this.db.query("SELECT 1 FROM messages WHERE thread = ? AND status = 'running'").get(id)) throw new PageError("busy", 409, `thread ${id}`);
    this.db.transaction(() => {
      this.db.query("DELETE FROM messages WHERE thread = ?").run(id);
      this.db.query("DELETE FROM threads WHERE id = ?").run(id);
    })();
  }

  patchMessage(id: number, patch: Partial<Pick<Message, "reply" | "steps" | "mode" | "agent" | "session" | "runId" | "lastSeq" | "version">>): Message {
    const cols: Record<string, string> = { reply: "reply", steps: "steps", mode: "mode", agent: "agent", session: "session", runId: "run_id", lastSeq: "last_seq", version: "version" };
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || !(k in cols)) continue;
      sets.push(`${cols[k]} = ?`);
      vals.push(k === "steps" ? JSON.stringify(v) : (v as string | number | null));
    }
    if (sets.length) this.db.query(`UPDATE messages SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
    return this.message(id)!;
  }

  finishMessage(id: number, status: Exclude<MessageStatus, "running">, error = "", detail = ""): Message {
    this.db.query("UPDATE messages SET status = ?, error = ?, detail = ?, finished_at = ? WHERE id = ? AND status = 'running'")
      .run(status, error, detail.slice(0, 2000), this.now(), id);
    return this.message(id)!;
  }

  message(id: number): Message | null {
    const r = this.db.query("SELECT * FROM messages WHERE id = ?").get(id) as Row | null;
    return r ? toMessage(r) : null;
  }

  messages(site: string, limit = 400): Message[] {
    return (this.db.query("SELECT * FROM (SELECT * FROM messages WHERE site = ? ORDER BY id DESC LIMIT ?) ORDER BY id").all(site, limit) as Row[]).map(toMessage);
  }

  /** Messages still running, to attach to again after a restart. */
  runningMessages(): Message[] {
    return (this.db.query("SELECT * FROM messages WHERE status = 'running' ORDER BY id").all() as Row[]).map(toMessage);
  }
}

function parseOrigin(v: unknown): Origin | null {
  if (typeof v !== "string" || !v) return null;
  try {
    return JSON.parse(v) as Origin;
  } catch {
    return null;
  }
}

function parseList<T>(v: unknown): T[] {
  try {
    const x = JSON.parse(String(v ?? "[]"));
    return Array.isArray(x) ? (x as T[]) : [];
  } catch {
    return [];
  }
}

type Row = Record<string, number | string | null>;

function toSite(r: Row): Site {
  return {
    name: String(r.name),
    visibility: r.visibility as Visibility,
    spa: Number(r.spa) === 1,
    current: Number(r.current),
    versions: Number(r.nversions),
    bytes: Number(r.bytes),
    files: Number(r.count),
    kind: String(r.kind),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function toThread(r: Row): Thread {
  let anchor: Chip;
  try {
    anchor = JSON.parse(String(r.anchor)) as Chip;
  } catch {
    anchor = { kind: "element", path: "/", selector: "body" };
  }
  return { id: Number(r.id), site: String(r.site), anchor, resolved: Number(r.resolved) === 1, createdAt: Number(r.created_at), resolvedAt: r.resolved_at === null ? null : Number(r.resolved_at) };
}

function toMessage(r: Row): Message {
  return {
    id: Number(r.id),
    site: String(r.site),
    thread: r.thread === null || r.thread === undefined ? null : Number(r.thread),
    text: String(r.text),
    chips: parseList<Chip>(r.chips),
    status: r.status as MessageStatus,
    reply: String(r.reply ?? ""),
    steps: parseList<string>(r.steps),
    mode: (r.mode as MessageMode | null) ?? null,
    agent: r.agent === null ? null : String(r.agent),
    session: r.session === null ? null : String(r.session),
    runId: r.run_id === null ? null : String(r.run_id),
    lastSeq: Number(r.last_seq ?? 0),
    base: Number(r.base),
    version: r.version === null ? null : Number(r.version),
    error: String(r.error ?? ""),
    detail: String(r.detail ?? ""),
    createdAt: Number(r.created_at),
    finishedAt: r.finished_at === null ? null : Number(r.finished_at),
  };
}
