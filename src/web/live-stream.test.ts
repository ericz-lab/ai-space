import { afterEach, beforeEach, expect, test } from "bun:test";
import { followRun } from "./run-follow.ts";
import { type Scripted, scripted } from "./testing-net.ts";

let net: Scripted;
beforeEach(() => void (net = scripted()));
afterEach(() => net.restore());

const event = (seq: number, type = "a") => `id: ${seq}\ndata: ${JSON.stringify({ type, seq })}\n\n`;
const DONE = 'data: {"type":"done"}\n\n';
const BEAT = ": keepalive\n\n";

/** A followed run, with what came of it. */
function follow(o: Parameters<typeof followRun>[3] = {}, runId: string | null = "r1") {
  const seen: unknown[] = [];
  const ctrl = new AbortController();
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
  await net.pass(3_000);
  expect(net.asked).toHaveLength(2);
  expect(net.asked[0]!.gone).toBe(true);
  expect(net.last().url).toBe("/api/agents/a/b/runs/r1/events?after=2");
  net.last().open(event(3) + DONE);
  await net.pass(0);
  expect(f.seen).toEqual([1, 2, 3, "done"]);
  expect(f.end).toBe("r1");
});

test("a request that is never answered is given up like a silent stream, but not the one that sends a message", async () => {
  follow();
  await net.pass(47_000);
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
  await net.pass(3_000);
  expect(net.asked).toHaveLength(2);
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
  await net.pass(3_000);
  expect(net.asked).toHaveLength(2);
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
  await net.pass(3_000);
  expect(net.asked).toHaveLength(2);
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
