/** What a paired Space's requests and pages do on a network that loses connections without a word (docs/remote.md#a-phones-network). */
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { NetworkInterfaceInfo } from "node:os";
import { Again, networksOf, watchNetworks } from "./network-watch.ts";
import { PageLoad } from "./page-load.ts";
import type { ProxyFetch } from "./proxy.ts";
import { SpaceClient } from "./space-client.ts";
import { answerBody, SteadyFetch, WriteLanes } from "./steady-fetch.ts";

const hang = (signal?: AbortSignal | null) => new Promise<Response>((_, no) => signal?.addEventListener("abort", () => no(signal.reason), { once: true }));

function bench(dead: number, o: { on?: boolean; endsMs?: number[] } = {}) {
  const log: string[] = [];
  let lost = 0;
  const fetch: ProxyFetch = async (_url, init) => {
    log.push(init.method ?? "GET");
    return dead-- > 0 ? hang(init.signal) : new Response("here");
  };
  const s = new SteadyFetch({ fetch, write: async (u, init) => (log.push("own"), fetch(u, init)), on: () => o.on ?? true, renew: async () => void log.push("new"), onLost: () => lost++, endsMs: o.endsMs ?? [10, 10] });
  return { s, log, lost: () => lost };
}

describe("the pools of the writes", () => {
  /** Sends a write whose answer has the body `res` streams; the pool it went out on. */
  function lanes() {
    const l = new WriteLanes((n) => n);
    const send = async (res?: EventEmitter) => {
      let pool = -1;
      const r = await l.send(async (p, ended) => ((pool = p), new Response(res ? answerBody(res, () => {}, ended) : null)));
      return { pool, r };
    };
    return { l, send };
  }

  test("an answer still arriving keeps its pool to itself; one with no body, or that failed, frees it at once", async () => {
    const { l, send } = lanes();
    const chat = new EventEmitter();
    const { pool, r } = await send(chat);
    expect(pool).toBe(0);
    expect((await send()).pool).toBe(1);
    await expect(l.send(async () => Promise.reject(new Error("gone")))).rejects.toThrow("gone");
    expect((await send()).pool).toBe(1);
    chat.emit("data", Buffer.from("hello"));
    chat.emit("end");
    expect(await r.text()).toBe("hello");
    expect((await send()).pool).toBe(0);
  });

  test("a body that fails, is let go, or ends with nobody reading it frees the pool, once", async () => {
    const { send } = lanes();
    for (const end of [(b: EventEmitter) => b.emit("end"), (b: EventEmitter) => b.emit("aborted"), (b: EventEmitter) => b.emit("error", new Error("lost")), (_: EventEmitter, r: Response) => r.body?.cancel()]) {
      const body = new EventEmitter();
      const first = await send(body);
      expect(first.pool).toBe(0);
      end(body, first.r);
      const next = await send(new EventEmitter());
      expect(next.pool).toBe(0);
      // A late second end of the first is not the next one's.
      body.emit("aborted");
      const other = await send();
      expect(other.pool).toBe(1);
      await next.r.body?.cancel();
    }
  });
});

describe("a request to a paired Space", () => {
  test("a GET without an answer is asked again over a new connection", async () => {
    const b = bench(2);
    expect(await (await b.s.fetch("u", {})).text()).toBe("here");
    expect(b.log).toEqual(["GET", "new", "GET", "new", "GET"]);
    expect(b.lost()).toBe(1);
  });

  test("a write goes out once, by its own way, answered or not", async () => {
    const b = bench(1);
    const stop = new AbortController();
    const sent = b.s.fetch("u", { method: "POST", signal: stop.signal });
    await Bun.sleep(40);
    // Neither a late answer nor a new network sends it again.
    b.s.again();
    await Bun.sleep(5);
    expect(b.log).toEqual(["own", "POST"]);
    stop.abort(new Error("given up"));
    expect(sent).rejects.toThrow("given up");
  });

  test("a new network asks at once for what waits", async () => {
    const b = bench(1, { endsMs: [60_000] });
    const got = b.s.fetch("u", {});
    await Bun.sleep(1);
    b.s.again();
    expect((await got).status).toBe(200);
    expect(b.log).toEqual(["GET", "new", "GET"]);
  });

  test("those that wait together are asked again after one renewal", async () => {
    const b = bench(3, { endsMs: [10, 60_000] });
    await Promise.all([1, 2, 3].map(() => b.s.fetch("u", {})));
    expect(b.log).toEqual(["GET", "GET", "GET", "new", "GET", "GET", "GET"]);
  });

  test("the caller's own end is one, and so is an error", async () => {
    const b = bench(9);
    const stop = new AbortController();
    const got = b.s.fetch("u", { signal: stop.signal });
    stop.abort(new Error("left"));
    expect(got).rejects.toThrow("left");
    let n = 0;
    const s = new SteadyFetch({ fetch: async () => (n++, Promise.reject(new Error("refused"))), write: async () => new Response(), on: () => true, renew: async () => {} });
    expect(s.fetch("u", {})).rejects.toThrow("refused");
    expect(n).toBe(1);
  });

  test("another Space's requests are left as they are", async () => {
    const b = bench(0, { on: false });
    await b.s.fetch("u", { method: "POST" });
    expect(b.log).toEqual(["POST"]);
  });
});

test("an answer cut off half way is none for what is read, and still one for what was written", async () => {
  const cut = async () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"ok":'));
          c.error(new Error("cut"));
        },
      }),
    );
  const client = new SpaceClient("https://a.example/", cut);
  expect(client.answer("GET", "/api/x")).rejects.toMatchObject({ kind: "network" });
  expect(await client.answer("POST", "/api/x")).toMatchObject({ status: 200 });
});

describe("a page the client loads", () => {
  const page = () => {
    const log: string[] = [];
    const p = new PageLoad({ load: (u) => log.push(u), stop: () => log.push("stop"), renew: async () => void log.push("new"), failed: () => log.push("failed") }, [10, 10], [10]);
    return { p, log };
  };
  test("is loaded again over a new connection, and given up after a few", async () => {
    const { p, log } = page();
    p.start("a");
    await Bun.sleep(60);
    expect(log).toEqual(["a", "stop", "new", "a", "stop", "failed"]);
  });
  test("one that came, but not its scripts, is loaded once more; one that is there is left alone", async () => {
    const { p, log } = page();
    p.start("a");
    p.came();
    await Bun.sleep(15);
    p.came();
    await Bun.sleep(30);
    expect(log).toEqual(["a", "stop", "new", "a"]);
    p.over();
    p.retry();
    p.came();
    await Bun.sleep(30);
    expect(log).toHaveLength(4);
  });
  test("a new network begins it again at once", async () => {
    const { p, log } = page();
    p.start("a");
    p.retry();
    await Bun.sleep(1);
    expect(log).toEqual(["a", "stop", "new", "a"]);
    p.over();
  });
});

describe("the networks this computer is on", () => {
  const at = (address: string, internal = false): NetworkInterfaceInfo => {
    const rest = { address, netmask: "", mac: "", internal, cidr: null };
    return address.includes(":") ? { ...rest, family: "IPv6", scopeid: 0 } : { ...rest, family: "IPv4" };
  };
  test("this computer itself, link-local and private IPv6 addresses and an IPv6 address's own part do not count", () => {
    const home = networksOf({ lo0: [at("127.0.0.1", true)], en0: [at("192.168.1.5"), at("fe80::1"), at("2001:db8:1:2:aa:bb:cc:dd")], awdl0: [at("169.254.3.4")], utun9: [at("fd4d:d904:e3fe::1")] });
    expect(home).toBe("en0 192.168.1.5\nen0 2001:db8:1:2");
    expect(networksOf({ en0: [at("2001:db8:1:2:11:22:33:44"), at("192.168.1.5")] })).toBe(home);
  });
  test("another one is told, none is not", async () => {
    let now: NodeJS.Dict<NetworkInterfaceInfo[]> = { en0: [at("192.168.1.5")] };
    let told = 0;
    const stop = watchNetworks(() => now, () => told++, 2);
    now = {};
    await Bun.sleep(12);
    expect(told).toBe(0);
    now = { en0: [at("10.0.0.7")] };
    await Bun.sleep(12);
    stop();
    expect(told).toBe(1);
  });
});

test("a Space out of reach is asked after 2, 4, 8, 16 and then every 30 seconds, and from the start the next time", () => {
  const a = new Again();
  const run = (from: number, to: number) => {
    const out: number[] = [];
    for (let s = from; s <= to; s++) if (a.due("x", true, s * 1000)) out.push(s - from);
    return out;
  };
  expect(run(0, 100)).toEqual([2, 6, 14, 30, 60, 90]);
  expect(a.due("x", false, 101_000)).toBe(false);
  expect(run(200, 206)).toEqual([2, 6]);
});
