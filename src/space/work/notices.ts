import type { Database } from "bun:sqlite";
import type { OpenConversations } from "../conversations/open.ts";
import type { PeerConversations } from "../conversations/peers.ts";
import type { ConversationService } from "../conversations/service.ts";
import type { ConversationView } from "../conversations/types.ts";
import type { NotifySetting } from "../develop/store.ts";
import { type TurnWords, askedWords } from "../notify/turn.ts";
import { clip } from "../text.ts";
import { allWork, workGroups, workUrl } from "./list.ts";

/**
 * Notifications of other machines' conversations (docs/work.md#being-told): one when a conversation begins to
 * wait for the person and, set so, one when it ends. This machine's own tell of themselves
 * (conversations/notices.ts, develop/status.ts, Orders). Off until the person turns it on here.
 *
 * What was told is kept in `space.db` by the machine's Space id and the conversation's, so a restart, a lost
 * connection or a renamed machine repeats nothing. The first reading of a machine tells nothing.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS work_told (
  id    TEXT PRIMARY KEY,
  space TEXT NOT NULL,
  ask   TEXT,
  ended TEXT
);
CREATE INDEX IF NOT EXISTS work_told_space ON work_told(space);
CREATE TABLE IF NOT EXISTS work_spaces (space TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS work_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

/** Told of this long after it was first seen to wait: whoever sits at that machine has answered by then. */
const UNANSWERED_MS = 10_000;

type Told = { ask: string | null; ended: string | null };

export type WorkNoticesOptions = {
  db: Database;
  conversations: Pick<ConversationService, "list">;
  peers: Pick<PeerConversations, "onChange" | "spaceOf">;
  open: Pick<OpenConversations, "has" | "onLeave">;
  /** When to tell, as for this machine's conversations. */
  setting: () => NotifySetting;
  notify: (n: TurnWords & { url: string; key: string }) => Promise<unknown>;
  settled: (key: string) => void;
  /** The panel's address; "" for a relative link. */
  panelBase: string;
  unansweredMs?: number;
  now?: () => number;
  log?: (line: string) => void;
};

export class WorkNotices {
  private readonly offs: (() => void)[];
  /** When each request not told of yet was first seen, by what it is told by. */
  private readonly firstSeen = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly opts: WorkNoticesOptions) {
    opts.db.exec(SCHEMA);
    this.offs = [opts.peers.onChange(() => this.soon(0)), opts.open.onLeave(() => this.soon(0))];
  }

  close(): void {
    clearTimeout(this.timer);
    for (const off of this.offs) off();
  }

  on(): boolean {
    return this.opts.db.query<{ value: string }, []>("SELECT value FROM work_settings WHERE key = 'notify'").get()?.value === "on";
  }

  /** Turned on, it starts from what is there now: nothing old is told. */
  turn(on: boolean): void {
    const { db } = this.opts;
    if (on === this.on()) return;
    db.transaction(() => {
      db.exec("DELETE FROM work_told");
      db.exec("DELETE FROM work_spaces");
      db.query("INSERT INTO work_settings (key, value) VALUES ('notify', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(on ? "on" : "off");
    })();
    this.firstSeen.clear();
    if (on) this.soon(0);
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** Several machines answering together are one look. */
  private soon(ms: number): void {
    if (!this.on()) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.look(), ms);
    this.timer.unref?.();
  }

  private look(): void {
    const list = this.opts.conversations.list({ glance: true });
    const conversations = allWork(list), { machines } = list;
    const groups = workGroups(conversations, this.now());
    const waits = new Set(groups.waiting), ended = new Set(groups.done);
    let next = Infinity;
    for (const m of machines) {
      const space = this.opts.peers.spaceOf(m.name);
      // A machine that is away says nothing new; what waited there is told of once already, or when it is back.
      if (!space || !m.online || m.error) continue;
      const rows = conversations.filter((c) => c.machine === m.name);
      const known = this.known(space);
      const first = !this.seen(space);
      for (const c of rows) {
        const id = `${space}/${c.id.slice(m.name.length + 1)}`;
        const before = known.get(id) ?? { ask: null, ended: null };
        known.delete(id);
        const now: Told = first ? { ask: waits.has(c) ? askOf(c) : null, ended: goesOn(c) ? null : c.runId } : this.tell(id, c, before, waits.has(c), ended.has(c));
        if (now.ask !== before.ask || now.ended !== before.ended) this.keep(id, space, now);
        const since = this.firstSeen.get(id);
        if (since !== undefined) next = Math.min(next, since + this.unanswered - this.now());
      }
      // Gone there: archived long ago or removed.
      for (const id of known.keys()) this.opts.db.query("DELETE FROM work_told WHERE id = ?").run(id);
      if (first) this.opts.db.query("INSERT OR IGNORE INTO work_spaces (space) VALUES (?)").run(space);
    }
    if (next !== Infinity) this.soon(Math.max(50, next));
  }

  private get unanswered(): number {
    return this.opts.unansweredMs ?? UNANSWERED_MS;
  }

  /** What is to be said of one conversation now, and what is told of it after. */
  private tell(id: string, c: ConversationView, before: Told, waits: boolean, ended: boolean): Told {
    const setting = this.opts.setting();
    const key = `work:${id}:needs`;
    const told = { ...before };
    const seen = c.open || this.opts.open.has(c.id);
    // A delegate of a conversation here: that one tells of it (conversations/notices.ts).
    const mine = c.railParentId !== undefined && !c.railParentId.includes("/");
    if (!waits) {
      this.firstSeen.delete(id);
      if (before.ask) this.opts.settled(key);
      told.ask = null;
    } else if (before.ask === askOf(c) || mine || setting === "off") this.firstSeen.delete(id);
    else if (seen) this.firstSeen.delete(id);
    else {
      const since = this.firstSeen.get(id) ?? this.now();
      this.firstSeen.set(id, since);
      if (this.now() - since >= this.unanswered) {
        this.firstSeen.delete(id);
        told.ask = askOf(c);
        this.send({ level: "warn", title: `Waiting for you: ${nameOf(c)}`, ...askedWords(c.ask ? `${c.machine}: ${c.ask.text}` : "", `${c.machine}: the agent asks you something.`), url: this.opts.panelBase + workUrl(c), key });
      }
    }
    if (!goesOn(c) && c.runId !== before.ended) {
      told.ended = c.runId;
      // Read, stopped by the person, or in front of somebody: known.
      if (ended && c.unread && !mine && !seen && setting === "all" && (c.state === "done" || c.state === "failed"))
        this.send({ level: c.state === "done" ? "success" : "warn", title: `${c.state === "done" ? "Done" : "Failed"}: ${nameOf(c)}`, text: `${c.machine}: the turn ended.`, url: this.opts.panelBase + workUrl({ id: c.id, source: c.source }), key: `work:${id}:end` });
    }
    return told;
  }

  private send(n: TurnWords & { url: string; key: string }): void {
    this.opts.notify(n).catch((e: Error) => (this.opts.log ?? ((l) => console.error(`[work] ${l}`)))(`${n.key}: notification not sent: ${e.message}`));
  }

  // ------------------------------------------------------------------ what was told

  private seen(space: string): boolean {
    return this.opts.db.query("SELECT 1 FROM work_spaces WHERE space = ?").get(space) !== null;
  }

  private known(space: string): Map<string, Told> {
    return new Map(this.opts.db.query<Told & { id: string }, [string]>("SELECT id, ask, ended FROM work_told WHERE space = ?").all(space).map(({ id, ...t }) => [id, t]));
  }

  private keep(id: string, space: string, t: Told): void {
    this.opts.db.query("INSERT INTO work_told (id, space, ask, ended) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET ask = excluded.ask, ended = excluded.ended").run(id, space, t.ask, t.ended);
  }
}

/** What a wait is told by: its first request, or the turn when the machine does not say. */
const askOf = (c: ConversationView): string => c.ask?.id ?? c.runId ?? "asks";
const goesOn = (c: ConversationView): boolean => c.state === "working" || c.state === "needs-you";
const nameOf = (c: ConversationView): string => clip(c.title.replace(/\s+/g, " ").trim() || c.agent, 80);
