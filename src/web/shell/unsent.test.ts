import { DRAFT_IMAGE_CHARS } from "../develop/develop-composer-rules.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DevTurn } from "../develop/develop-turns.ts";
import { restore, rowOf, sendKept, startKey } from "./kept.ts";
import { deliver, drain, keepIn, knownOf, put, reachOf, releaseQueue, setAdded, setQueue, startOn, unreadIn } from "./talk-state.ts";
import { type Locks, type Shelf, type Unsent, UnsentBook } from "./unsent.ts";

// What a person wrote outlives the page, and never goes by itself (docs/unified-shell.md#a-message-on-a-bad-line).

/** This browser's storage; `room`: how many characters it takes. */
function storage(room = Infinity): Shelf & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      if (v.length > room) throw new Error("QuotaExceededError");
      map.set(k, v);
    },
    removeItem: (k) => void map.delete(k),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}
/** The browser's locks; `die` ends the page that holds the newest one. */
function lockTable(): Locks & { die: (page: string) => void } {
  const held = new Set<string>();
  return {
    die: (page) => void held.delete(`shell.unsent.${page}`),
    async request(name, { ifAvailable }, hold) {
      if (held.has(name)) return ifAvailable ? hold(null) : new Promise(() => {});
      held.add(name);
      await hold({});
      held.delete(name);
    },
  };
}
const picture = (chars: number) => ({ name: "a.png", mediaType: "image/png", data: "x".repeat(chars) });
const post = (body: Record<string, unknown>, url = "/api/agents/space/assistant/chat") => ({ id: "id-12345", url, body: JSON.stringify({ requestId: "id-12345", ...body }) });
const left = async (book: UnsentBook) => {
  const all: Record<string, Unsent>[] = [];
  await book.takeOver((talks) => all.push(talks));
  return all;
};

describe("the record", () => {
  test("a page that is gone leaves its messages to the next one, once; one that lives keeps them", async () => {
    const shelf = storage(), locks = lockTable();
    const first = new UnsentBook(() => shelf, locks);
    expect(first.write({ c1: { queue: [{ message: "later", images: [] }], going: [{ turn: { message: "now", images: [picture(5)] }, post: post({ message: "now", images: [picture(5)] }) }] } })).toBe(true);
    const second = new UnsentBook(() => shelf, locks);
    expect(await left(second)).toEqual([]);
    locks.die(first.page);
    expect(await left(second)).toEqual([{ c1: { queue: [{ message: "later", images: [] }], going: [{ turn: { message: "now", images: [picture(5)] }, post: post({ message: "now", images: [picture(5)] }) }] } }]);
    expect(await left(second)).toEqual([]);
    expect(shelf.map.size).toBe(0);
  });

  test("without room the words stay and the pictures are counted; the page knows that something would be lost", async () => {
    const shelf = storage(1_000);
    const book = new UnsentBook(() => shelf, null);
    const image = picture(2_000);
    expect(book.write({ c1: { queue: [{ message: "later", images: [image] }], going: [{ turn: { message: "now", images: [image, image] }, post: post({ message: "now", images: [image, image], model: "m" }) }] } })).toBe(false);
    expect(await left(new UnsentBook(() => shelf, null))).toEqual([{ c1: { queue: [{ message: "later", images: [] }], lostImages: 1, going: [{ turn: { message: "now", images: [] }, post: post({ message: "now", model: "m" }), lostImages: 2 }] } }]);
  });

  test("a topic's first order reads back as it was written; what is no record, or too old, is dropped", async () => {
    const shelf = storage();
    shelf.map.set("shell.unsent.bad", "{");
    new UnsentBook(() => shelf, null, () => 0).write({ c1: { queue: [{ message: "old", images: [] }], going: [] } });
    const order = { id: "o", url: "/api/orders", body: JSON.stringify({ id: "o", text: "begin", topic: 3, image: { mediaType: "image/png", data: "x" } }) };
    new UnsentBook(() => shelf, null).write({ t3: { queue: [], going: [{ turn: { message: "begin", images: [] }, post: order }] } });
    expect(await left(new UnsentBook(() => shelf, null))).toEqual([{ t3: { queue: [], going: [{ turn: { message: "begin", images: [{ name: "", mediaType: "image/png", data: "x" }] }, post: order }] } }]);
    expect(shelf.map.size).toBe(0);
  });
});

type Call = { method: string; path: string; body: Record<string, unknown> };
let calls: Call[] = [];
let answer: (path: string, n: number) => Response = () => Response.json({ ok: true });
const real = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", path: String(input), body: typeof init?.body === "string" ? JSON.parse(init.body) : {} });
    return answer(String(input), calls.length);
  }, { preconnect: real.preconnect });
});
afterEach(() => {
  globalThis.fetch = real;
  keepIn(null);
});
const say = (message: string) => ({ message, images: [] });
const settings = { model: null, permission: "ask" as const, effort: null };
const reach = (id: string) => reachOf({ id, source: "chat", agent: "space/assistant", machine: null, sid: "s1", ref: null });
const began = (run: string, conversation?: string) => new Response("", { headers: { "x-run-id": run, ...(conversation ? { "x-conversation-id": conversation } : {}) } });
const posts = () => calls.filter((c) => c.method === "POST");
const settled = async (key: string) => { while (knownOf(key).going.some((g) => g.kept?.arrived === "looking")) await Bun.sleep(1); };

describe("a page that is gone", () => {
  test("mid-send: the next one asks whether it arrived, sends nothing by itself, and the tap sends the same request", async () => {
    const shelf = storage();
    const dead = new UnsentBook(() => shelf, null);
    keepIn(dead);
    answer = () => { throw new TypeError("Load failed"); };
    void deliver("k1", say("hi"), (send) => startOn(reach("k1"), settings, say("hi"), {}, send)).catch(() => {});
    setQueue("k1", [say("and then")]);
    const id = calls[0]!.body.requestId as string;
    // The page is gone: what it knew is not there any more.
    keepIn(null);
    put("k1", { going: [], queue: [] });
    calls = [];

    answer = () => Response.json({ ok: true, runs: [], sent: null });
    await new UnsentBook(() => shelf, null).takeOver((talks) => restore(talks, () => {}));
    await settled("k1");
    expect(knownOf("k1").going).toMatchObject([{ turn: { message: "hi" }, kept: { arrived: "no" } }]);
    expect(calls).toMatchObject([{ method: "GET", path: `/api/agents/space/assistant/runs?limit=1&sent=${id}` }]);
    // The queue waits as well, whatever ends or changes.
    await drain(reach("k1"), settings, null);
    expect(posts()).toEqual([]);

    answer = () => began("r1", "k1");
    expect(await sendKept("k1", knownOf("k1").going[0]!.id, () => {})).toEqual({ run: "r1", conversation: "k1" });
    expect(posts().map((c) => c.body.requestId)).toEqual([id]);
    expect(knownOf("k1").going).toEqual([]);
    releaseQueue("k1");
    await drain(reach("k1"), settings, null);
    expect(posts().at(-1)!.body.message).toBe("and then");
  });

  test("one that arrived after all is not shown, and the lists are read again", async () => {
    answer = () => Response.json({ ok: true, runs: [], sent: { runId: "r1", conversation: "c" } });
    let read = 0;
    restore({ k2: { queue: [], going: [{ turn: say("hi"), post: post({ message: "hi" }) }] } }, () => read++);
    await settled("k2");
    expect(knownOf("k2").going).toEqual([]);
    expect(read).toBe(1);
  });

  test("nobody can say: a Space or peer from before the ids, and no network, which is asked again", async () => {
    answer = () => Response.json({ ok: true, runs: [] });
    restore({ k3: { queue: [], going: [{ turn: say("hi"), post: post({ message: "hi" }) }] } }, () => {});
    await settled("k3");
    expect(knownOf("k3").going[0]!.kept).toEqual({ arrived: "unknown" });
    answer = (_, n) => { if (n < 4) throw new TypeError("offline"); return Response.json({ ok: true, sent: null }); };
    calls = [];
    restore({ k4: { queue: [], going: [{ turn: say("hi"), post: post({ message: "hi" }) }] } }, () => {}, 1);
    while (knownOf("k4").going[0]!.kept?.arrived !== "no") await Bun.sleep(1);
    expect(calls).toHaveLength(4);
  });

  test("the tap: refused it stays with the reason; words for a turn that is over go as the next one", async () => {
    answer = (p) => (p.includes("sent=") ? Response.json({ ok: true, sent: null }) : Response.json({ ok: false, error: "busy" }, { status: 409 }));
    restore({ k5: { queue: [], going: [{ turn: say("a"), post: post({ message: "a" }) }, { turn: say("b"), post: post({ message: "b" }, "/api/agents/space/assistant/runs/r1/steer") }] } }, () => {});
    await settled("k5");
    const [a, b] = knownOf("k5").going;
    expect(await sendKept("k5", a!.id, () => {})).toBeNull();
    expect(await sendKept("k5", b!.id, () => {})).toBeNull();
    expect(knownOf("k5").going).toMatchObject([{ turn: { message: "a" }, kept: { arrived: "no", error: "busy" } }]);
    expect(knownOf("k5").queue).toEqual([say("b")]);
  });

  test("the tap while nothing answers, taken back: the words are the person's", async () => {
    answer = () => { throw new TypeError("Load failed"); };
    restore({ k6: { queue: [], going: [{ turn: say("a"), post: post({ message: "a" }) }] } }, () => {}, 100_000);
    await settled("k6");
    let words = "";
    const done = sendKept("k6", knownOf("k6").going[0]!.id, (t) => (words = t.message), { waitsMs: [1] });
    while (!knownOf("k6").going[0]!.asking) await Bun.sleep(1);
    knownOf("k6").going[0]!.stop();
    await done;
    expect(words).toBe("a");
    expect(knownOf("k6").going).toEqual([]);
  });

  test("before a conversation had its name, and before the request was made: the start has the words", async () => {
    restore({ "new:r7": { queue: [say("second")], going: [] }, [startKey()]: { queue: [], going: [{ turn: say("first") }] } }, () => {});
    expect(knownOf(startKey()).going.map((g) => [g.turn.message, g.kept?.arrived, g.post])).toEqual([["second", "no", undefined], ["first", "no", undefined]]);
    expect(calls).toEqual([]);
  });
});

describe("words added to a running turn", () => {
  test("they are the conversation's, not the open page's: a reload has them, and sends nothing", async () => {
    const shelf = storage();
    keepIn(new UnsentBook(() => shelf, null));
    setAdded("k7", (now) => [...now, { text: "one more thing", images: [], run: "r1", since: 100 }]);
    expect(knownOf("k7").added).toHaveLength(1);
    keepIn(null);
    put("k7", { added: [] });
    await new UnsentBook(() => shelf, null).takeOver((talks) => restore(talks, () => {}));
    expect(knownOf("k7")).toMatchObject({ added: [{ text: "one more thing", images: [], run: "r1", since: 100 }], going: [], queue: [] });
    expect(posts()).toEqual([]);
  });

  test("their pictures are kept with them, or counted where there is no room; a record from before had none", async () => {
    const picture = { name: "a.png", mediaType: "image/png", data: "AAAA" };
    const back = async (shelf: ReturnType<typeof storage>) => {
      let got: unknown;
      await new UnsentBook(() => shelf, null).takeOver((talks) => void (got = talks.k8?.added));
      return got;
    };
    const small = storage();
    expect(new UnsentBook(() => small, null).write({ k8: { queue: [], going: [], added: [{ text: "see", images: [picture], run: "r1" }] } })).toBe(true);
    expect(await back(small)).toEqual([{ text: "see", images: [picture], run: "r1" }]);
    const full = storage();
    expect(new UnsentBook(() => full, null).write({ k8: { queue: [], going: [], added: [{ text: "see", images: [{ ...picture, data: "A".repeat(DRAFT_IMAGE_CHARS) }], run: "r1" }] } })).toBe(false);
    expect(await back(full)).toEqual([{ text: "see", images: [], run: "r1", lostImages: 1 }]);
    const old = storage();
    old.setItem("shell.unsent.old", JSON.stringify({ at: Date.now(), talks: { k8: { queue: [], going: [], added: [{ text: "see", run: "r1" }] } } }));
    expect(await back(old)).toEqual([{ text: "see", images: [], run: "r1" }]);
  });

  test("they go once a turn tells them, also one that is no longer among the last", () => {
    const turn = (id: number, over: Partial<DevTurn> = {}): DevTurn => ({ id: `turn:${id}`, person: `ask ${id}`, steps: [], end: "done", startedAt: id * 100, endedAt: id * 100 + 50, ...over });
    const a = { text: "one more thing", images: [], run: "r1", since: 200 };
    const later = [turn(3), turn(4), turn(5), turn(6)];
    expect(unreadIn([a], [turn(1), turn(2), ...later])).toEqual([a]);
    expect(unreadIn([a], [turn(1), turn(2, { steps: [{ kind: "steer", id: "s", text: "one more thing " }] }), ...later])).toEqual([]);
    expect(unreadIn([a], [turn(2), turn(3, { person: "one more thing" }), ...later])).toEqual([]);
    // The same words in a turn that was over before.
    expect(unreadIn([a], [turn(1, { person: "one more thing" }), turn(2), ...later])).toEqual([a]);
  });
});

test("a first message says itself to whom it was written", () => {
  expect(rowOf(post({ message: "x" }))).toMatchObject({ source: "chat", agent: "space/assistant", machine: null, ref: null });
  expect(rowOf(post({ message: "x", develop: 4 }, "/api/peers/david/agents/space/developer/chat"))).toMatchObject({ source: "develop", agent: "space/developer", machine: "david", ref: 4 });
  expect(rowOf(post({ message: "x" }, "/api/orders"))).toBeNull();
});
