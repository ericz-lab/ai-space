import { afterEach, beforeEach, expect, test } from "bun:test";
import { LAUNCHER_MS, startReads } from "./launcher-badges.ts";

const page = (hidden = false) => Object.assign(new EventTarget(), { hidden });
const flip = (doc: ReturnType<typeof page>, hidden: boolean) => {
  doc.hidden = hidden;
  doc.dispatchEvent(new Event("visibilitychange"));
};
const MIN = 60_000;

/**
 * A fake clock for `setInterval` (Bun 1.3, which CI pinned before 1.4.5, has no `jest.advanceTimersByTime`): `advance`
 * moves time on and runs every interval that falls due, in order.
 */
const real = { setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
let now = 0;
let timers = new Map<number, { every: number; next: number; fn: () => void }>();
let ids = 0;
const clock = {
  advance(ms: number) {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.next <= end).sort((a, b) => a[1].next - b[1].next)[0];
      if (!due) break;
      now = due[1].next;
      due[1].next += due[1].every;
      due[1].fn();
    }
    now = end;
  },
};
beforeEach(() => {
  now = 0;
  timers = new Map();
  globalThis.setInterval = ((fn: () => void, every: number) => {
    const id = ++ids;
    timers.set(id, { every, next: now + every, fn });
    return id;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id: number) => void timers.delete(id)) as typeof clearInterval;
});
afterEach(() => Object.assign(globalThis, real));

/** The launcher's five reads as App.tsx starts them, counting their calls. */
function launcher(doc: ReturnType<typeof page>, win: EventTarget) {
  const n = { widgets: 0, develop: 0, inbox: 0, storeUpdates: 0, usage: 0 };
  const read = (k: keyof typeof n, focus = false) => ({ tick: () => n[k]++, ms: LAUNCHER_MS[k], focus });
  const stop = startReads([read("widgets"), read("develop", true), read("inbox", true), read("storeUpdates"), read("usage")], doc as unknown as Document, win);
  return { n, stop };
}

test("each read runs on load, then on its own period while the page is visible", () => {
  const { n, stop } = launcher(page(), new EventTarget());
  expect(n).toEqual({ widgets: 1, develop: 1, inbox: 1, storeUpdates: 1, usage: 1 });
  clock.advance(MIN);
  expect(n).toEqual({ widgets: 1, develop: 2, inbox: 2, storeUpdates: 1, usage: 1 });
  clock.advance(4 * MIN);
  expect(n).toEqual({ widgets: 2, develop: 6, inbox: 6, storeUpdates: 2, usage: 2 });
  stop();
  clock.advance(10 * MIN);
  expect(n).toEqual({ widgets: 2, develop: 6, inbox: 6, storeUpdates: 2, usage: 2 });
});

test("a hidden page reads nothing; shown again it reads everything at once and starts the periods afresh", () => {
  const doc = page();
  const { n, stop } = launcher(doc, new EventTarget());
  clock.advance(30_000);
  flip(doc, true);
  clock.advance(20 * MIN);
  expect(n).toEqual({ widgets: 1, develop: 1, inbox: 1, storeUpdates: 1, usage: 1 });
  flip(doc, false);
  expect(n).toEqual({ widgets: 2, develop: 2, inbox: 2, storeUpdates: 2, usage: 2 });
  // A minute from the return, not from load: no second read right after the first.
  clock.advance(MIN - 1);
  expect(n.inbox).toBe(2);
  clock.advance(1);
  expect(n.inbox).toBe(3);
  stop();
});

test("a page loaded hidden waits until it is shown", () => {
  const doc = page(true);
  const { n, stop } = launcher(doc, new EventTarget());
  clock.advance(10 * MIN);
  expect(n).toEqual({ widgets: 0, develop: 0, inbox: 0, storeUpdates: 0, usage: 0 });
  flip(doc, false);
  expect(n).toEqual({ widgets: 1, develop: 1, inbox: 1, storeUpdates: 1, usage: 1 });
  stop();
});

test("the window's focus reads the Inbox and Develop counts again, only while visible", () => {
  const doc = page();
  const win = new EventTarget();
  const { n, stop } = launcher(doc, win);
  win.dispatchEvent(new Event("focus"));
  expect(n).toEqual({ widgets: 1, develop: 2, inbox: 2, storeUpdates: 1, usage: 1 });
  doc.hidden = true;
  win.dispatchEvent(new Event("focus"));
  expect(n).toEqual({ widgets: 1, develop: 2, inbox: 2, storeUpdates: 1, usage: 1 });
  stop();
  doc.hidden = false;
  win.dispatchEvent(new Event("focus"));
  expect(n.inbox).toBe(2);
});
