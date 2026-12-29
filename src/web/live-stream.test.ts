import { afterEach, beforeEach, expect, test } from "bun:test";
import { backoff, fetchWhole, keepAsking } from "./live-stream.ts";
import { followRun, readRun } from "./run-follow.ts";
import { type Scripted, scripted } from "./testing-net.ts";
import { watchWhileVisible } from "./watch-stream.ts";

let net: Scripted;
beforeEach(() => void (net = scripted()));
const open = new Set<AbortController>();
afterEach(() => {
  // One left open would be woken by the next test's streams.
  for (const ctrl of open) ctrl.abort();
  open.clear();
  net.restore();
});

const event = (seq: number, type = "a") => `id: ${seq}\ndata: ${JSON.stringify({ type, seq })}\n\n`;
const DONE = 'data: {"type":"done"}\n\n';
const BEAT = ": keepalive\n\n";

/** Lets time pass until there were `n` requests, `within` at most: a try is answered as it is made. */
async function untilAsked(asked: () => unknown[], n: number, within = 20_000) {
  for (let t = 0; t < within && asked().length < n; t += 500) await net.pass(500);
  expect(asked()).toHaveLength(n);
}

/** A followed run, with what came of it. */
function follow(o: Parameters<typeof followRun>[3] = {}, runId: string | null = "r1") {
  const seen: unknown[] = [];
  const ctrl = new AbortController();
  open.add(ctrl);
  const f = { seen, ctrl, retries: 0, end: undefined as unknown };
  followRun("/api/agents/a/b", runId, (ev) => seen.push(ev.seq ?? ev.type), { signal: ctrl.signal, onRetry: () => f.retries++, ...o }).then((id) => (f.end = id), (e) => (f.end = e));
  return f;
}

test("a stream that beats is left alone; one that says nothing for 45 s is reopened after its last seq", async () => {
  const f = follow();
  await net.pass(0);
  net.last().open(event(1) + event(2));
  for (let i = 0; i < 6; i++) {
    await net.pass(20_000);
    net.last().say(BEAT);
  }
  expect(net.asked).toHaveLength(1);
  await net.pass(44_000);
  expect(net.asked).toHaveLength(1);
  await untilAsked(() => net.asked, 2, 3_000);
  expect(net.asked[0]!.gone).toBe(true);
  expect(net.last().url).toBe("/api/agents/a/b/runs/r1/events?after=2");
  net.last().open(event(3) + DONE);
  await net.pass(0);
  expect(f.seen).toEqual([1, 2, 3, "done"]);
  expect(f.end).toBe("r1");
});

test("a request that is never answered is given up like a silent stream, but not the one that sends a message", async () => {
  follow();
  await net.pass(29_000);
  expect(net.asked).toHaveLength(1);
  await net.pass(1_500);
  expect(net.asked).toHaveLength(2);

  const sent = follow({ start: (signal) => fetch("/chat", { method: "POST", signal }) }, null);
  await net.pass(0);
  const post = net.last();
  await net.pass(120_000);
  expect([post.method, post.gone, sent.end]).toEqual(["POST", false, undefined]);
});

test("time asleep is not silence: a stream that lives is kept, one that does not is reopened within seconds", async () => {
  const f = follow();
  await net.pass(0);
  net.last().open(event(1));
  await net.pass(1_000);
  // iOS holds the page for ten minutes; the beats of that time are there when it wakes.
  await net.hide(true);
  await net.sleep(600_000);
  await net.hide(false);
  net.last().say(BEAT);
  await net.pass(30_000);
  expect(net.asked).toHaveLength(1);
  net.last().say(BEAT);
  await net.pass(0);
  // The timer, late, is the first to run: it asks as well before it judges.
  await net.sleep(600_000);
  await net.pass(44_500);
  expect(net.asked).toHaveLength(1);
  await net.pass(1_000);
  net.last().say(BEAT);
  await net.pass(20_000);
  expect(net.asked).toHaveLength(1);
  // Dead by the time it wakes.
  net.last().say(BEAT);
  await net.pass(0);
  await net.hide(true);
  await net.sleep(600_000);
  await net.hide(false);
  await untilAsked(() => net.asked, 2, 3_000);
  expect(net.last().url).toEndWith("?after=1");
  expect(f.seen).toEqual([1]);
});

test("shown again within a beat, the stream has until its next beat, not 45 s", async () => {
  follow();
  await net.pass(0);
  net.last().open(event(1));
  await net.pass(10_000);
  await net.hide(true);
  await net.hide(false);
  await net.pass(15_000);
  expect(net.asked).toHaveLength(1);
  await untilAsked(() => net.asked, 2, 3_000);
});

test("a network that changed is asked at once whether the stream came through it", async () => {
  follow();
  await net.pass(0);
  net.last().open(event(1));
  await net.pass(1_000);
  await net.online(true);
  await net.pass(1_000);
  net.last().say(BEAT);
  await net.pass(5_000);
  expect(net.asked).toHaveLength(1);
  await net.online(true);
  await untilAsked(() => net.asked, 2, 3_000);
});

test("leaving ends the request at once", async () => {
  const f = follow();
  await net.pass(0);
  net.last().open(event(1));
  await net.pass(0);
  f.ctrl.abort();
  await net.pass(60_000);
  expect((f.end as Error).name).toBe("AbortError");
  expect(net.asked.map((a) => a.gone)).toEqual([true]);
});

// ------------------------------------------------------------------ having it again

/** Every request from now on fails like this. */
async function failing(ms: number, how: (a: (typeof net.asked)[number]) => void) {
  let at = net.asked.length;
  for (let left = ms; left > 0; left -= 500) {
    for (; at < net.asked.length; at++) how(net.asked[at]!);
    await net.pass(500);
  }
  for (; at < net.asked.length; at++) how(net.asked[at]!);
  await net.pass(0);
}

test("the waits double to 15 s, 60 s while nobody looks, each up to half shorter by chance", () => {
  const most = (n: number, hidden = false) => backoff(n, hidden, () => 0);
  expect([1, 2, 3, 4, 5, 6, 7, 50].map((n) => most(n))).toEqual([500, 1000, 2000, 4000, 8000, 15_000, 15_000, 15_000]);
  expect([6, 8, 50].map((n) => most(n, true))).toEqual([16_000, 60_000, 60_000]);
  expect(backoff(3, false, () => 1)).toBe(1000);
});

test("ten minutes without a network: it is asked for again every 15 s at most, and goes on after the last seq", async () => {
  const f = follow();
  await net.pass(0);
  net.last().open(event(1));
  await net.pass(0);
  net.last().drop();
  await failing(600_000, (a) => a.drop());
  expect(f.end).toBeUndefined();
  // Not a storm either.
  expect(net.asked.length).toBeGreaterThan(40);
  expect(net.asked.length).toBeLessThan(100);
  await net.pass(15_500);
  net.last().open(event(2) + DONE);
  await net.pass(0);
  expect(f.seen).toEqual([1, 2, "done"]);
  expect(net.last().url).toEndWith("?after=1");
});

test("a tunnel that is down (530, 52x), a Server that fails and one that is too busy are away, not an end", async () => {
  const f = follow();
  for (const [i, status] of [530, 522, 502, 500, 503, 429, 408].entries()) {
    await untilAsked(() => net.asked, i + 1);
    net.last().reply(new Response("<html>error</html>", { status }));
  }
  await untilAsked(() => net.asked, 8);
  expect(f.end).toBeUndefined();
  net.last().json({ ok: false, error: "unknown run" }, 404);
  await net.pass(60_000);
  expect((f.end as Error).message).toBe("unknown run");
  expect(net.asked).toHaveLength(8);
});

test("the network is back, the page is shown again or taken from the cache: asked at once, not after the wait", async () => {
  follow();
  for (const wake of [() => net.online(true), () => net.pageshow(), () => net.hide(false)]) {
    await failing(120_000, (a) => a.drop());
    const before = net.asked.length;
    await wake();
    await net.pass(0);
    expect(net.asked.length).toBe(before + 1);
    // The first try after it often comes too soon: the next one is not far.
    net.last().drop();
    await net.pass(750);
    expect(net.asked.length).toBe(before + 2);
  }
});

test("opened again on a connection that died with the old network, a stream is given up soon, then later each time", async () => {
  const f = follow();
  const at: number[] = [];
  const watch = async (ms: number) => {
    for (let t = 0; t < ms; t += 250) {
      await net.pass(250);
      if (at.length < net.asked.length) at.push(Date.now());
    }
  };
  await watch(250);
  net.last().open(event(1));
  await watch(250);
  await net.online(true);
  await watch(95_000);
  expect(at.slice(2).map((t, i) => (t - at[i + 1]!) / 1000)).toEqual([1, 2, 4, 8, 16, 30, 30]);
  // Answered after 4 s on a slow line, it is as patient with the next quiet as ever, and with the try after it as that line needs.
  await watch(1_000);
  const opened = Date.now();
  net.last().open(event(2));
  await watch(50_000);
  expect(at.slice(9).map((t) => (t - opened) / 1000)).toEqual([45, 49]);
  expect(net.last().url).toContain("after=2");
  f.ctrl.abort();
});

test("one stream that is back brings the others back: a request lost with the old network is sent again, a quiet stream is left alone", async () => {
  const ctrl = new AbortController();
  open.add(ctrl);
  const at = (base: string) => net.asked.filter((a) => a.url.startsWith(base));
  for (const base of ["/lost", "/quiet", "/back"]) void followRun(base, "r", () => {}, { signal: ctrl.signal }).catch(() => {});
  at("/quiet")[0]!.open();
  at("/back")[0]!.drop();
  await net.pass(500);
  expect(at("/back")).toHaveLength(2);
  // Its first answer after a failure, with something new: the next failure is a first one again.
  at("/back")[1]!.open(event(1));
  await net.pass(3_000);
  expect(at("/lost")).toHaveLength(1);
  await net.pass(1_500);
  expect(at("/lost")).toHaveLength(2);
  // One that waits for its next try does not wait on.
  for (let i = 1; i < 6; i++) {
    at("/lost")[i]!.drop();
    if (i < 5) await untilAsked(() => at("/lost"), i + 2);
    at("/quiet")[0]!.say(BEAT);
  }
  const tried = at("/lost").length;
  at("/back").at(-1)!.drop();
  await net.pass(500);
  at("/back").at(-1)!.open();
  await net.pass(0);
  expect(at("/lost")).toHaveLength(tried + 1);
  expect(at("/quiet")).toHaveLength(1);
  expect(at("/quiet")[0]!.gone).toBe(false);
  ctrl.abort();
});

test("one stream that fell silent and is back has the others looked at: one overdue is opened again, not after its own 45 s", async () => {
  const ctrl = new AbortController();
  open.add(ctrl);
  const at = (base: string) => net.asked.filter((a) => a.url.startsWith(base));
  for (const base of ["/list", "/answer"]) void followRun(base, "r", () => {}, { signal: ctrl.signal }).catch(() => {});
  at("/list")[0]!.open();
  await net.pass(0);
  await net.pass(17_000);
  at("/answer")[0]!.open(event(1));
  // Both die without a word.
  await net.pass(28_500);
  expect(at("/list")).toHaveLength(2);
  expect(at("/answer")).toHaveLength(1);
  at("/list")[1]!.open();
  await net.pass(2_500);
  expect(at("/answer")).toHaveLength(2);
  expect(at("/answer")[1]!.url).toContain("after=1");
  ctrl.abort();
});

test("leaving while it waits ends it, and nothing more is asked", async () => {
  const f = follow();
  await net.pass(0);
  net.last().drop();
  await net.pass(0);
  f.ctrl.abort();
  await net.pass(60_000);
  expect((f.end as Error).name).toBe("AbortError");
  expect(net.asked).toHaveLength(1);
});

test("a watch stream that got one bad answer comes back by itself; one the Space refuses waits until the page is shown", async () => {
  const resyncs: number[] = [];
  const stop = watchWhileVisible("/api/conversations/watch", { news: () => {}, resync: (s) => resyncs.push(s) });
  net.last().open();
  await net.pass(20_000);
  net.last().end();
  await net.pass(1_000);
  net.last().reply(new Response("<html>", { status: 530 }));
  await net.pass(1_000);
  expect(net.asked).toHaveLength(3);
  net.last().open();
  await net.pass(0);
  expect(resyncs).toHaveLength(1);
  await net.pass(15_000);
  net.last().end();
  await net.pass(1_000);
  net.last().reply(new Response("no", { status: 403 }));
  await net.pass(120_000);
  expect(net.asked).toHaveLength(4);
  await net.hide(true);
  await net.pass(6_000);
  await net.hide(false);
  expect(net.asked).toHaveLength(5);
  stop();
});

test("a read of the run before it is followed is asked again too, and an unknown run is an answer", async () => {
  let got: unknown;
  let down = 0;
  void keepAsking("/b", () => readRun("/b", "r"), { onDown: () => down++ }).then((r) => (got = r));
  await net.pass(0);
  net.last().json({ ok: false, error: "box did not answer" }, 502);
  await net.pass(500);
  net.last().drop();
  await net.pass(1_000);
  expect([net.asked.length, down, got]).toEqual([3, 2, undefined]);
  net.last().json({ ok: false, error: "unknown run" }, 404);
  await net.pass(0);
  expect(got).toBeNull();
});

test("a whole read is given up when no answer comes or its body stops, not while it is slow", async () => {
  let end: unknown;
  const read = () => void fetchWhole("/api/x").then(async (r) => (end = await r.json()), (e) => (end = e));
  read();
  await net.pass(31_000);
  expect((end as Error).message).toBe("no answer in time");
  expect(net.last().gone).toBe(true);
  read();
  await net.pass(0);
  const slow = net.last().open('{"a":');
  for (let i = 0; i < 4; i++) {
    await net.pass(20_000);
    slow.say(" ");
  }
  slow.say("1}").end();
  await net.pass(0);
  expect(end).toEqual({ a: 1 });
});
