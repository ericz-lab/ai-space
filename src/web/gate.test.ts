import { afterEach, beforeEach, expect, test } from "bun:test";
import { Connection, type Trouble, calmly } from "./connection.ts";
import { Gate, backInPlace, gate as pageGate, gated, signInAgain } from "./gate.ts";
import { Refused, failureOf, keepAsking } from "./live-stream.ts";
import { type Asked, type Scripted, scripted, settle } from "./testing-net.ts";

// An expired sign-in is told from an outage, and nothing goes on asking meanwhile (docs/auth.md#a-sign-in-that-expired).

let net: Scripted;
let gate: Gate;
let page: ReturnType<typeof gated>;
const home = globalThis.location;
beforeEach(() => {
  net = scripted();
  gate = new Gate();
  Object.defineProperty(globalThis, "location", { value: new URL("https://space.example/#/c/7"), configurable: true, writable: true });
  page = gated((input, init) => fetch(input, init), gate);
});
afterEach(() => {
  net.restore();
  Object.defineProperty(globalThis, "location", { value: home, configurable: true, writable: true });
});

/** What a browser makes of a redirect it was told not to follow. */
const redirected = (a: Asked) => a.reply(Object.defineProperty(new Response(null), "type", { value: "opaqueredirect" }));
const looks = () => net.asked.filter((a) => a.url === "/api/auth/session").length;
const failed = (p: Promise<unknown>) => p.then(() => "came", (e: Error) => e.name);

test("a failed request asks who is in the way: a layer's redirect shuts the page's gate, and nothing goes out until it opens", async () => {
  const c = new Connection(gate);
  const said: (Trouble["leg"] | null)[] = [];
  const stop = calmly(c, (t) => said.push(t?.leg ?? null));
  let back = 0;
  c.onBack(() => back++);
  const wanted = c.wants("/api/conversations");

  const first = failed(page("/api/conversations"));
  await settle();
  net.last().drop();
  expect(await first).toBe("TypeError");
  wanted.down();
  redirected(net.last());
  await settle();
  // At once: it does not pass by itself.
  expect([gate.shut, said]).toEqual(["page", ["signin"]]);

  // A minute of everything that goes on asking is one look, and no request.
  const before = net.asked.length;
  for (let i = 0; i < 60; i++) {
    const p = failed(page("/api/conversations"));
    await settle();
    if (net.last().url === "/api/auth/session") redirected(net.last());
    expect(await p).toBe("TypeError");
    await net.pass(1_000);
  }
  expect(net.asked.length - before).toBe(1);

  // Signed in in another tab: the next request finds the gate open, and goes.
  gate.shown();
  const p = page("/api/conversations");
  await settle();
  net.last().json({ ok: true, mode: "external" });
  await settle();
  expect(net.last().url).toBe("/api/conversations");
  net.last().json({ ok: true });
  expect((await p).status).toBe(200);
  expect([gate.shut, back]).toEqual([null, 1]);
  await net.pass(3_000);
  expect(said).toEqual(["signin", null]);
  stop();
});

test("an outage is no expired sign-in: nobody answers the look, or a tunnel's page does", async () => {
  for (const answer of [(a: Asked) => a.drop(), (a: Asked) => a.reply(new Response("bad gateway", { status: 530 }))]) {
    const p = failed(page("/api/apps"));
    await settle();
    net.last().drop();
    await p;
    answer(net.last());
    await settle();
    expect(gate.shut).toBeNull();
    // Failures come in bursts; one look is enough for them.
    const n = looks();
    const again = failed(page("/api/apps"));
    await settle();
    net.last().drop();
    await again;
    expect(looks()).toBe(n);
    await net.pass(5_000);
  }
  // Its network went while it was shut: that is an outage again, for the line to say.
  void gate.look(true);
  redirected(net.last());
  await settle();
  void gate.look(true);
  net.last().drop();
  await settle();
  expect(gate.shut).toBeNull();
});

test("the Space's own 401 opens its card, and is known before the answer is read; a peer's 401 is not ours", async () => {
  const refused = { ok: false, error: "sign-in required", auth: "signed-out" };
  let done = false;
  const own = page("/api/apps").then((r) => ((done = true), r));
  await settle();
  net.last().json(refused, 401);
  await settle();
  expect(done).toBe(false);
  net.last().json({ ok: true, mode: "builtin", initialized: true, signedIn: false });
  expect((await own).status).toBe(401);
  expect(gate.shut).toBe("card");
  // The card says it; the line does not say it a second time.
  expect(new Connection(gate).trouble()).toBeNull();
  // The card's own request goes through.
  void page("/api/auth/login", { method: "POST" });
  await settle();
  expect(net.last().url).toBe("/api/auth/login");

  // A look that was under way as the person signed in knows nothing of it.
  void gate.look(true);
  const late = net.last();
  gate.opened();
  late.json({ ok: true, mode: "builtin", signedIn: false });
  await settle();
  expect(gate.shut).toBeNull();

  const peers = page("/api/peers/home/apps");
  await settle();
  net.last().json(refused, 401);
  await settle();
  net.last().json({ ok: true, mode: "builtin", signedIn: true });
  await peers;
  expect(gate.shut).toBeNull();
});

test("what the page follows waits for the sign-in, and goes on at once after it", async () => {
  const asks = gated((input, init) => fetch(input, init), pageGate);
  const got = keepAsking("/api/x", async () => {
    const r = await asks("/api/x");
    if (!r.ok) throw await failureOf(r);
    return r.json();
  });
  await settle();
  net.last().json({ ok: false, error: "sign-in required", auth: "signed-out" }, 401);
  await settle();
  net.last().json({ ok: true, mode: "builtin", signedIn: false });
  await net.pass(20_000);
  const n = net.asked.length;
  await net.pass(3_000);
  pageGate.opened();
  await settle();
  expect([net.asked.length > n, net.last().url]).toEqual([true, "/api/x"]);
  net.last().json({ ok: true });
  expect(await got).toEqual({ ok: true });
  // Without that, a 401 is a refusal as before.
  expect(await failureOf(Response.json({ error: "no" }, { status: 401 }))).toBeInstanceOf(Refused);
});

test("the page comes back to its place, which the login was never told", () => {
  const kept = new Map<string, string>();
  const at = { hash: "#/c/7", pathname: "/", search: "?x=1", reload: () => (at.hash = "") };
  const went: string[] = [];
  const saved = ["location", "sessionStorage", "history"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  const put = (k: string, value: unknown) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  put("location", at);
  put("sessionStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
  put("history", { state: null, replaceState: (_s: unknown, _t: string, url: string) => went.push(url) });
  try {
    signInAgain();
    backInPlace();
    // Once: the next load stays where it is.
    backInPlace();
    expect(went).toEqual(["/?x=1#/c/7"]);
    // The browser carried it over the redirects itself.
    at.hash = "#/c/8";
    at.reload = () => "";
    signInAgain();
    backInPlace();
    expect([went.length, kept.size]).toEqual([1, 0]);
  } finally {
    for (const [k, d] of saved) if (d) Object.defineProperty(globalThis, k, d);
      else Reflect.deleteProperty(globalThis, k);
  }
});
