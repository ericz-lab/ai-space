import type { Database } from "bun:sqlite";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DIRECTOR_AGENT } from "../agents/builtin.ts";
import { GoalStore } from "./goals.ts";
import { GroupStore } from "./group-store.ts";
import { ScheduleStore } from "./schedules.ts";
import { DEFAULT_SETTINGS, EXT, MAX_TOPIC_DAYS, MIN_TOPIC_DAYS, type Order, type OrderVia, type OrdersSettings, type RoutedBy, type Topic, type TopicIssue, type TopicMode, type TopicState, orderUrl } from "./types.ts";
import { addMissingColumns } from "../sqlite.ts";

/**
 * The orders and their topics, in `space.db` (docs/orders.md#data): the shared handle,
 * `CREATE TABLE IF NOT EXISTS`, additive `ALTER TABLE` for columns added later. A screenshot is a
 * file under `<workspace>/data/orders/images/`, never a blob in SQLite; deleting its order deletes it.
 * The two settings live in `panel_kv` beside the panel's own (`orders.topicDays`, `orders.notify`).
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS order_topics (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  title          TEXT NOT NULL,
  session_id     TEXT,
  created_at     INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  state          TEXT NOT NULL DEFAULT 'working',
  archived       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS order_topics_active ON order_topics(archived, last_active_at DESC);
CREATE TABLE IF NOT EXISTS orders (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id   TEXT NOT NULL UNIQUE,
  topic_id    INTEGER,
  text        TEXT NOT NULL,
  via         TEXT,
  image_path  TEXT,
  image_mime  TEXT,
  image_bytes INTEGER,
  created_at  INTEGER NOT NULL,
  run_id      TEXT,
  routed_by   TEXT
);
CREATE INDEX IF NOT EXISTS orders_topic ON orders(topic_id, id);
CREATE TABLE IF NOT EXISTS panel_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS order_transcripts (
  topic_id  INTEGER PRIMARY KEY,
  source    TEXT NOT NULL,
  lines     TEXT NOT NULL,
  given_at  INTEGER
);
`;

/** After the added columns: an import key is on one row at most (orders/import.ts). */
const IMPORT_INDEXES = `
CREATE UNIQUE INDEX IF NOT EXISTS orders_import ON orders(import_key) WHERE import_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS order_topics_import ON order_topics(import_key) WHERE import_key IS NOT NULL;
`;

/** The marker in `run_id` of an imported order: taken already, never dispatched. */
export const IMPORTED_RUN = "imported";

/** One message of an imported room (hive), as the topic shows it read-only and the first new turn reads it. */
export type TranscriptLine = { at: number; who: string; text: string };
export type Transcript = { source: string; lines: TranscriptLine[]; givenAt: number | null };

/** Columns added after the first schema; each is added once to an older table. */
const ADDED: [table: string, column: string, decl: string][] = [
  ["order_topics", "run_id", "TEXT"],
  ["order_topics", "summary", "TEXT NOT NULL DEFAULT ''"],
  ["order_topics", "import_key", "TEXT"],
  ["orders", "import_key", "TEXT"],
  ["order_topics", "model", "TEXT"],
  ["orders", "model", "TEXT"],
  ["order_topics", "agent", "TEXT"],
  ["order_topics", "mode", "TEXT"],
  ["order_topics", "effort", "TEXT"],
  ["orders", "queued", "INTEGER NOT NULL DEFAULT 0"],
  ["orders", "topic_settings", "TEXT"],
  ["order_topics", "kind", "TEXT"],
  ["order_topics", "group_lead", "TEXT"],
  ["order_topics", "forked_from", "INTEGER"],
  ["order_topics", "fork_session", "TEXT"],
  ["orders", "brief", "TEXT"],
  ["order_topics", "issue_url", "TEXT"],
  ["order_topics", "issue_repo", "TEXT"],
  ["order_topics", "issue_number", "INTEGER"],
  ["order_topics", "lead_role", "TEXT"],
  ["orders", "given", "TEXT"],
];

/** The lead a topic without `agent` has. */
const DIRECTOR = DIRECTOR_AGENT;

type TopicRow = { id: number; title: string; session_id: string | null; run_id: string | null; created_at: number; last_active_at: number; state: string; summary: string; archived: number; model: string | null; agent: string | null; mode: string | null; effort: string | null; kind: string | null; group_lead: string | null; forked_from: number | null; fork_session: string | null; issue_url: string | null; issue_repo: string | null; issue_number: number | null; lead_role: string | null };

/** The rows that are topics: every row but a group's (docs/orders.md#groups), whose `kind` is `group`. */
const IS_TOPIC = "(kind IS NULL OR kind != 'group')";
type OrderRow = { id: number; client_id: string; topic_id: number | null; text: string; via: string | null; image_path: string | null; image_mime: string | null; image_bytes: number | null; created_at: number; run_id: string | null; routed_by: string | null; model: string | null; queued: number | null; topic_settings: string | null; brief: string | null; given: string | null };

export type NewOrder = { clientId: string; text: string; brief?: string; via?: OrderVia; image?: { bytes: Uint8Array; mime: string }; model?: string; queued?: boolean; topicSettings?: Order["topicSettings"] };

export class OrdersStore {
  readonly imageDir: string;
  /** Scheduled orders (`order_schedules`, orders/schedules.ts). */
  readonly schedules: ScheduleStore;
  /** The members and messages of groups (orders/group-store.ts); a group itself is an `order_topics` row of kind `group`. */
  readonly groups: GroupStore;
  /** Topics' goals and their verdicts (orders/goals.ts). */
  readonly goals: GoalStore;
  private readonly now: () => number;

  constructor(
    private readonly db: Database,
    opts: { dataDir: string; now?: () => number },
  ) {
    this.imageDir = join(opts.dataDir, "orders", "images");
    this.now = opts.now ?? Date.now;
    db.exec(SCHEMA);
    for (const [table, column, decl] of ADDED) addMissingColumns(db, table, { [column]: decl });
    db.exec(IMPORT_INDEXES);
    this.schedules = new ScheduleStore(db, { now: this.now });
    this.groups = new GroupStore(db, { now: this.now });
    this.goals = new GoalStore(db, { now: this.now });
  }

  // ---------------------------------------------------------------- orders

  /**
   * Store an order once per client id. The first call writes the screenshot's file, then the row;
   * a repeat answers the first order (`created: false`) and keeps nothing of its own. `onStored`
   * runs right after the row is written, before anything else can see the order unsorted.
   */
  async add(input: NewOrder, onStored?: (order: Order) => void): Promise<{ order: Order; created: boolean }> {
    const existing = this.byClientId(input.clientId);
    if (existing) return { order: existing, created: false };
    let path: string | null = null;
    if (input.image) {
      path = join(this.imageDir, `${input.clientId}-${crypto.randomUUID().slice(0, 8)}.${EXT[input.image.mime] ?? "bin"}`);
      await mkdir(this.imageDir, { recursive: true });
      await Bun.write(path, input.image.bytes);
    }
    let row: OrderRow;
    try {
      row = this.db
        .query<OrderRow, [string, string, string | null, string | null, string | null, number | null, number, string | null, number, string | null, string | null]>(
          "INSERT INTO orders (client_id, text, via, image_path, image_mime, image_bytes, created_at, model, queued, topic_settings, brief) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
        )
        .get(input.clientId, input.text, input.via ?? null, path, input.image?.mime ?? null, input.image?.bytes.byteLength ?? null, this.now(), input.model ?? null, input.queued ? 1 : 0, input.topicSettings ? JSON.stringify(input.topicSettings) : null, input.brief ?? null)!;
    } catch (e) {
      if (path) await rm(path, { force: true });
      // The same id arrived twice at once: the first one is the order.
      const first = this.byClientId(input.clientId);
      if (first) return { order: first, created: false };
      throw e;
    }
    const order = orderOf(row);
    onStored?.(order);
    return { order, created: true };
  }

  /** Whether this Space ever took an order, or has one scheduled. */
  any(): boolean {
    return this.db.query("SELECT 1 FROM orders UNION ALL SELECT 1 FROM order_topics UNION ALL SELECT 1 FROM order_schedules LIMIT 1").get() !== null;
  }

  get(id: number): Order | undefined {
    const row = this.db.query<OrderRow, [number]>("SELECT * FROM orders WHERE id = ?").get(id);
    return row ? orderOf(row) : undefined;
  }

  byClientId(clientId: string): Order | undefined {
    const row = this.db.query<OrderRow, [string]>("SELECT * FROM orders WHERE client_id = ?").get(clientId);
    return row ? orderOf(row) : undefined;
  }

  /** Orders stored but not sorted yet, oldest first. */
  unsorted(): Order[] {
    return this.db.query<OrderRow, []>("SELECT * FROM orders WHERE topic_id IS NULL ORDER BY id").all().map(orderOf);
  }

  /** What the scheduled orders of a topic say, as the person wrote or approved it. */
  scheduledTexts(topicId: number): string[] {
    return this.db.query<{ text: string }, [number]>("SELECT text FROM orders WHERE topic_id = ? AND via = 'schedule' ORDER BY id").all(topicId).map((r) => r.text);
  }

  /** A topic's orders, oldest first. */
  ofTopic(topicId: number): Order[] {
    return this.db.query<OrderRow, [number]>("SELECT * FROM orders WHERE topic_id = ? ORDER BY id").all(topicId).map(orderOf);
  }

  /**
   * The panel link that opens a topic: its newest order's. A topic with no order (a fork nothing was
   * ordered in) has none of its own; its link opens Orders.
   */
  topicUrl(topicId: number): string {
    const id = this.db.query<{ id: number | null }, [number]>("SELECT MAX(id) AS id FROM orders WHERE topic_id = ?").get(topicId)?.id;
    return id ? orderUrl(id) : `/#orders=${topicId}`;
  }

  /** A topic's orders that no turn has taken yet, oldest first. */
  waiting(topicId: number): Order[] {
    return this.db.query<OrderRow, [number]>("SELECT * FROM orders WHERE topic_id = ? AND run_id IS NULL ORDER BY id").all(topicId).map(orderOf);
  }

  /** Every topic with an order no turn has taken (for the start). */
  topicsWaiting(): number[] {
    return this.db.query<{ topic_id: number }, []>("SELECT DISTINCT topic_id FROM orders WHERE topic_id IS NOT NULL AND run_id IS NULL ORDER BY topic_id").all().map((r) => r.topic_id);
  }

  sort(id: number, topicId: number, by: RoutedBy): void {
    this.db.query("UPDATE orders SET topic_id = ?, routed_by = ? WHERE id = ?").run(topicId, by, id);
  }

  /**
   * The turn that took these orders; a queued order taken is queued no more. `given`: they were added to
   * a turn that runs, which has not read them yet (`sent`) or ended without (`unread`).
   */
  taken(ids: number[], runId: string | null, given: Order["given"] = null): void {
    const q = this.db.query("UPDATE orders SET run_id = ?, queued = 0, given = ? WHERE id = ?");
    this.db.transaction(() => ids.forEach((id) => q.run(runId, given, id)))();
  }

  /** The orders added to a turn that has not reported them read, of one run or of any. */
  sentTo(runId?: string): Order[] {
    return this.db.query<OrderRow, [string | null]>("SELECT * FROM orders WHERE given = 'sent' AND run_id = COALESCE(?, run_id) ORDER BY id").all(runId ?? null).map(orderOf);
  }

  /** How many of a topic's orders were added to a turn that ended without reading them. */
  unreadCount(topicId: number): number {
    return this.db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM orders WHERE topic_id = ? AND given = 'unread'").get(topicId)?.n ?? 0;
  }

  /** A waiting order released from the queue (`POST /api/orders/:id/now`). */
  unqueue(id: number): void {
    this.db.query("UPDATE orders SET queued = 0 WHERE id = ?").run(id);
  }

  /** The number of a topic's waiting orders that were queued. */
  queuedCount(topicId: number): number {
    return this.db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM orders WHERE topic_id = ? AND run_id IS NULL AND queued = 1").get(topicId)?.n ?? 0;
  }

  /** How many orders each topic has, how many of them wait queued and how many a turn ended without reading: one read for the whole list, none of the words. */
  counts(): Map<number, { orders: number; queued: number; notRead: number }> {
    const rows = this.db.query<{ topic_id: number; orders: number; queued: number; not_read: number }, []>("SELECT topic_id, COUNT(*) AS orders, SUM(run_id IS NULL AND queued = 1) AS queued, SUM(given IS NOT NULL AND given = 'unread') AS not_read FROM orders WHERE topic_id IS NOT NULL GROUP BY topic_id").all();
    return new Map(rows.map((r) => [r.topic_id, { orders: r.orders, queued: r.queued, notRead: r.not_read }]));
  }

  /** Delete an order and its screenshot's file. */
  async remove(id: number): Promise<boolean> {
    const order = this.get(id);
    if (!order) return false;
    this.db.query("DELETE FROM orders WHERE id = ?").run(id);
    if (order.imagePath) await rm(order.imagePath, { force: true });
    return true;
  }

  // ---------------------------------------------------------------- topics

  /** A new topic; `agent` names its lead when that is not the Director, `role` the member it is on the team. */
  addTopic(title: string, agent: string | null = null, role: string | null = null): Topic {
    const now = this.now();
    const lead = agent === DIRECTOR ? null : agent;
    return topicOf(this.db.query<TopicRow, [string, number, number, string | null, string | null]>("INSERT INTO order_topics (title, created_at, last_active_at, state, agent, lead_role) VALUES (?, ?, ?, 'working', ?, ?) RETURNING *").get(title, now, now, lead, lead === null ? null : role)!);
  }

  /**
   * A new topic forked from `from` (docs/sessions.md#forking-a-topic): its lead, model, mode and effort,
   * and the session its first turn forks; titled `title`, `done` until an order reaches it.
   */
  forkTopic(from: Topic, title: string): Topic {
    const now = this.now();
    return topicOf(
      this.db
        .query<TopicRow, [string, number, number, string | null, string | null, string | null, string | null, string | null, number, string | null]>(
          "INSERT INTO order_topics (title, created_at, last_active_at, state, agent, lead_role, model, mode, effort, forked_from, fork_session) VALUES (?, ?, ?, 'done', ?, ?, ?, ?, ?, ?, ?) RETURNING *",
        )
        .get(title, now, now, from.agent, from.leadRole, from.model, from.mode, from.effort, from.id, from.sessionId)!,
    );
  }

  topic(id: number): Topic | undefined {
    const row = this.db.query<TopicRow, [number]>("SELECT * FROM order_topics WHERE id = ?").get(id);
    return row ? topicOf(row) : undefined;
  }

  /** Topics (never a group), most recently active first; archived ones only when asked; with `director`, only the Director's. */
  topics(opts: { archived?: boolean; since?: number; limit?: number; director?: boolean } = {}): Topic[] {
    const rows = this.db
      .query<TopicRow, [number, number, number]>(`SELECT * FROM order_topics WHERE ${IS_TOPIC} AND archived = ? AND last_active_at >= ?${opts.director ? " AND agent IS NULL" : ""} ORDER BY last_active_at DESC, id DESC LIMIT ?`)
      .all(opts.archived ? 1 : 0, opts.since ?? 0, opts.limit ?? 500);
    return rows.map(topicOf);
  }

  /** A new group (docs/orders.md#groups): a topic row of kind `group`, led by the member `lead` (a role). */
  addGroup(title: string, lead: string): Topic {
    const now = this.now();
    return topicOf(this.db.query<TopicRow, [string, number, number, string]>("INSERT INTO order_topics (title, created_at, last_active_at, state, kind, group_lead) VALUES (?, ?, ?, 'done', 'group', ?) RETURNING *").get(title, now, now, lead)!);
  }

  /** Groups, most recently active first; archived ones only when asked. */
  groupTopics(opts: { archived?: boolean } = {}): Topic[] {
    return this.db.query<TopicRow, [number]>("SELECT * FROM order_topics WHERE kind = 'group' AND archived = ? ORDER BY last_active_at DESC, id DESC LIMIT 500").all(opts.archived ? 1 : 0).map(topicOf);
  }

  setGroupLead(id: number, role: string): void {
    this.db.query("UPDATE order_topics SET group_lead = ? WHERE id = ? AND kind = 'group'").run(role, id);
  }

  /** The topic a session of its lead belongs to. */
  topicOfSession(sid: string): Topic | undefined {
    const row = this.db.query<TopicRow, [string]>("SELECT * FROM order_topics WHERE session_id = ?").get(sid);
    return row ? topicOf(row) : undefined;
  }

  topicOfRun(runId: string): Topic | undefined {
    const row = this.db.query<TopicRow, [string]>("SELECT * FROM order_topics WHERE run_id = ?").get(runId);
    return row ? topicOf(row) : undefined;
  }

  /**
   * Sessions an unarchived topic points at: listed besides the newest chat sessions, for the agent
   * that leads the topic (`agent` given), or for any lead.
   */
  pinnedSessions(agent?: string): string[] {
    const groups = this.groups.pinnedSessions(agent);
    const rows = agent === undefined
      ? this.db.query<{ session_id: string }, []>("SELECT DISTINCT COALESCE(session_id, fork_session) AS session_id FROM order_topics WHERE archived = 0 AND COALESCE(session_id, fork_session) IS NOT NULL").all()
      : this.db.query<{ session_id: string }, [string]>("SELECT DISTINCT COALESCE(session_id, fork_session) AS session_id FROM order_topics WHERE archived = 0 AND COALESCE(session_id, fork_session) IS NOT NULL AND COALESCE(agent, 'space/director') = ?").all(agent);
    return [...rows.map((r) => r.session_id), ...groups];
  }

  patchTopic(id: number, patch: Partial<Pick<Topic, "title" | "sessionId" | "runId" | "state" | "summary" | "archived" | "lastActiveAt" | "model" | "mode" | "effort">>): Topic | undefined {
    const cols: Record<string, string> = { title: "title", sessionId: "session_id", runId: "run_id", state: "state", summary: "summary", archived: "archived", lastActiveAt: "last_active_at", model: "model", mode: "mode", effort: "effort" };
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    // `model: null` is a value (back to the Director's setting); only undefined leaves a column alone.
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || !cols[k]) continue;
      sets.push(`${cols[k]} = ?`);
      values.push(typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number | null));
    }
    if (sets.length) this.db.query(`UPDATE order_topics SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    return this.topic(id);
  }

  /** Keep the GitHub issue a topic was opened from (orders/issues.ts). */
  setTopicIssue(id: number, issue: TopicIssue): void {
    this.db.query("UPDATE order_topics SET issue_url = ?, issue_repo = ?, issue_number = ? WHERE id = ?").run(issue.url, issue.repo, issue.number, id);
  }

  /** The newest topic opened from an issue (`owner/name` in any case, and its number); with `open`, an unarchived one only. */
  topicByIssue(repo: string, number: number, opts: { open?: boolean } = {}): Topic | undefined {
    const row = this.db.query<TopicRow, [string, number]>(`SELECT * FROM order_topics WHERE ${IS_TOPIC} AND lower(issue_repo) = lower(?) AND issue_number = ?${opts.open ? " AND archived = 0" : ""} ORDER BY id DESC LIMIT 1`).get(repo, number);
    return row ? topicOf(row) : undefined;
  }

  /** How many topics were ever opened from an issue (archived ones too). */
  issueTopicCount(repo: string, number: number): number {
    return this.db.query<{ n: number }, [string, number]>(`SELECT COUNT(*) AS n FROM order_topics WHERE ${IS_TOPIC} AND lower(issue_repo) = lower(?) AND issue_number = ?`).get(repo, number)?.n ?? 0;
  }

  touch(id: number): void {
    this.db.query("UPDATE order_topics SET last_active_at = ? WHERE id = ?").run(this.now(), id);
  }

  // ---------------------------------------------------------------- imports (orders/import.ts)

  orderByImportKey(key: string): Order | undefined {
    const row = this.db.query<OrderRow, [string]>("SELECT * FROM orders WHERE import_key = ?").get(key);
    return row ? orderOf(row) : undefined;
  }

  topicByImportKey(key: string): Topic | undefined {
    const row = this.db.query<TopicRow, [string]>("SELECT * FROM order_topics WHERE import_key = ?").get(key);
    return row ? topicOf(row) : undefined;
  }

  /** A topic of an old app's: no session, `done`, as old as its activity there. */
  importTopic(t: { key: string; title: string; createdAt: number; lastActiveAt: number; summary: string }): Topic {
    return topicOf(
      this.db
        .query<TopicRow, [string, number, number, string, string]>("INSERT INTO order_topics (title, created_at, last_active_at, state, summary, import_key) VALUES (?, ?, ?, 'done', ?, ?) RETURNING *")
        .get(t.title, t.createdAt, t.lastActiveAt, t.summary, t.key)!,
    );
  }

  /** An order of an old app's, in its topic, taken already (`IMPORTED_RUN`): nothing dispatches it. */
  async importOrder(o: { key: string; topicId: number; text: string; via: OrderVia | null; createdAt: number; image?: { bytes: Uint8Array; mime: string } }): Promise<Order> {
    const path = o.image ? await this.writeImage(o.key, o.image) : null;
    const row = this.db
      .query<OrderRow, [string, number, string, string | null, string | null, string | null, number | null, number, string, string]>(
        "INSERT INTO orders (client_id, topic_id, text, via, image_path, image_mime, image_bytes, created_at, run_id, routed_by, import_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?) RETURNING *",
      )
      .get(`import:${o.key}`, o.topicId, o.text, o.via, path, o.image?.mime ?? null, o.image?.bytes.byteLength ?? null, o.createdAt, IMPORTED_RUN, o.key)!;
    return orderOf(row);
  }

  /** An imported order moved to another topic, or given the text and picture of the app it came from. */
  async patchImported(id: number, p: { topicId?: number; text?: string; image?: { bytes: Uint8Array; mime: string } }): Promise<void> {
    if (p.topicId !== undefined) this.db.query("UPDATE orders SET topic_id = ? WHERE id = ?").run(p.topicId, id);
    if (p.text !== undefined) this.db.query("UPDATE orders SET text = ? WHERE id = ?").run(p.text, id);
    if (p.image) {
      const key = this.get(id)?.clientId.replace(/^import:/, "") ?? String(id);
      const path = await this.writeImage(key, p.image);
      this.db.query("UPDATE orders SET image_path = ?, image_mime = ?, image_bytes = ? WHERE id = ?").run(path, p.image.mime, p.image.bytes.byteLength, id);
    }
  }

  private async writeImage(key: string, image: { bytes: Uint8Array; mime: string }): Promise<string> {
    const path = join(this.imageDir, `import-${key.replace(/[^A-Za-z0-9._-]+/g, "_")}.${EXT[image.mime] ?? "bin"}`);
    await mkdir(this.imageDir, { recursive: true });
    await Bun.write(path, image.bytes);
    return path;
  }

  setTranscript(topicId: number, source: string, lines: TranscriptLine[]): void {
    this.db.query("INSERT INTO order_transcripts (topic_id, source, lines) VALUES (?, ?, ?) ON CONFLICT(topic_id) DO UPDATE SET source = excluded.source, lines = excluded.lines").run(topicId, source, JSON.stringify(lines));
  }

  transcript(topicId: number): Transcript | undefined {
    const row = this.db.query<{ source: string; lines: string; given_at: number | null }, [number]>("SELECT source, lines, given_at FROM order_transcripts WHERE topic_id = ?").get(topicId);
    if (!row) return undefined;
    let lines: TranscriptLine[] = [];
    try {
      lines = JSON.parse(row.lines) as TranscriptLine[];
    } catch { /* unreadable: none */ }
    return { source: row.source, lines, givenAt: row.given_at };
  }

  /** The first new turn in the topic was given the transcript. */
  transcriptGiven(topicId: number): void {
    this.db.query("UPDATE order_transcripts SET given_at = ? WHERE topic_id = ? AND given_at IS NULL").run(this.now(), topicId);
  }

  // ---------------------------------------------------------------- settings

  settings(): OrdersSettings {
    const read = (key: string) => this.db.query<{ value: string }, [string]>("SELECT value FROM panel_kv WHERE key = ?").get(key)?.value;
    const days = Number(read("orders.topicDays"));
    const notify = read("orders.notify");
    return {
      topicDays: Number.isInteger(days) && days >= MIN_TOPIC_DAYS && days <= MAX_TOPIC_DAYS ? days : DEFAULT_SETTINGS.topicDays,
      notify: notify || DEFAULT_SETTINGS.notify,
    };
  }

  setSettings(patch: Partial<OrdersSettings>): OrdersSettings {
    const write = this.db.query("INSERT INTO panel_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    if (patch.topicDays !== undefined) write.run("orders.topicDays", String(patch.topicDays));
    if (patch.notify !== undefined) write.run("orders.notify", patch.notify);
    return this.settings();
  }
}

function topicOf(r: TopicRow): Topic {
  return {
    id: r.id,
    title: r.title,
    sessionId: r.session_id,
    runId: r.run_id,
    agent: r.agent ?? null,
    leadRole: r.lead_role ?? null,
    mode: r.mode === "plan" ? (r.mode as TopicMode) : null,
    effort: r.effort ?? null,
    createdAt: r.created_at,
    lastActiveAt: r.last_active_at,
    state: r.state as TopicState,
    summary: r.summary ?? "",
    archived: r.archived === 1,
    model: r.model ?? null,
    kind: r.kind === "group" ? "group" : "topic",
    forkedFrom: r.forked_from ?? null,
    forkSession: r.fork_session ?? null,
    ...(r.kind === "group" ? { groupLead: r.group_lead ?? "" } : {}),
    issue: r.issue_url && r.issue_repo && r.issue_number ? { url: r.issue_url, repo: r.issue_repo, number: r.issue_number } : null,
  };
}

function settingsOf(raw: string | null): Order["topicSettings"] {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Order["topicSettings"];
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

function orderOf(r: OrderRow): Order {
  return {
    id: r.id,
    clientId: r.client_id,
    topicId: r.topic_id,
    text: r.text,
    brief: r.brief ?? null,
    via: r.via as OrderVia | null,
    imagePath: r.image_path,
    imageMime: r.image_mime,
    imageBytes: r.image_bytes,
    createdAt: r.created_at,
    runId: r.run_id,
    given: r.given === "sent" || r.given === "unread" ? r.given : null,
    routedBy: r.routed_by as RoutedBy | null,
    model: r.model ?? null,
    queued: r.queued === 1,
    topicSettings: settingsOf(r.topic_settings ?? null),
  };
}
