import { describe, expect, test } from "bun:test";
import { directHost } from "../renderer/panel/direct-host.ts";
import { ANSWER_TTL_MS, DirectCheck, type DirectCheckOptions, isLoopbackAddress, MAX_TARGETS, parseTarget } from "./direct.ts";

const URL_A = "https://notes.lan.example.com:8443/app?x=1";

/** A world of names and answers: `dns` per hostname, `answer` per origin; every fetch is recorded. */
function world(o: { dns?: Record<string, string[]>; answer?: (url: string) => Response | Promise<Response>; now?: () => number } = {}) {
  const fetched: { url: string; init: RequestInit }[] = [];
  const logs: string[] = [];
  const opts: DirectCheckOptions = {
    lookup: async (host) => {
      const a = o.dns?.[host];
      if (!a) throw new Error(`ENOTFOUND ${host}`);
      return a;
    },
    fetch: async (url, init) => {
      fetched.push({ url, init });
      return o.answer ? o.answer(url) : Response.json({ ok: true, spaceId: "m" });
    },
    log: (l) => logs.push(l),
    timeoutMs: 200,
    ...(o.now ? { now: o.now } : {}),
  };
  return { check: new DirectCheck(opts), fetched, logs };
}

const LOOP = { "notes.lan.example.com": ["127.0.0.1"] };

describe("the loopback rule", () => {
  test("127.0.0.0/8 and ::1 only", () => {
    for (const a of ["127.0.0.1", "127.1.2.3", "::1", "0:0:0:0:0:0:0:1"]) expect([a, isLoopbackAddress(a)]).toEqual([a, true]);
    for (const a of ["203.0.113.5", "10.0.0.1", "0.0.0.0", "::", "::ffff:203.0.113.5", "127.0.0.256", "fe80::1", "128.0.0.1"]) expect([a, isLoopbackAddress(a)]).toEqual([a, false]);
  });
  test("a name resolving to loopback is confirmed when the answer carries the Space's id", async () => {
    const w = world({ dns: LOOP });
    expect(await w.check.confirm("c1", [{ space: "m", url: URL_A }])).toEqual(["m"]);
    expect(w.fetched).toHaveLength(1);
    expect(w.fetched[0]!.url).toBe("https://notes.lan.example.com:8443/_space/direct");
    expect(w.fetched[0]!.init).toMatchObject({ method: "GET", redirect: "manual", credentials: "omit" });
    expect(w.check.sites("c1")).toEqual([{ domain: "lan.example.com", port: 8443 }]);
  });
  test("a name resolving to a public address, or to mixed addresses, is never fetched", async () => {
    for (const dns of [["203.0.113.7"], ["127.0.0.1", "203.0.113.7"], ["::1", "2001:db8::1"], []]) {
      const w = world({ dns: { "notes.lan.example.com": dns } });
      expect(await w.check.confirm("c1", [{ space: "m", url: URL_A }])).toEqual([]);
      expect(w.fetched).toHaveLength(0);
      expect(w.logs.join("\n")).toContain("not confirmed");
      expect(w.check.sites("c1")).toEqual([]);
    }
  });
  test("a name that does not resolve is not confirmed", async () => {
    const w = world({});
    expect(await w.check.confirm("c1", [{ space: "m", url: URL_A }])).toEqual([]);
  });
});

describe("the answer", () => {
  test("another Space's id, a non-200, a redirect, a non-JSON or too large a body: not confirmed", async () => {
    const answers = [
      () => Response.json({ ok: true, spaceId: "other" }),
      () => Response.json({ ok: true }),
      () => new Response("no", { status: 404 }),
      () => new Response(null, { status: 302, headers: { location: "https://notes.lan.example.com:8443/elsewhere" } }),
      () => new Response("not json"),
      () => new Response(JSON.stringify({ spaceId: "m", pad: "x".repeat(10_000) })),
    ];
    for (const answer of answers) {
      const w = world({ dns: LOOP, answer });
      expect(await w.check.confirm("c1", [{ space: "m", url: URL_A }])).toEqual([]);
    }
  });
  test("an answer that never comes times out", async () => {
    const w = world({ dns: LOOP, answer: () => new Promise<Response>(() => {}) });
    expect(await w.check.confirm("c1", [{ space: "m", url: URL_A }])).toEqual([]);
    expect(w.logs.join("\n")).toContain("timed out");
  });
});

describe("the targets", () => {
  test("only https urls with a name of three labels, no credentials, and a short Space id", () => {
    expect(parseTarget({ space: "m", url: URL_A })).not.toBeNull();
    for (const t of [
      { space: "m", url: "http://notes.lan.example.com:8443/" },
      { space: "m", url: "https://127.0.0.1:8443/" },
      { space: "m", url: "https://[::1]:8443/" },
      { space: "m", url: "https://example.com/" },
      { space: "m", url: "https://u:p@notes.lan.example.com/" },
      { space: "m", url: "not a url" },
      { space: "", url: URL_A },
      { space: "x".repeat(200), url: URL_A },
      { space: 3, url: URL_A },
      null,
      "https://notes.lan.example.com/",
    ])
      expect([t, parseTarget(t)]).toEqual([t, null]);
  });
  test("at most 16 targets are looked at; a malformed list confirms nothing", async () => {
    const dns: Record<string, string[]> = {};
    const targets = Array.from({ length: 20 }, (_, i) => {
      dns[`a${i}.lan.example.com`] = ["127.0.0.1"];
      return { space: `s${i}`, url: `https://a${i}.lan.example.com:8443/` };
    });
    const w = world({ dns, answer: (url) => Response.json({ spaceId: `s${/a(\d+)\./.exec(url)![1]}` }) });
    expect(await w.check.confirm("c1", targets)).toHaveLength(MAX_TARGETS);
    expect(w.fetched).toHaveLength(MAX_TARGETS);
    expect(await w.check.confirm("c1", "nope")).toEqual([]);
  });
  test("a port-less url is the site on 443", async () => {
    const w = world({ dns: LOOP });
    await w.check.confirm("c1", [{ space: "m", url: "https://notes.lan.example.com/" }]);
    expect(w.check.sites("c1")).toEqual([{ domain: "lan.example.com", port: 443 }]);
  });
});

describe("the cache", () => {
  test("an answer holds five minutes per connection, Space and origin", async () => {
    let now = 1_000_000;
    const w = world({ dns: LOOP, now: () => now });
    await w.check.confirm("c1", [{ space: "m", url: URL_A }]);
    await w.check.confirm("c1", [{ space: "m", url: "https://notes.lan.example.com:8443/other" }]);
    expect(w.fetched).toHaveLength(1);
    // Another connection, or another Space id, asks again.
    await w.check.confirm("c2", [{ space: "m", url: URL_A }]);
    await w.check.confirm("c1", [{ space: "n", url: URL_A }]);
    expect(w.fetched).toHaveLength(3);
    now += ANSWER_TTL_MS + 1;
    await w.check.confirm("c1", [{ space: "m", url: URL_A }]);
    expect(w.fetched).toHaveLength(4);
  });
  test("a later failure drops the site; removing the connection forgets everything", async () => {
    let now = 0;
    let ok = true;
    const w = world({ dns: LOOP, now: () => now, answer: () => (ok ? Response.json({ spaceId: "m" }) : new Response("", { status: 502 })) });
    await w.check.confirm("c1", [{ space: "m", url: URL_A }]);
    expect(w.check.sites("C1")).toHaveLength(1);
    ok = false;
    now += ANSWER_TTL_MS + 1;
    expect(await w.check.confirm("c1", [{ space: "m", url: URL_A }])).toEqual([]);
    expect(w.check.sites("c1")).toEqual([]);
    ok = true;
    now += ANSWER_TTL_MS + 1;
    await w.check.confirm("c1", [{ space: "m", url: URL_A }]);
    w.check.forget("c1");
    expect(w.check.sites("c1")).toEqual([]);
    await w.check.confirm("c1", [{ space: "m", url: URL_A }]);
    expect(w.fetched).toHaveLength(4);
  });
});

describe("the panel host", () => {
  test("forwards the targets and keeps the answer to a list of ids; a refusal is none", async () => {
    const calls: unknown[][] = [];
    const host = directHost({ invoke: (async (...a: unknown[]) => (calls.push(a), ["m", 3, "n"])) as never });
    expect(await host.confirm([{ space: "m", url: URL_A }])).toEqual(["m", "n"]);
    expect(calls).toEqual([["direct.confirm", [{ space: "m", url: URL_A }]]]);
    const refused = directHost({ invoke: (async () => Promise.reject(new Error("not allowed"))) as never });
    expect(await refused.confirm([{ space: "m", url: URL_A }])).toEqual([]);
    expect(await host.confirm([])).toEqual([]);
  });
});
