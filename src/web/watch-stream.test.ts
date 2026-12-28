import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Scripted, scripted } from "./testing-net.ts";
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

describe("a watch stream", () => {
  let net: Scripted;
  beforeEach(() => void (net = scripted()));
  afterEach(() => net.restore());

  const watch = () => {
    const w = { news: [] as unknown[], resyncs: [] as number[], stop: () => {} };
    w.stop = watchWhileVisible("/api/agents/watch", { news: (n) => w.news.push(n), resync: (s) => w.resyncs.push(s) });
    return w;
  };

  test("news parsed; a reopen after hiding asks for a resync covering the gap, the first connect does not", async () => {
    const w = watch();
    net.last().open(": watching\n\n").say('data: {"type":"run"}\n\ndata: not json\n\n');
    await net.pass(0);
    expect(w.news).toEqual([{ type: "run" }]);
    expect(w.resyncs).toEqual([]);
    await net.hide(true);
    await net.pass(6_000);
    expect(net.last().gone).toBe(true);
    await net.sleep(36_300);
    await net.hide(false);
    expect(net.asked).toHaveLength(2);
    expect(net.last().url).toBe("/api/agents/watch");
    net.last().open();
    await net.pass(0);
    expect(w.resyncs).toEqual([43]);
    // The Server restarts: the next one is had without the page being hidden, with a resync for that gap too.
    net.last().end();
    await net.pass(3_250);
    net.last().open();
    await net.pass(0);
    expect(w.resyncs).toEqual([43, 4]);
    w.stop();
    await net.pass(0);
    expect(net.last().gone).toBe(true);
  });

  test("one that fell silent is reopened, and the gap counts from its last beat", async () => {
    const w = watch();
    net.last().open();
    await net.pass(20_000);
    net.last().say(": keepalive\n\n");
    await net.pass(49_000);
    expect(net.asked).toHaveLength(2);
    net.last().open();
    await net.pass(0);
    expect(w.resyncs).toEqual([49]);
    w.stop();
  });
});
