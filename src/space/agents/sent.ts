import type { Database } from "bun:sqlite";
import { type Fields, nullable, number, object, string, decodeValue } from "../decode.ts";
import { error } from "../http.ts";

/**
 * The messages this Space took, by the id their sender gave each (`requestId` in the body of a chat turn or of a
 * message added to a running one; docs/panel.md#a-message-is-taken-once). A connection that is cut says nothing about
 * whether the message arrived: a browser may send the same request again by itself, and a page asks again. Both name
 * the same id, and are answered with what the first one did. The session a first message in a project begins in is made
 * by such a request too (docs/develop.md#routes).
 *
 * Kept in `space.db`, since a restart (every deploy is one) is just when an answer is lost and asked for again. A
 * refusal is not kept: nothing was done, and the same message may be taken a moment later.
 */

/**
 * The run that has the message, and its conversation where the Space names one. The hub keeps an empty `runId` for a
 * message whose fate it cannot know (peers/sent.ts). `session`: the Develop session a request made; it has no run.
 */
export type Taken = { runId: string; conversation: string | null; session?: number | null };

/** The code of the refusal of an id that another message has. The answer names the run that has it, as every answer that took a message does. */
export const ID_USED = "request-id-used";

/**
 * How long an id is known. A page asks again for as long as it is open, and one that was ended asks on the person's
 * tap whenever it is opened next, which may be days later. A row is some 200 bytes, so a month costs nothing.
 */
const KEEP_MS = 30 * 24 * 60 * 60_000;

const ID = /^[A-Za-z0-9._:-]{8,80}$/;
/** The id a body carries; undefined for none (a client from before it). Throws on one that is none. */
export function requestIdIn(body: Fields): string | undefined {
  const id = body.requestId;
  if (id === undefined) return undefined;
  if (typeof id !== "string" || !ID.test(id)) throw new Error("requestId must be 8 to 80 letters, digits, . _ : -");
  return id;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_sent (
  agent        TEXT NOT NULL,
  request_id   TEXT NOT NULL,
  print        TEXT NOT NULL,
  run_id       TEXT NOT NULL,
  conversation TEXT,
  session      INTEGER,
  at           INTEGER NOT NULL,
  PRIMARY KEY (agent, request_id)
);
CREATE INDEX IF NOT EXISTS agent_sent_at ON agent_sent(at);
`;
const row = nullable(object({ print: string, run_id: string, conversation: nullable(string), session: nullable(number), at: number }));

/** What a message asks for: whose it is, its id, and everything that makes it this message and no other. */
export type Message = { agent: string; id: string; asks: unknown };

/** A refusal as the ones who asked meanwhile get it. */
type Refusal = { status: number; headers: Headers; body: string };
type UnderWay = { print: string; done: Promise<Taken | Refusal> };

export class SentMessages {
  private readonly underWay = new Map<string, UnderWay>();

  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(SCHEMA);
  }

  /**
   * Take a message once. `take` does the work and its answer is the first asker's; `takenBy` reads from it which run has
   * the message, null for a refusal. One that asks again, also while the
   * first is being handled, gets `again` for the run that has it, or the first one's refusal. The same id with
   * another message is refused.
   */
  async once(m: Message, take: () => Promise<Response>, takenBy: (res: Response) => Taken | null | Promise<Taken | null>, again: (taken: Taken) => Response | Promise<Response>): Promise<Response> {
    const print = new Bun.CryptoHasher("sha256").update(JSON.stringify(m.asks)).digest("hex");
    const known = this.read(m);
    if (known) return known.print === print ? again(known) : used(known);
    const key = `${m.agent}\n${m.id}`;
    const first = this.underWay.get(key);
    if (first) {
      const came = await first.done;
      if ("runId" in came) return first.print === print ? again(came) : used(came);
      return first.print === print ? new Response(came.body, came) : error(409, "this requestId is another message's");
    }
    const work = (async () => {
      const res = await take();
      const taken = await takenBy(res);
      if (taken) this.keep(m, print, taken);
      return { res, came: taken ?? { status: res.status, headers: res.headers, body: await res.clone().text() } };
    })();
    const done = work.then((w) => w.came);
    // Whoever asked first hears of a failure; without a second asker nobody listens here.
    done.catch(() => {});
    this.underWay.set(key, { print, done });
    try {
      return (await work).res;
    } finally {
      this.underWay.delete(key);
    }
  }

  /** The run that has a message, once it is no longer being handled; null when this Space never took it. */
  async of(agent: string, id: string): Promise<Taken | null> {
    await this.underWay.get(`${agent}\n${id}`)?.done.catch(() => {});
    const known = this.read({ agent, id });
    return known && { runId: known.runId, conversation: known.conversation };
  }

  private read(m: Pick<Message, "agent" | "id">): (Taken & { print: string }) | null {
    const r = decodeValue(this.db.query("SELECT print, run_id, conversation, session, at FROM agent_sent WHERE agent = ? AND request_id = ?").get(m.agent, m.id), row, "agent_sent");
    return r && { print: r.print, runId: r.run_id, conversation: r.conversation, session: r.session };
  }

  private keep(m: Message, print: string, taken: Taken): void {
    this.db.query("DELETE FROM agent_sent WHERE at < ?").run(this.now() - KEEP_MS);
    this.db.query("INSERT OR REPLACE INTO agent_sent (agent, request_id, print, run_id, conversation, session, at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(m.agent, m.id, print, taken.runId, taken.conversation, taken.session ?? null, this.now());
  }
}

/** Another message under an id that has a run. The run is named, so whoever asked can tell that its message arrived in the first form. */
function used(taken: Taken): Response {
  const headers = { ...(taken.runId ? { "x-run-id": taken.runId } : {}), ...(taken.conversation ? { "x-conversation-id": taken.conversation } : {}) };
  return Response.json({ ok: false, error: "this requestId is another message's, which this Space has taken", code: ID_USED }, { status: 409, headers: { "cache-control": "no-store", ...headers } });
}
