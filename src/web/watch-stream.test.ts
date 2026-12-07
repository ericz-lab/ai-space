import { expect, test } from "bun:test";
import { openWhileVisible, watchWhileVisible } from "./watch-stream.ts";

const page = (hidden = false) => Object.assign(new EventTarget(), { hidden });
const flip = (doc: ReturnType<typeof page>, hidden: boolean) => {
  doc.hidden = hidden;
  doc.dispatchEvent(new Event("visibilitychange"));
};
const counter = () => {
  const c = { opened: 0, closed: 0, open: () => (c.opened++, () => void c.closed++) };
  return c;
};

test("open while visible, closed after the grace once hidden, reopened at once when shown", async () => {
  const doc = page();
  const c = counter();
  const stop = openWhileVisible(c.open, 20, doc as unknown as Document);
  expect([c.opened, c.closed]).toEqual([1, 0]);
  flip(doc, true);
  expect(c.closed).toBe(0); // not yet: a glance away keeps it
  await Bun.sleep(50);
  expect([c.opened, c.closed]).toEqual([1, 1]);
  flip(doc, true); // a repeated event closes nothing twice
  await Bun.sleep(30);
  expect(c.closed).toBe(1);
  flip(doc, false);
  expect([c.opened, c.closed]).toEqual([2, 1]); // at once
  flip(doc, false); // a repeated event opens nothing twice
  expect(c.opened).toBe(2);
  stop();
  expect(c.closed).toBe(2);
  flip(doc, true);
  flip(doc, false);
  expect([c.opened, c.closed]).toEqual([2, 2]);
});

test("a quick hide and show keeps the same stream", async () => {
  const doc = page();
  const c = counter();
  const stop = openWhileVisible(c.open, 30, doc as unknown as Document);
  flip(doc, true);
  await Bun.sleep(10);
  flip(doc, false);
  await Bun.sleep(40);
  expect([c.opened, c.closed]).toEqual([1, 0]);
  stop();
  expect(c.closed).toBe(1);
});

test("a page that starts hidden opens nothing until shown; cleanup while hidden cancels the pending close", async () => {
  const doc = page(true);
  const c = counter();
  const stop = openWhileVisible(c.open, 20, doc as unknown as Document);
  expect(c.opened).toBe(0);
  flip(doc, false);
  flip(doc, true);
  stop(); // closes now, and the timer does not close again later
  await Bun.sleep(40);
  expect([c.opened, c.closed]).toEqual([1, 1]);
});

class FakeSource {
  static all: FakeSource[] = [];
  closed = false;
  onopen: ((e: Event) => unknown) | null = null;
  onmessage: ((e: MessageEvent) => unknown) | null = null;
  onerror: ((e: Event) => unknown) | null = null;
  constructor(readonly url: string) {
    FakeSource.all.push(this);
  }
  close() {
    this.closed = true;
  }
  connect() {
    this.onopen?.(new Event("open"));
  }
  send(data: string) {
    this.onmessage?.(new MessageEvent("message", { data }));
  }
}

test("news parsed; a reopen after hiding asks for a resync covering the gap, the first connect does not", async () => {
  FakeSource.all = [];
  const doc = page();
  let t = 1_000_000;
  const news: unknown[] = [];
  const resyncs: number[] = [];
  const stop = watchWhileVisible("/api/agents/watch", { news: (n) => news.push(n), resync: (s) => resyncs.push(s) }, { graceMs: 5, doc: doc as unknown as Document, source: (u) => new FakeSource(u), now: () => t });
  const first = FakeSource.all[0]!;
  first.connect();
  first.send('{"type":"run"}');
  first.send("not json");
  expect(news).toEqual([{ type: "run" }]);
  expect(resyncs).toEqual([]);
  flip(doc, true);
  await Bun.sleep(20);
  expect(first.closed).toBe(true);
  t += 42_300; // hidden for 42.3 s
  flip(doc, false);
  const second = FakeSource.all[1]!;
  expect(second.url).toBe("/api/agents/watch");
  second.connect();
  expect(resyncs).toEqual([43]);
  // The network drops and EventSource comes back by itself: a resync for that gap too.
  second.onerror?.(new Event("error"));
  t += 3_000;
  second.connect();
  expect(resyncs).toEqual([43, 3]);
  stop();
  expect(second.closed).toBe(true);
});
