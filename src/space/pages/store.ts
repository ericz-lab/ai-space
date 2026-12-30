/**
 * Sites, their versions and the conversation about each. A version is a map of path -> object
 * plus where it came from (origin.ts); publishing writes the missing objects, adds a version and
 * moves the site's pointer. Rollback only moves the pointer. Messages are what the person sent
 * from the viewer and what the agent answered; a binding says which agent conversation a page
 * continues in.
 */
import type { Database } from "bun:sqlite";
import { kindOf, kindSql } from "./kinds/index.ts";
import type { Warning } from "./kinds/types.ts";
import { PageError } from "./errors.ts";
import { cleanOrigin, sessionsOf, type Origin } from "./origin.ts";
import { JUNK, LEFT_OUT, leaveOut, leftOutText } from "./left-out.ts";
import { sha256, type ObjectStore } from "./objects.ts";
import { utf8Html } from "../encoding.ts";
import { DecodeError, decode, fields, number, object, oneOf, optional, record, string } from "../decode.ts";

/** A version's files as stored: path -> its object, size and content type. */
const FILES = record(object({ sha: string, size: number, type: string }));
const BOX = object({ x: number, y: number, w: number, h: number });
/** A stored anchor (a chip): the fields `Chip` names, each checked; others dropped. */
const CHIP = object({
  kind: oneOf(["element", "text", "page", "part", "item"]),
  path: string,
  selector: string,
  tag: optional(string),
  text: optional(string),
  html: optional(string),
  quote: optional(string),
  x: optional(number),
  y: optional(number),
  part: optional(string),
  partTitle: optional(string),
  key: optional(string),
  label: optional(string),
  detail: optional(string),
  data: optional(fields),
  box: optional(BOX),
});

/** A thread's anchor; one that does not read (it never should) anchors on the page's body. */
function decodeAnchor(json: string): Chip {
  try {
    return decode(json, CHIP, "pages_threads.anchor");
  } catch (e) {
    if (e instanceof DecodeError) return { kind: "element", path: "/", selector: "body" };
    throw e;
  }
}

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
  /** The current version's kind (kinds/): "page", "design", ... */
  kind: string;
  /** The current version's own title, for a kind that has one (kinds/types.ts `title`); else "". */
  title: string;
  createdAt: number;
  updatedAt: number;
};
/** `kind`: the version's kind (kinds/), from the marker file at its root. */
export type Version = { num: number; bytes: number; files: number; note: string; origin: Origin | null; createdAt: number; current: boolean; kind: string; /** Made by hand in the viewer (`edit`), not published. */ edited: boolean };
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

const isJunk = (path: string) => JUNK.test(path) || path.startsWith("__MACOSX/");

/** What is stored of a file: every page is served as UTF-8, so HTML in GBK becomes that. */
const asStored = (u: Upload) => (/\.html?$/i.test(u.path) ? utf8Html(u.bytes) : u.bytes);

/**
 * Clean paths, drop junk, strip one shared top folder, and make a lone HTML file the index. The
 * marker file at the root decides the page's kind (kinds/); that kind checks the files.
 */
export function normalize(uploads: Upload[]): Upload[] {
  return checkUpload(uploads).files;
}

/** normalize, with the kind's warnings (problems that still publish). */
export function checkUpload(uploads: Upload[]): { files: Upload[]; warnings: Warning[] } {
  let files = uploads.map((u) => ({ path: cleanPath(u.path), bytes: u.bytes })).filter((f) => !isJunk(f.path));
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
  // `_k/` belongs to the page's kind (kinds/: `serveExtra`), never to a published file.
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

/** How long hand edits go into the version they started (`Store.edit`). */
const EDIT_SPAN = 60 * 60_000;

export type StoreOptions = { maxSiteBytes: number; maxFiles: number; keepVersions: number; now?: () => number };

/**
 * The tables, in the Space's own database with the `pages_` prefix (docs/pages.md#data). Foreign keys
 * are declared, but removing a page deletes its rows itself, whether or not the handle enforces them.
 * `import_key` marks a row brought over from the wpages app (import.ts), so a second import adds nothing.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS pages_sites (
  name TEXT PRIMARY KEY,
  visibility TEXT NOT NULL DEFAULT 'public',
  spa INTEGER NOT NULL DEFAULT 0,
  current INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  import_key TEXT
);
CREATE TABLE IF NOT EXISTS pages_versions (
  site TEXT NOT NULL REFERENCES pages_sites(name) ON DELETE CASCADE,
  num INTEGER NOT NULL,
  files TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  count INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  origin TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (site, num)
);
CREATE TABLE IF NOT EXISTS pages_objects (
  sha TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pages_threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL REFERENCES pages_sites(name) ON DELETE CASCADE,
  anchor TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  import_key TEXT
);
CREATE INDEX IF NOT EXISTS pages_threads_site ON pages_threads (site, id);
CREATE TABLE IF NOT EXISTS pages_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL REFERENCES pages_sites(name) ON DELETE CASCADE,
  thread INTEGER REFERENCES pages_threads(id) ON DELETE CASCADE,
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
  finished_at INTEGER,
  import_key TEXT
);
CREATE INDEX IF NOT EXISTS pages_messages_site ON pages_messages (site, id);
CREATE TABLE IF NOT EXISTS pages_bindings (
  site TEXT PRIMARY KEY REFERENCES pages_sites(name) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  session TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS pages_sites_import ON pages_sites(import_key) WHERE import_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS pages_threads_import ON pages_threads(import_key) WHERE import_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS pages_messages_import ON pages_messages(import_key) WHERE import_key IS NOT NULL;
`;

export class Store {
  private now: () => number;
  /** `db`: the Space's shared handle (space.db), or a database of its own in tests. */
  constructor(readonly db: Database, readonly objects: ObjectStore, readonly opts: StoreOptions) {
    this.now = opts.now ?? Date.now;
    this.db.exec(SCHEMA);
    // Added after the first release.
    const cols = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(pages_versions)").all().map((c) => c.name));
    if (!cols.has("title")) this.db.exec("ALTER TABLE pages_versions ADD COLUMN title TEXT NOT NULL DEFAULT ''");
    if (!cols.has("edited")) this.db.exec("ALTER TABLE pages_versions ADD COLUMN edited INTEGER NOT NULL DEFAULT 0");
  }

  /**
   * The conversations a page points at (its binding and its newest version's origin), per agent: the
   * chat sessions' retention keeps them (agents/sessions.ts `exempt`), so a page can always go back
   * to the conversation that made it.
   */
  pinnedSessions(agent: string): string[] {
    const out = new Set<string>();
    for (const r of this.db.query<{ session: string }, [string]>("SELECT session FROM pages_bindings WHERE agent = ?").all(agent)) out.add(r.session);
    for (const r of this.db.query<{ origin: string }, []>("SELECT v.origin FROM pages_versions v JOIN (SELECT site, MAX(num) AS num FROM pages_versions WHERE origin IS NOT NULL GROUP BY site) m ON m.site = v.site AND m.num = v.num").all()) {
      const o = parseOrigin(r.origin);
      if (o?.spaceAgent === agent) for (const s of [o.claudeSession, o.codexThread]) if (s) out.add(s);
    }
    return [...out];
  }

  private queue: Promise<unknown> = Promise.resolve();
  /**
   * One at a time: whatever stores files before the rows that name them, and the cleanup of files no
   * row names. Side by side, the cleanup would delete a file the other had just stored or found there.
   */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => {});
    return run;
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
        console.error("[pages] listener", e);
      }
    }
  }


  private siteQuery(where = "") {
    return `SELECT s.*, v.bytes, v.count, v.title, ${KIND_SQL} AS kind, (SELECT COUNT(*) FROM pages_versions x WHERE x.site = s.name) AS nversions
      FROM pages_sites s JOIN pages_versions v ON v.site = s.name AND v.num = s.current ${where}`;
  }

  list(): Site[] {
    return (this.db.query(`${this.siteQuery()} ORDER BY s.updated_at DESC`).all() as Row[]).map(toSite);
  }

  /** The pages a conversation published since a time (ms), oldest first. */
  publishedBy(session: string, since: number): string[] {
    const rows = this.db.query<{ site: string; origin: string }, [number]>("SELECT site, origin FROM pages_versions WHERE created_at >= ? AND origin IS NOT NULL ORDER BY created_at, num").all(since);
    const names = rows.filter((r) => sessionsOf(parseOrigin(r.origin)).includes(session)).map((r) => r.site);
    // One published twice stands where it was published last.
    return names.filter((n, i) => names.lastIndexOf(n) === i);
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
    const r = this.db.query("SELECT files FROM pages_versions WHERE site = ? AND num = ?").get(name, n) as { files: string } | null;
    if (!r) return null;
    // No prototype: readers look a visitor's path up here, and `constructor` is a file only when one was published.
    const files: Files = Object.assign(Object.create(null) as Files, decode(r.files, FILES, `pages_versions ${name}@${n}`));
    return { site, num: n, files };
  }

  versions(name: string): Version[] {
    const site = this.get(name);
    if (!site) throw new PageError("not_found", 404, name);
    const rows = this.db.query(`SELECT num, bytes, count, note, origin, created_at, edited, ${KIND_SQL} AS kind FROM pages_versions v WHERE site = ? ORDER BY num DESC`).all(name) as Row[];
    return rows.map((r) => ({
      num: Number(r.num),
      bytes: Number(r.bytes),
      files: Number(r.count),
      note: String(r.note),
      origin: parseOrigin(r.origin),
      createdAt: Number(r.created_at),
      current: Number(r.num) === site.current,
      kind: String(r.kind),
      edited: Number(r.edited) === 1,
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
  /** `warnings` receives what was left out (left-out.ts) and the kind's warnings (the page publishes anyway). */
  async publish(input: { name?: string; hint?: string; uploads: Upload[]; visibility?: Visibility; spa?: boolean; note?: string; origin?: Origin | null; warnings?: (w: Warning[]) => void }): Promise<Site> {
    // One file alone was named by the person and is the page itself; of several, the hidden ones came along.
    const sent = input.uploads.map((u) => ({ path: cleanPath(u.path), bytes: asStored(u) })).filter((f) => !isJunk(f.path));
    const { files: uploads, left } = sent.length > 1 ? leaveOut(sent) : { files: sent, left: [] };
    const { files, warnings } = checkUpload(uploads);
    input.warnings?.(left.length ? [{ code: LEFT_OUT, text: leftOutText(left), paths: left }, ...warnings] : warnings);
    if (files.length > this.opts.maxFiles) throw new PageError("too_many_files", 400, `${files.length} > ${this.opts.maxFiles}`);
    const bytes = files.reduce((s, f) => s + f.bytes.byteLength, 0);
    if (bytes > this.opts.maxSiteBytes) throw new PageError("too_large", 413, `${Math.round(this.opts.maxSiteBytes / 1048576)} MB`);
    if (input.visibility && input.visibility !== "public" && input.visibility !== "unlisted") throw new PageError("bad_request", 400, "visibility");
    const wanted = input.name ? checkName(input.name) : undefined;
    return this.exclusive(() => this.write(input, files, bytes, wanted));
  }

  /**
   * Hand edits from the viewer: the current version with one file replaced and others added. `base`
   * is the sha of that file as the editor read it; when another version came meanwhile this refuses
   * (`edit_conflict`), and nothing is lost on either side. Edits within an hour of each other stay one
   * version, so an afternoon of drawing does not push the published versions out of the kept ones;
   * `apart` starts a new one all the same (keeping one's own board over another's edits).
   */
  async edit(name: string, input: { file: string; base: string; uploads: Upload[]; apart?: boolean }): Promise<{ site: Site; rev: string }> {
    return this.exclusive(async () => {
      const cur = this.files(name);
      if (!cur) throw new PageError("not_found", 404, name);
      if (cur.files[input.file]?.sha !== input.base) throw new PageError("edit_conflict", 409, name);
      const next = new Map<string, Uint8Array>();
      for (const [path, f] of Object.entries(cur.files)) {
        const bytes = await this.objects.get(f.sha);
        if (bytes) next.set(path, bytes);
      }
      for (const u of input.uploads) next.set(cleanPath(u.path), u.bytes);
      // Undo and "keep mine" can bring back a picture that a version published meanwhile left out.
      const lost = (kindOf((p) => next.has(p))?.names?.(next) ?? []).filter((p) => !next.has(p));
      if (lost.length) {
        for (const { files } of this.db.query<{ files: string }, [string]>("SELECT files FROM pages_versions WHERE site = ? ORDER BY num DESC").all(name)) {
          const old = decode(files, FILES, `pages_versions ${name}`);
          for (const p of lost) {
            const bytes = !next.has(p) && old[p] ? await this.objects.get(old[p].sha) : null;
            if (bytes) next.set(p, bytes);
          }
        }
      }
      const { files } = checkUpload([...next].map(([path, bytes]) => ({ path, bytes })));
      if (files.length > this.opts.maxFiles) throw new PageError("too_many_files", 400, `${files.length} > ${this.opts.maxFiles}`);
      const bytes = files.reduce((s, f) => s + f.bytes.byteLength, 0);
      if (bytes > this.opts.maxSiteBytes) throw new PageError("too_large", 413, `${Math.round(this.opts.maxSiteBytes / 1048576)} MB`);
      const v = this.db.query("SELECT num, edited, created_at FROM pages_versions WHERE site = ? ORDER BY num DESC LIMIT 1").get(name) as Row;
      const amend = !input.apart && Number(v.edited) === 1 && Number(v.num) === cur.num && this.now() - Number(v.created_at) < EDIT_SPAN;
      const site = await this.write({ edited: true, ...(amend ? { amend: cur.num } : {}) }, files, bytes, name);
      return { site, rev: this.files(name)!.files[input.file]!.sha };
    });
  }

  byImportKey(key: string): Site | null {
    const r = this.db.query<{ name: string }, [string]>("SELECT name FROM pages_sites WHERE import_key = ?").get(key);
    return r ? this.get(r.name) : null;
  }

  setImportKey(name: string, key: string): void {
    this.db.query("UPDATE pages_sites SET import_key = ? WHERE name = ?").run(key, name);
  }

  private async write(input: { edited?: boolean; amend?: number; hint?: string; visibility?: Visibility; spa?: boolean; note?: string; origin?: Origin | null }, files: Upload[], bytes: number, wanted: string | undefined): Promise<Site> {
    const name = wanted ?? this.freeName(input.hint ?? "page", input.visibility === "unlisted");

    const map: Files = {};
    for (const f of files) {
      const sha = sha256(f.bytes);
      map[f.path] = { sha, size: f.bytes.byteLength, type: contentType(f.path) };
      if (!this.db.query("SELECT 1 FROM pages_objects WHERE sha = ?").get(sha)) {
        await this.objects.put(sha, f.bytes);
        this.db.query("INSERT OR IGNORE INTO pages_objects (sha, size, created_at) VALUES (?, ?, ?)").run(sha, f.bytes.byteLength, this.now());
      }
    }

    const at = this.now();
    const byPath = new Map(files.map((f) => [f.path, f.bytes]));
    const title = (kindOf((p) => byPath.has(p))?.title?.(byPath) ?? "").slice(0, 200);
    if (input.amend !== undefined) {
      this.db.transaction(() => {
        this.db.query("UPDATE pages_versions SET files = ?, bytes = ?, count = ?, title = ? WHERE site = ? AND num = ?").run(JSON.stringify(map), bytes, files.length, title, name, input.amend!);
        this.db.query("UPDATE pages_sites SET updated_at = ? WHERE name = ?").run(at, name);
      })();
      this.changed(name);
      return this.get(name)!;
    }
    this.db.transaction(() => {
      const existing = this.get(name);
      const num = existing ? (this.db.query("SELECT MAX(num) AS m FROM pages_versions WHERE site = ?").get(name) as { m: number }).m + 1 : 1;
      if (!existing) {
        this.db.query("INSERT INTO pages_sites (name, visibility, spa, current, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
          .run(name, input.visibility ?? "public", input.spa ? 1 : 0, num, at, at);
      }
      this.db.query("INSERT INTO pages_versions (site, num, files, bytes, count, note, origin, created_at, title, edited) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(name, num, JSON.stringify(map), bytes, files.length, (input.note ?? "").slice(0, 200), input.origin ? JSON.stringify(input.origin) : null, at, title, input.edited ? 1 : 0);
      this.db.query("UPDATE pages_sites SET current = ?, updated_at = ? WHERE name = ?").run(num, at, name);
      if (existing && input.visibility) this.db.query("UPDATE pages_sites SET visibility = ? WHERE name = ?").run(input.visibility, name);
      if (existing && input.spa !== undefined) this.db.query("UPDATE pages_sites SET spa = ? WHERE name = ?").run(input.spa ? 1 : 0, name);
      // Keep the newest versions and always the current one.
      this.db.query(`DELETE FROM pages_versions WHERE site = ? AND num <> ? AND num NOT IN (SELECT num FROM pages_versions WHERE site = ? ORDER BY num DESC LIMIT ?)`)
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
      this.db.query("UPDATE pages_sites SET visibility = ? WHERE name = ?").run(patch.visibility, name);
    }
    if (patch.spa !== undefined) this.db.query("UPDATE pages_sites SET spa = ? WHERE name = ?").run(patch.spa ? 1 : 0, name);
    if (patch.current !== undefined) {
      if (!this.db.query("SELECT 1 FROM pages_versions WHERE site = ? AND num = ?").get(name, patch.current)) throw new PageError("version_not_found", 404, String(patch.current));
      this.db.query("UPDATE pages_sites SET current = ?, updated_at = ? WHERE name = ?").run(patch.current, this.now(), name);
    }
    this.changed(name);
    return this.get(name)!;
  }

  remove(name: string): void {
    if (!this.get(name)) throw new PageError("not_found", 404, name);
    this.db.transaction(() => {
      for (const t of ["pages_messages", "pages_threads", "pages_bindings", "pages_versions"]) this.db.query(`DELETE FROM ${t} WHERE site = ?`).run(name);
      this.db.query("DELETE FROM pages_sites WHERE name = ?").run(name);
    })();
    this.changed(name);
  }

  /** Delete objects no version refers to any more. Returns how many went. */
  gc(): Promise<number> {
    return this.exclusive(() => this.sweep());
  }

  private async sweep(): Promise<number> {
    const used = new Set<string>();
    for (const r of this.db.query("SELECT files FROM pages_versions").all() as { files: string }[]) {
      for (const f of Object.values(decode(r.files, FILES, "pages_versions"))) used.add(f.sha);
    }
    let n = 0;
    for (const { sha } of this.db.query("SELECT sha FROM pages_objects").all() as { sha: string }[]) {
      if (used.has(sha)) continue;
      await this.objects.delete(sha);
      this.db.query("DELETE FROM pages_objects WHERE sha = ?").run(sha);
      n++;
    }
    return n;
  }

  /** The newest version that says which conversation made it. */
  latestOrigin(name: string): { num: number; origin: Origin; createdAt: number } | null {
    const r = this.db.query("SELECT num, origin, created_at FROM pages_versions WHERE site = ? AND origin IS NOT NULL ORDER BY num DESC LIMIT 1").get(name) as Row | null;
    const origin = r ? parseOrigin(r.origin) : null;
    return r && origin ? { num: Number(r.num), origin, createdAt: Number(r.created_at) } : null;
  }

  /** The newest version of a page published (not made by hand) at or after `since`, if any. */
  versionSince(name: string, since: number): number | null {
    const r = this.db.query("SELECT MAX(num) AS m FROM pages_versions WHERE site = ? AND created_at >= ? AND edited = 0").get(name, since) as { m: number | null } | null;
    return r?.m ?? null;
  }

  // ---- the conversation

  binding(site: string): Binding | null {
    const r = this.db.query("SELECT * FROM pages_bindings WHERE site = ?").get(site) as Row | null;
    return r ? { site: String(r.site), agent: String(r.agent), session: String(r.session), updatedAt: Number(r.updated_at) } : null;
  }

  bind(site: string, agent: string, session: string): void {
    this.db.query("INSERT INTO pages_bindings (site, agent, session, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(site) DO UPDATE SET agent = excluded.agent, session = excluded.session, updated_at = excluded.updated_at")
      .run(site, agent, session, this.now());
  }

  unbind(site: string): void {
    this.db.query("DELETE FROM pages_bindings WHERE site = ?").run(site);
  }

  /** A new message, running; one at a time per page. */
  addMessage(site: string, input: { text: string; chips: Chip[]; base: number; thread?: number | null }): Message {
    if (this.db.query("SELECT 1 FROM pages_messages WHERE site = ? AND status = 'running'").get(site)) throw new PageError("busy", 409, site);
    const r = this.db.query("INSERT INTO pages_messages (site, thread, text, chips, status, base, created_at) VALUES (?, ?, ?, ?, 'running', ?, ?) RETURNING id")
      .get(site, input.thread ?? null, input.text, JSON.stringify(input.chips), input.base, this.now()) as { id: number };
    return this.message(r.id)!;
  }

  // ---- threads

  addThread(site: string, anchor: Chip): Thread {
    const r = this.db.query("INSERT INTO pages_threads (site, anchor, created_at) VALUES (?, ?, ?) RETURNING id").get(site, JSON.stringify(anchor), this.now()) as { id: number };
    return this.thread(r.id)!;
  }

  thread(id: number): Thread | null {
    const r = this.db.query("SELECT * FROM pages_threads WHERE id = ?").get(id) as Row | null;
    return r ? toThread(r) : null;
  }

  /** The version a thread was opened on: where its anchor was picked. */
  threadBase(id: number): number | null {
    return this.db.query<{ base: number }, [number]>("SELECT base FROM pages_messages WHERE thread = ? ORDER BY id LIMIT 1").get(id)?.base ?? null;
  }

  threads(site: string): Thread[] {
    return (this.db.query("SELECT * FROM pages_threads WHERE site = ? ORDER BY id").all(site) as Row[]).map(toThread);
  }

  /** Resolve or reopen; a resolved thread loses its pin and stays in the page's history. */
  resolveThread(id: number, resolved: boolean): Thread {
    this.db.query("UPDATE pages_threads SET resolved = ?, resolved_at = ? WHERE id = ?").run(resolved ? 1 : 0, resolved ? this.now() : null, id);
    return this.thread(id)!;
  }

  /** A thread and its messages; refused while one of them runs. */
  deleteThread(id: number): void {
    if (this.db.query("SELECT 1 FROM pages_messages WHERE thread = ? AND status = 'running'").get(id)) throw new PageError("busy", 409, `thread ${id}`);
    this.db.transaction(() => {
      this.db.query("DELETE FROM pages_messages WHERE thread = ?").run(id);
      this.db.query("DELETE FROM pages_threads WHERE id = ?").run(id);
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
    if (sets.length) this.db.query(`UPDATE pages_messages SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
    return this.message(id)!;
  }

  finishMessage(id: number, status: Exclude<MessageStatus, "running">, error = "", detail = ""): Message {
    this.db.query("UPDATE pages_messages SET status = ?, error = ?, detail = ?, finished_at = ? WHERE id = ? AND status = 'running'")
      .run(status, error, detail.slice(0, 2000), this.now(), id);
    return this.message(id)!;
  }

  message(id: number): Message | null {
    const r = this.db.query("SELECT * FROM pages_messages WHERE id = ?").get(id) as Row | null;
    return r ? toMessage(r) : null;
  }

  messages(site: string, limit = 400): Message[] {
    return (this.db.query("SELECT * FROM (SELECT * FROM pages_messages WHERE site = ? ORDER BY id DESC LIMIT ?) ORDER BY id").all(site, limit) as Row[]).map(toMessage);
  }

  /** Messages still running, to attach to again after a restart. */
  runningMessages(): Message[] {
    return (this.db.query("SELECT * FROM pages_messages WHERE status = 'running' ORDER BY id").all() as Row[]).map(toMessage);
  }
}

function parseOrigin(v: unknown): Origin | null {
  return typeof v === "string" && v ? cleanOrigin(v) : null;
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
    title: String(r.title ?? ""),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function toThread(r: Row): Thread {
  const anchor = decodeAnchor(String(r.anchor));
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
