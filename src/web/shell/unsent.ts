import { parseAttach } from "../../space/agents/anchor.ts";
import { type Fields, array, decode, fieldsOrNull, number, object, optional, record, string } from "../../space/decode.ts";
import type { Turn } from "../develop/develop-api.ts";
import { DRAFT_IMAGE_CHARS } from "../develop/develop-composer-rules.ts";
import { requestId } from "../request-id.ts";
import type { Post } from "../send-once.ts";
import type { Added } from "./talk-state.ts";

/**
 * What a person wrote and the Space does not have yet, kept in this browser (docs/unified-shell.md#a-message-on-a-bad-line):
 * the messages on their way and those that wait for a turn to end. iOS ends a page in the background without a word,
 * so it is written with every change, not when the page goes.
 *
 * Each page writes a record of its own and holds a lock of that name for as long as it lives. A page that starts takes
 * over the records nobody holds; another open tab keeps its own, whose messages it may be sending this moment.
 */

/** A message as it is kept: the request once there was one, else only what was written. */
export type UnsentMessage = { turn: Turn; post?: Post; lostImages?: number };
export type Unsent = { queue: Turn[]; /** Given to a running turn, which may end without reading them. */ added?: Added[] | undefined; going: UnsentMessage[]; lostImages?: number };

const image = object({ name: string, mediaType: string, data: string });
const turn = object({ message: string, images: array(image), attach: (raw) => parseAttach(raw) });
const saved = object({
  at: number,
  talks: record(object({
    queue: array(turn),
    added: optional(array(object({ text: string, images: optional(array(image)), run: string, since: optional(number), lostImages: optional(number) }))),
    // A request says itself what was written, and pictures are kept once.
    going: array(object({ turn: optional(turn), post: optional(object({ id: string, url: string, body: string })), lostImages: optional(number) })),
    lostImages: optional(number),
  })),
});
/** The request of a turn (`message`, `images`) and of a topic's first order (`text`, `image`) read back. */
const asked = object({ message: optional(string), text: optional(string), images: optional(array(image)), image: optional(object({ mediaType: string, data: string })), attach: (raw) => parseAttach(raw) });

function turnIn(body: string): Turn {
  const b = decode(body, asked, "an unsent message");
  return { message: b.message ?? b.text ?? "", images: b.images ?? (b.image ? [{ name: "", ...b.image }] : []), ...(b.attach ? { attach: b.attach } : {}) };
}

/** `talks` without their pictures, which are counted: words are small, and the browser's storage is not large. */
function wordsOnly(talks: Record<string, Unsent>): Record<string, Unsent> {
  const plain = (t: Turn): Turn => ({ ...t, images: [] });
  const count = (turns: Turn[]) => turns.reduce((n, t) => n + t.images.length, 0);
  const strip = (post: Post): Post => {
    const { images: _, image: _one, ...rest } = fieldsOrNull(JSON.parse(post.body)) ?? ({} as Fields);
    return { ...post, body: JSON.stringify(rest) };
  };
  return Object.fromEntries(Object.entries(talks).map(([key, u]) => [key, {
    queue: u.queue.map(plain),
    ...(u.added ? { added: u.added.map((a) => ({ ...a, images: [], lostImages: (a.lostImages ?? 0) + a.images.length })) } : {}),
    lostImages: (u.lostImages ?? 0) + count(u.queue),
    going: u.going.map((g) => ({ turn: plain(g.turn), ...(g.post ? { post: g.turn.images.length ? strip(g.post) : g.post } : {}), lostImages: (g.lostImages ?? 0) + g.turn.images.length })),
  }]));
}

const written = (talks: Record<string, Unsent>, at: number) =>
  JSON.stringify({ at, talks: Object.fromEntries(Object.entries(talks).map(([key, u]) => [key, { ...u, going: u.going.map(({ turn, post, lostImages }) => ({ ...(post ? { post } : { turn }), ...(lostImages ? { lostImages } : {}) })) }])) });

/** The part of `Storage` this needs: a map does in tests. */
export type Shelf = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
/** The part of `navigator.locks` this needs. */
export type Locks = { request(name: string, options: { ifAvailable?: boolean }, hold: (lock: unknown) => Promise<unknown>): Promise<unknown> };

const PREFIX = "shell.unsent.";
/** The Space knows a message's id for a month (space/agents/sent.ts); an older record is no longer safe to send. */
const KEEP_MS = 30 * 24 * 60 * 60_000;

export class UnsentBook {
  readonly page = requestId();

  constructor(
    private readonly shelf: () => Shelf | null,
    private readonly locks: Locks | null,
    private readonly now: () => number = Date.now,
  ) {
    // Held for as long as the page lives; the browser gives it up with the page, however that ended.
    void locks?.request(PREFIX + this.page, {}, () => new Promise(() => {})).catch(() => {});
  }

  /** Write what is unsent now; false when something of it would not survive the page. */
  write(talks: Record<string, Unsent>): boolean {
    const key = PREFIX + this.page;
    if (!Object.keys(talks).length) return this.shelve(key, null), true;
    const whole = written(talks, this.now());
    if (whole.length <= DRAFT_IMAGE_CHARS && this.shelve(key, whole)) return true;
    const lean = wordsOnly(talks);
    const all = Object.values(lean).every((u) => !u.lostImages && !u.added?.some((a) => a.lostImages) && u.going.every((g) => !g.lostImages));
    return this.shelve(key, written(lean, this.now())) && all;
  }

  /**
   * What pages that are gone left unsent, given to `take`; their records go once it is through. Without locks (plain
   * http on a LAN) nobody can say who lives, and every record is taken: nothing of it goes without a tap.
   */
  async takeOver(take: (talks: Record<string, Unsent>) => void): Promise<void> {
    const one = async (key: string) => {
      const talks = this.read(key);
      if (talks) take(talks);
      this.shelve(key, null);
    };
    for (const key of this.others()) {
      if (!this.locks) await one(key);
      else await this.locks.request(key, { ifAvailable: true }, async (lock) => void (lock && (await one(key)))).catch(() => {});
    }
  }

  private others(): string[] {
    try {
      const shelf = this.shelf();
      const keys = Array.from({ length: shelf?.length ?? 0 }, (_, i) => shelf?.key(i) ?? "");
      return keys.filter((k) => k.startsWith(PREFIX) && k !== PREFIX + this.page);
    } catch {
      return [];
    }
  }

  private read(key: string): Record<string, Unsent> | null {
    try {
      const r = decode(this.shelf()?.getItem(key) ?? "", saved, "unsent messages");
      if (this.now() - r.at > KEEP_MS) return null;
      return Object.fromEntries(Object.entries(r.talks).map(([talk, u]) => [talk, { ...u, added: u.added?.map((a) => ({ ...a, images: a.images ?? [] })), going: u.going.flatMap((g) => (g.post || g.turn ? [{ ...g, turn: g.turn ?? turnIn(g.post!.body) }] : [])) }]));
    } catch {
      return null;
    }
  }

  /** False where the browser refuses it: no storage, or a full one. */
  private shelve(key: string, value: string | null): boolean {
    try {
      const shelf = this.shelf();
      if (value === null) shelf?.removeItem(key);
      else shelf?.setItem(key, value);
      return !!shelf;
    } catch {
      return false;
    }
  }
}
