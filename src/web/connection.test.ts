import { afterEach, beforeEach, expect, test } from "bun:test";
import { Connection, type Trouble, calmly, connection } from "./connection.ts";
import { Gate } from "./gate.ts";
import { failureOf, keepAsking } from "./live-stream.ts";
import { followRun, readRun } from "./run-follow.ts";
import { type Scripted, scripted } from "./testing-net.ts";
import { watchWhileVisible } from "./watch-stream.ts";

let net: Scripted;
beforeEach(() => void (net = scripted()));
afterEach(() => net.restore());

const OWN = "/api/conversations/watch";
const HOME = "/api/peers/home%20mac/agents/a/b";

/** What the line says, with when it changed (ms from the start). */
function line(c: Connection = connection) {
  const from = Date.now();
  const said: [number, Trouble["leg"] | null][] = [];
  const stop = calmly(c, (t) => said.push([Date.now() - from, t?.leg ?? null]));
  return { said, stop };
}

test("which leg is down: the machine when the Space says so or answers itself, the Space, or this device", async () => {
  const c = new Connection(new Gate());
  const own = c.wants(OWN);
  const home = c.wants(HOME);
  expect(c.trouble()).toBeNull();
  // The Space answered for the machine.
  home.down(502);
  expect(c.trouble()).toEqual({ leg: "machine", name: "home mac" });
  // No answer at all: it could be either leg, until the Space is heard since.
  home.leave();
  home.down();
  expect(c.trouble()).toEqual({ leg: "unknown" });
  await net.pass(1_000);
  own.up();
  expect(c.trouble()).toEqual({ leg: "machine", name: "home mac" });
  // The Space's own streams fail too: what is behind it cannot be known.
  own.down();
  expect(c.trouble()).toEqual({ leg: "space" });
  await net.online(false);
  expect(c.trouble()).toEqual({ leg: "device" });
  own.up();
  home.up();
  // A Space on this very device answers without a network.
  expect(c.trouble()).toBeNull();
  await net.online(true);
  // It answers, but not with what was asked.
  own.down(500);
  expect(c.trouble()).toEqual({ leg: "unknown" });
});

test("a name the Space does not know is said at once, until it does", async () => {
  const said: (Trouble | null)[] = [];
  const stop = calmly(connection, (t) => said.push(t));
  const got = keepAsking(OWN, async () => {
    const r = await fetch(OWN);
    if (!r.ok) throw await failureOf(r);
    return r.status;
  });
  await net.pass(0);
  net.last().json({ ok: false, error: 'host "space.example.test" is not one of this space\'s names (SPACE_ALLOWED_HOSTS)' }, 421);
  await net.pass(100);
  expect(said).toEqual([{ leg: "host" }]);
  // Added, and the Space restarted.
  await net.pass(1_000);
  net.last().json({ ok: true });
  expect(await got).toBe(200);
  await net.pass(3_000);
  expect(said.at(-1)).toBeNull();
  stop();
  // A machine behind the Space that says so is another matter.
  const c = new Connection(new Gate());
  c.wants(HOME).down(421);
  expect(c.trouble()).toEqual({ leg: "unknown" });
});

test("trouble is said after five seconds, stays two at least, and goes after one that is well", async () => {
  const c = new Connection(new Gate());
  const own = c.wants(OWN);
  const l = line(c);
  own.down();
  await net.pass(4_000);
  own.up();
  await net.pass(3_000);
  expect(l.said).toEqual([]);

  own.down(); // 7 s
  await net.pass(5_000);
  expect(l.said).toEqual([[12_000, "space"]]);
  own.up();
  await net.pass(5_000);
  expect(l.said).toEqual([[12_000, "space"], [14_000, null]]);

  own.down(); // 17 s
  await net.pass(10_000);
  own.up();
  await net.pass(500);
  own.down(); // a moment that was well takes nothing back
  await net.pass(3_000);
  expect(l.said.slice(2)).toEqual([[22_000, "space"], [27_500, "space"]]);
  own.up();
  await net.pass(1_000);
  expect(l.said.at(-1)).toEqual([31_500, null]);
  l.stop();
});

test("a connection that comes and goes is said too, and what is down is told anew when it changes", async () => {
  const c = new Connection(new Gate());
  const own = c.wants(OWN);
  const l = line(c);
  for (let i = 0; i < 6; i++) {
    own.down();
    await net.pass(750);
    own.up();
    await net.pass(250);
  }
  expect(l.said.map(([, leg]) => leg).slice(0, 1)).toEqual(["space"]);
  own.down();
  await net.online(false);
  own.down();
  expect(l.said.at(-1)![1]).toBe("device");
  l.stop();
});

test("the time a phone was away is not trouble: the count begins as the page is shown", async () => {
  const c = new Connection(new Gate());
  const own = c.wants(OWN);
  const l = line(c);
  await net.hide(true);
  own.down();
  await net.pass(30_000);
  await net.sleep(600_000);
  await net.hide(false);
  await net.pass(4_500);
  expect(l.said).toEqual([]);
  own.up();
  await net.pass(10_000);
  expect(l.said).toEqual([]);

  // The timer ran late without the page having been hidden: it was suspended all the same.
  own.down();
  await net.sleep(600_000);
  await net.pass(5_000);
  expect(l.said).toEqual([]);
  await net.pass(5_000);
  expect(l.said).toHaveLength(1);
  l.stop();
});

test("a machine that went away is named while its run is followed, and the word goes when it is back", async () => {
  const l = line();
  const stop = watchWhileVisible(OWN, { news: () => {}, resync: () => {} });
  net.last().open();
  const seen: unknown[] = [];
  const ctrl = new AbortController();
  void followRun(HOME, "r", (ev) => seen.push(ev), { signal: ctrl.signal }).catch(() => {});
  await net.pass(0);
  net.last().open();
  await net.pass(1_000);
  expect(connection.trouble()).toBeNull();
  net.last().end();
  for (let i = 0; i < 40; i++) {
    const a = net.last();
    if (a.url.includes("/events")) a.json({ ok: false, error: "home mac did not answer" }, 502);
    await net.pass(250);
  }
  expect(l.said).toEqual([[6_000, "machine"]]);
  await net.pass(15_000);
  net.last().open();
  await net.pass(2_000);
  expect(l.said.at(-1)![1]).toBeNull();
  ctrl.abort();
  stop();
  l.stop();
});

test("what is not wanted any more, or refused, is no trouble", async () => {
  const ctrl = new AbortController();
  const read = keepAsking(HOME, () => readRun(HOME, "r"), { signal: ctrl.signal }).catch(() => {});
  await net.pass(0);
  net.last().drop();
  await net.pass(0);
  expect(connection.trouble()).not.toBeNull();
  ctrl.abort();
  await read;
  expect(connection.trouble()).toBeNull();
  const refused = followRun(HOME, "r", () => {}).catch((e: Error) => e.message);
  await net.pass(0);
  net.last().json({ ok: false, error: "not yours" }, 403);
  expect(await refused).toBe("not yours");
  expect(connection.trouble()).toBeNull();
});
