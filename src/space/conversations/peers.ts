import { type Decoder, array, boolean, decode, decodeValue, fieldsOrNull, lenient, nullable, number, object, oneOf, optional, string } from "../decode.ts";
import { httpError } from "../peers/client.ts";
import type { PeerHub } from "../peers/hub.ts";
import { ConversationError } from "./service.ts";
import type { ConversationStore } from "./store.ts";
import type { ConversationMachine, ConversationPatch, ConversationView } from "./types.ts";

/**
 * The other machines' conversations for this Space's list (docs/unified-shell.md#peers). A list read
 * never waits for a peer: each is asked on a timer, often while someone looks at the list and once a minute
 * otherwise, and its last good answer stays when it is away, also over a restart here. It answers with a digest,
 * which the next request names, so an unchanged list is not sent again.
 *
 * A peer from before this route is read through the sessions of each of its agents: no pin, no unread mark, an
 * id made of the agent and the session, and nothing can be changed there.
 */

const PATH = "/api/peer/conversations";
const TIMEOUT_MS = 8_000;
const TICK_MS = 5_000;
/** How old an answer may be while nobody looks, and for a peer asked agent by agent. */
const IDLE_MS = 60_000;
/** The same for a peer asked agent by agent while one of its conversations works, so its end shows. */
const OLDER_WORKING_MS = 15_000;
/** The same while the person is told here of what waits there (work/notices.ts). */
const TELLING_MS = 15_000;
/** Someone who read the list looks at it for about this long. */
const LOOKING_MS = 60_000;
/** Agents of an older peer asked at once. */
const AT_ONCE = 4;

const view: Decoder<ConversationView> = object({
  id: string,
  machine: () => null,
  source: oneOf(["chat", "topic", "develop", "outside"] as const),
  agent: string,
  sid: nullable(string),
  ref: nullable(number),
  group: optional((): true => true),
  app: nullable(string),
  title: string,
  derived: optional((): true => true),
  state: oneOf(["working", "needs-you", "failed", "done", "idle"] as const),
  runId: nullable(string),
  unread: boolean,
  pinned: boolean,
  archived: boolean,
  from: optional(object({ app: string, ref: string, title: string })),
  // What a list of the work shows of it (docs/work.md); a peer from before it sends none.
  project: optional(string),
  since: optional(number),
  ask: lenient(object({ id: string, kind: oneOf(["permission", "question"] as const), text: string, zh: optional(string), count: number, own: optional((): true => true) })),
  plan: lenient(object({ text: string, done: number, of: number })),
  quiet: optional((): true => true),
  stopped: optional((): true => true),
  open: optional((): true => true),
  parentId: nullable(string),
  childKeys: optional(array(string)),
  createdAt: number,
  lastActiveAt: number,
});
/** A newer peer's row this version cannot read is left out, not the whole list. */
const rowsOf: Decoder<ConversationView[]> = (raw, path) => array(lenient(view))(raw, path).flatMap((v) => v ?? []);
const answer = object({ digest: string, unchanged: optional(boolean), conversations: optional(rowsOf) });
const changed = object({ conversation: view });
const session = lenient(object({ sid: string, title: string, ts: number }));
const run = lenient(object({ id: string, agent: string, sessionId: nullable(string), sid: nullable(string), status: string }));

type Heard = {
  rows: ConversationView[];
  digest: string;
  heardAt: number | null;
  askedAt: number;
  online: boolean;
  error?: string;
  /** Read agent by agent: the peer has no conversations route. */
  older: boolean;
};

export class PeerConversations {
  /** What each peer last answered, by its Space id (else its name), so a renamed peer keeps it. */
  private readonly heard = new Map<string, Heard>();
  private readonly asking = new Map<string, Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private attending = 0;
  private readAt = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly hub: PeerHub,
    private readonly store: Pick<ConversationStore, "peerRows" | "setPeerRows">,
    private readonly opts: { timeoutMs?: number; now?: () => number; /** What the pages here show, by the list's ids: told to the machine of each. */ open?: () => string[]; /** The person is told here of what waits there. */ tells?: () => boolean } = {},
  ) {}

  start(): void {
    this.timer ??= setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Someone follows the list until the returned function is called. */
  attend(): () => void {
    this.attending++;
    this.tick();
    return () => void this.attending--;
  }

  /** Every peer's conversations as last heard, under its name here, and how each peer is. */
  read(glance = false): { conversations: ConversationView[]; machines: ConversationMachine[]; outside?: ConversationView[] } {
    if (!glance) this.readAt = this.now();
    const machines: ConversationMachine[] = [];
    const conversations: ConversationView[] = [], outside: ConversationView[] = [];
    for (const name of this.hub.names()) {
      const h = this.of(name);
      machines.push({ name, online: h.online, heardAt: h.heardAt, ...(h.error ? { error: h.error } : {}) });
      for (const c of h.rows) (c.source === "outside" ? outside : conversations).push(named(name, c));
    }
    return { conversations, machines, outside };
  }

  /** Ask one peer now (something changed there); settles when it answered or did not. One on its way may have missed the change: asked again after it. */
  refresh(name: string): Promise<void> {
    const now = this.asking.get(name);
    if (now) return now.then(() => this.refresh(name));
    const asked = this.ask(name).finally(() => this.asking.delete(name));
    this.asking.set(name, asked);
    return asked;
  }

  /** Change a conversation on its machine; `id` is `<machine>/<id there>`. */
  async patch(id: string, patch: ConversationPatch): Promise<ConversationView> {
    const slash = id.indexOf("/");
    const name = id.slice(0, slash);
    const client = this.hub.get(name);
    if (!client) throw new ConversationError(404, `unknown machine: ${name}`);
    if (this.of(name).older) throw new ConversationError(501, `${name} runs an older ai-space, where conversations cannot be changed from here; update it`);
    let r: Response;
    try {
      r = await client.request(`${PATH}/${encodeURIComponent(id.slice(slash + 1))}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch), signal: AbortSignal.timeout(this.timeout) });
    } catch (e) {
      throw new ConversationError(502, `${name} did not answer: ${reason(e)}`);
    }
    const body = fieldsOrNull(await r.json().catch(() => null));
    if (!r.ok) throw new ConversationError(r.status, typeof body?.error === "string" ? body.error : `${name}: HTTP ${r.status}`);
    const { conversation } = decodeValue(body, changed, `${name}'s conversation`);
    const h = this.of(name);
    // Shown at once; the empty digest has the next request bring the whole list again.
    this.set(name, { ...h, digest: "", rows: h.rows.map((c) => (c.id === conversation.id ? conversation : c)) });
    void this.refresh(name);
    return named(name, conversation);
  }

  // ------------------------------------------------------------------ internals

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }
  private get timeout(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  private tick(): void {
    const looking = this.attending > 0 || this.now() - this.readAt < LOOKING_MS;
    const idle = this.opts.tells?.() ? TELLING_MS : IDLE_MS;
    for (const name of this.hub.names()) {
      const h = this.of(name);
      if (this.asking.has(name)) continue;
      const wait = !looking && !h.older ? idle : !looking ? IDLE_MS : !h.older ? 0 : h.rows.some((c) => c.state === "working") ? OLDER_WORKING_MS : IDLE_MS;
      if (this.now() - h.askedAt >= wait) void this.refresh(name);
    }
  }

  spaceOf(name: string): string | undefined {
    const c = this.hub.get(name);
    return c?.config.spaceId ?? c?.snapshot?.id;
  }

  private of(name: string): Heard {
    const space = this.spaceOf(name);
    const known = this.heard.get(space ?? name) ?? this.heard.get(name);
    if (known) return known;
    const kept = space ? this.store.peerRows(space) : undefined;
    let rows: ConversationView[] = [];
    try {
      if (kept) rows = decode(kept.rows, rowsOf, "kept conversations");
    } catch { /* another version's: asked again */ }
    const h: Heard = { rows, digest: "", heardAt: kept?.heardAt ?? null, askedAt: 0, online: false, older: false };
    this.heard.set(space ?? name, h);
    return h;
  }

  private set(name: string, h: Heard): void {
    this.heard.set(this.spaceOf(name) ?? name, h);
    for (const l of this.listeners) l();
  }

  private async ask(name: string): Promise<void> {
    const client = this.hub.get(name);
    if (!client) return;
    const before = this.of(name);
    before.askedAt = this.now();
    try {
      const mine = `${name}/`;
      const q = new URLSearchParams([...(before.digest ? [["known", before.digest]] : []), ...(this.opts.open?.() ?? []).filter((id) => id.startsWith(mine)).map((id) => ["open", id.slice(mine.length)])]);
      const r = await client.request(`${PATH}${q.size ? `?${q}` : ""}`, { signal: AbortSignal.timeout(this.timeout) });
      if (r.status === 403 || r.status === 404) {
        const error = fieldsOrNull(await r.json().catch(() => null))?.error;
        // Over HTTPS a route it lacks is 404; over a connection it is a 403 that says so, unlike a scope not granted.
        if (r.status === 404 || (typeof error === "string" && error.includes("is not available over a connection"))) return await this.askOlder(name, before);
        // Not shared with this Space (any more): nothing of it is shown, nor kept.
        const space = this.spaceOf(name);
        if (space && before.rows.length) this.store.setPeerRows(space, "[]");
        return this.set(name, { rows: [], digest: "", heardAt: before.heardAt, askedAt: before.askedAt, online: true, older: false, error: typeof error === "string" ? error : "refused" });
      }
      if (!r.ok) throw new Error(await httpError(r));
      const a = decodeValue(await r.json(), answer, `${name}'s conversations`);
      this.keep(name, before, a.unchanged || !a.conversations ? before.rows : a.conversations, a.digest, false);
    } catch (e) {
      this.set(name, { ...this.of(name), online: false, error: reason(e) });
    }
  }

  private keep(name: string, before: Heard, rows: ConversationView[], digest: string, older: boolean): void {
    const space = this.spaceOf(name);
    // Written when it changed, and now and then for the time it was heard.
    if (space && (rows !== before.rows || this.now() - (this.store.peerRows(space)?.heardAt ?? 0) > 10 * IDLE_MS)) this.store.setPeerRows(space, JSON.stringify(rows.map(lasting)));
    this.set(name, { rows, digest, heardAt: this.now(), askedAt: before.askedAt, online: true, older });
  }

  private async askOlder(name: string, before: Heard): Promise<void> {
    const client = this.hub.get(name)!;
    // Its agents are those of its snapshot, which a peer added just now has not sent yet.
    if (!client.snapshot) await client.refresh();
    if (!client.snapshot) throw new Error(client.error ?? "no snapshot yet");
    const get = async (path: string) => {
      const r = await client.request(path, { signal: AbortSignal.timeout(this.timeout) });
      if (r.ok) return fieldsOrNull(await r.json());
      await r.body?.cancel().catch(() => {});
      return null;
    };
    const items = <T>(raw: unknown, item: Decoder<T | undefined>): T[] => (Array.isArray(raw) ? raw.flatMap((v, i) => item(v, `[${i}]`) ?? []) : []);
    const runs = items((await get("/api/peer/agents/runs?limit=200"))?.runs, run);
    const agents = [...new Set((client.snapshot?.agents ?? []).map((a) => a.id))];
    const rows: ConversationView[] = [];
    const next = async (): Promise<void> => {
      for (let agent = agents.shift(); agent !== undefined; agent = agents.shift()) {
        const [app = "", bot = ""] = agent.split("/");
        const answered = await get(`/api/peer/agents/${encodeURIComponent(app)}/${encodeURIComponent(bot)}/sessions`);
        for (const s of items(answered?.sessions, session)) rows.push(olderView(agent, s, runs.find((r) => r.agent === agent && (r.sid === s.sid || r.sessionId === s.sid))));
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, next));
    this.keep(name, before, rows, "", true);
  }
}

/** A session of an older peer as a conversation: working, failed or at rest is all its runs tell. */
function olderView(agent: string, s: { sid: string; title: string; ts: number }, newest: { id: string; status: string } | undefined): ConversationView {
  const app = agent.slice(0, agent.indexOf("/"));
  const state = newest?.status === "running" ? "working" : newest && ["error", "timeout", "interrupted"].includes(newest.status) ? "failed" : "idle";
  return { id: `${agent.replace("/", ".")}.${s.sid}`, machine: null, source: "chat", agent, sid: s.sid, ref: null, app: app === "space" ? null : app, title: s.title, state, runId: newest?.id ?? null, unread: false, pinned: false, archived: false, parentId: null, createdAt: s.ts, lastActiveAt: s.ts };
}

/** A row as it is kept over a restart: not what it asked then, which may be private and is answered by now. */
const lasting = ({ ask: _ask, plan: _plan, open: _open, ...row }: ConversationView): ConversationView => row;

const named = (machine: string, c: ConversationView): ConversationView => ({ ...c, id: `${machine}/${c.id}`, machine, parentId: c.parentId ? `${machine}/${c.parentId}` : null });

const reason = (e: unknown): string => (e instanceof Error ? (e.name === "TimeoutError" ? "no answer in time" : e.message.slice(0, 200)) : String(e));
