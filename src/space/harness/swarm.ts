/**
 * The board of a swarm (docs/harness.md#files, `swarms/<id>/board.db`): tasks that one member at a time holds, and
 * findings everybody reads. SQLite decides who got a task, so members may be agents of one process or of several.
 *
 * Nobody can be left waiting: a task whose holder has ended, or whose process is gone, is open again at the next
 * look at the board, and `waitForNews` ends by itself, at once when everybody else waits too.
 */
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { openSpaceDb } from "../sqlite.ts";
import { isSessionId, ownBirth, runningOf } from "./mail.ts";

export type BoardTask = { id: number; title: string; state: "open" | "claimed" | "done"; owner: string | null; result: string | null; /** Who held it before and ended without finishing it. */ left_by: string | null };
export type BoardPost = { id: number; author: string; text: string };
export type BoardMember = { name: string; role: string; state: "running" | "ended" };
export type BoardView = { goal: string; members: BoardMember[]; tasks: BoardTask[]; posts: BoardPost[] };
/** Why a call on the board did nothing, for the model. */
export type Refused = { error: string };

const KEEP_MS = 7 * 24 * 3600_000;
const MAX_TASKS = 200;

const fileOf = (home: string, id: string) => join(home, "swarms", id, "board.db");
function open(home: string, id: string, create: boolean): Database {
  // WAL is set by who makes the file, which keeps it: with a rollback journal several processes that claim at once wait
  // for seconds, and a switch by each who opens the file is not covered by the busy timeout.
  const db = openSpaceDb(fileOf(home, id), { create, ...(create ? {} : { journal: null }) });
  // A board need not outlive a power cut, and the less a write waits for the disk the less the others wait for it.
  db.exec("PRAGMA synchronous = OFF");
  return db;
}

export function createBoard(home: string, swarm: { goal: string; members: { name: string; role: string }[]; tasks?: string[] }): Board {
  const root = join(home, "swarms");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const old of readdirSync(root)) {
    try {
      if (Date.now() - statSync(fileOf(home, old)).mtimeMs > KEEP_MS) rmSync(join(root, old), { recursive: true, force: true });
    } catch {
      /* another process cleans too */
    }
  }
  const id = randomBytes(5).toString("hex");
  mkdirSync(join(root, id), { mode: 0o700 });
  const db = open(home, id, true);
  db.exec(`
    CREATE TABLE swarm (goal TEXT NOT NULL, rev INTEGER NOT NULL);
    CREATE TABLE members (name TEXT PRIMARY KEY COLLATE NOCASE, role TEXT NOT NULL, state TEXT NOT NULL, pid INTEGER NOT NULL, born TEXT, seen_post INTEGER NOT NULL DEFAULT 0, seen_rev INTEGER NOT NULL DEFAULT 0, waits_until INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', owner TEXT COLLATE NOCASE, result TEXT, left_by TEXT);
    CREATE TABLE posts (id INTEGER PRIMARY KEY, author TEXT NOT NULL, text TEXT NOT NULL);
  `);
  db.query("INSERT INTO swarm VALUES (?, 0)").run(swarm.goal);
  const board = new Board(id, db);
  for (const m of swarm.members) board.join(m.name, m.role);
  if (swarm.tasks?.length) board.add(swarm.tasks);
  return board;
}

/** The board of a swarm somebody made; null when it is gone. */
export function openBoard(home: string, id: string): Board | null {
  if (!isSessionId(id)) return null;
  try {
    return new Board(id, open(home, id, false));
  } catch {
    return null;
  }
}

export class Board {
  constructor(
    readonly id: string,
    private readonly db: Database,
  ) {}

  /** One writer at a time from its first read on: two that read "open" could else both write "mine". */
  private write<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }
  private changed(): void {
    this.db.query("UPDATE swarm SET rev = rev + 1").run();
  }
  private rev(): number {
    return this.db.query<{ rev: number }, []>("SELECT rev FROM swarm").get()!.rev;
  }
  private task(id: number): BoardTask | null {
    return this.db.query<BoardTask, [number]>("SELECT * FROM tasks WHERE id = ?").get(id);
  }
  private member(name: string) {
    return this.db.query<{ name: string; state: string; seen_post: number; seen_rev: number }, [string]>("SELECT * FROM members WHERE name = ?").get(name);
  }

  /** This process answers for the member until it leaves. */
  join(name: string, role: string): void {
    this.write(() => {
      this.db.query("INSERT OR REPLACE INTO members (name, role, state, pid, born) VALUES (?, ?, 'running', ?, ?)").run(name, role, process.pid, ownBirth());
      this.changed();
    });
  }

  /** A member that had ended works again; what it has seen stays seen. */
  back(name: string): void {
    this.write(() => {
      if (this.db.query("UPDATE members SET state = 'running', pid = ?, born = ? WHERE name = ? AND state = 'ended'").run(process.pid, ownBirth(), name).changes) this.changed();
    });
  }

  /** The member has ended: what it held is open again. */
  leave(name: string): void {
    this.write(() => {
      this.db.query("UPDATE tasks SET state = 'open', left_by = owner, owner = NULL WHERE state = 'claimed' AND owner = ?").run(name);
      this.db.query("UPDATE members SET state = 'ended', waits_until = 0 WHERE name = ?").run(name);
      this.changed();
    });
  }

  /** Members whose process went away without a word. */
  private reap(): void {
    const others = this.db.query<{ name: string; pid: number; born: string | null }, [number]>("SELECT name, pid, born FROM members WHERE state = 'running' AND pid <> ?").all(process.pid);
    if (!others.length) return;
    const alive = runningOf(others);
    for (const m of others) if (!alive.has(m)) this.leave(m.name);
  }

  view(): BoardView {
    this.reap();
    return {
      goal: this.db.query<{ goal: string }, []>("SELECT goal FROM swarm").get()!.goal,
      members: this.db.query<BoardMember, []>("SELECT name, role, state FROM members ORDER BY rowid").all(),
      tasks: this.db.query<BoardTask, []>("SELECT * FROM tasks ORDER BY id").all(),
      posts: this.db.query<BoardPost, []>("SELECT * FROM posts ORDER BY id").all(),
    };
  }

  /** The view for a member, with only the posts of others it has not been shown; it counts as read. */
  read(me: string): BoardView {
    const view = this.view();
    const m = this.member(me);
    if (!m) return view;
    const rev = this.rev();
    this.db.query("UPDATE members SET seen_post = ?, seen_rev = ? WHERE name = ?").run(view.posts.at(-1)?.id ?? 0, rev, me);
    return { ...view, posts: view.posts.filter((p) => p.id > m.seen_post && p.author.toLowerCase() !== me.toLowerCase()) };
  }

  add(titles: string[]): BoardTask[] | Refused {
    return this.write(() => {
      const count = this.db.query<{ n: number }, []>("SELECT count(*) AS n FROM tasks").get()!.n;
      if (count + titles.length > MAX_TASKS) return { error: `The board is full (${MAX_TASKS} tasks). Do the open ones first.` };
      const made = titles.map((t) => this.db.query<BoardTask, [string]>("INSERT INTO tasks (title) VALUES (?) RETURNING *").get(t)!);
      this.changed();
      return made;
    });
  }

  /** Gives `me` the task, or the first open one: exactly one of all who ask gets it. */
  claim(me: string, id?: number): BoardTask | Refused {
    this.reap();
    return this.write(() => {
      if (this.member(me)?.state !== "running") return { error: "Only a member at work can claim a task." };
      const held = this.db.query<BoardTask, [string]>("SELECT * FROM tasks WHERE state = 'claimed' AND owner = ?").get(me);
      if (held) return held.id === id || id === undefined ? held : { error: `You still hold #${held.id} (${held.title}). Finish it with action "done", or give it back with action "release", before you claim another one.` };
      const open = this.db.query<{ id: number }, []>("SELECT id FROM tasks WHERE state = 'open' ORDER BY id").all().map((t) => `#${t.id}`);
      const others = open.length ? ` Open tasks: ${open.join(", ")}.` : " No task is open.";
      if (id === undefined && !open.length) return { error: "No task is open. If something is still to do for the goal, add it; else finish." };
      const wanted = id ?? Number(open[0]!.slice(1));
      const got = this.db.query<BoardTask, [string, number]>("UPDATE tasks SET state = 'claimed', owner = ? WHERE id = ? AND state = 'open' RETURNING *").get(me, wanted);
      if (got) {
        this.changed();
        return got;
      }
      const task = this.task(wanted);
      return { error: !task ? `There is no task #${wanted}.${others}` : task.state === "done" ? `#${wanted} is done already.${others}` : `"${task.owner}" has #${wanted}. Take another one.${others}` };
    });
  }

  done(me: string, id: number | undefined, result: string): BoardTask | Refused {
    return this.end(me, id, (task) => this.db.query<BoardTask, [string, number]>("UPDATE tasks SET state = 'done', result = ?, left_by = NULL WHERE id = ? RETURNING *").get(result, task.id)!);
  }

  release(me: string, id: number | undefined): BoardTask | Refused {
    return this.end(me, id, (task) => this.db.query<BoardTask, [number]>("UPDATE tasks SET state = 'open', owner = NULL WHERE id = ? RETURNING *").get(task.id)!);
  }

  private end(me: string, id: number | undefined, change: (task: BoardTask) => BoardTask): BoardTask | Refused {
    return this.write(() => {
      const task = id === undefined ? this.db.query<BoardTask, [string]>("SELECT * FROM tasks WHERE state = 'claimed' AND owner = ?").get(me) : this.task(id);
      if (!task) return { error: id === undefined ? "You hold no task. Give the id of the task you mean." : `There is no task #${id}.` };
      if (task.state !== "claimed" || task.owner?.toLowerCase() !== me.toLowerCase()) return { error: task.state === "done" ? `#${task.id} is done already.` : `You do not hold #${task.id}${task.owner ? `, "${task.owner}" does` : ""}. Claim a task before you work on it.` };
      const now = change(task);
      this.changed();
      return now;
    });
  }

  post(author: string, text: string): void {
    this.write(() => {
      this.db.query("INSERT INTO posts (author, text) VALUES (?, ?)").run(author, text);
      this.changed();
    });
  }

  /**
   * Waits until somebody else changed the board, at most `ms`. `alone`: no other member is at work any more;
   * `all_wait`: every other one waits as well, so nothing would come. For who is no member, such as the
   * conversation's own agent, news is what changes from now on, and the members do not wait for it. `mail`: a message
   * waits for it, says `unread`, which it reads as soon as this call is over.
   */
  async waitForNews(me: string, ms: number, signal: AbortSignal, unread?: () => boolean): Promise<"mail" | "news" | "alone" | "all_wait" | "timeout"> {
    const until = Date.now() + ms;
    const mark = (at: number) => this.db.query("UPDATE members SET waits_until = ? WHERE name = ?").run(at, me);
    mark(until);
    const now = this.rev();
    try {
      for (let round = 0; ; round++) {
        // Asking the system for processes is dear beside a look into the file.
        if (round % 10 === 0) this.reap();
        if (unread?.()) return "mail";
        if (this.rev() > (this.member(me)?.seen_rev ?? now)) return "news";
        const others = this.db.query<{ waits_until: number }, [string]>("SELECT waits_until FROM members WHERE state = 'running' AND name <> ?").all(me);
        if (!others.length) return "alone";
        if (this.member(me) && others.every((o) => o.waits_until > Date.now())) return "all_wait";
        if (Date.now() >= until || signal.aborted) return "timeout";
        await Bun.sleep(100);
      }
    } finally {
      mark(0);
    }
  }

  close(): void {
    this.db.close();
  }
}
