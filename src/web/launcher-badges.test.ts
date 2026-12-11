import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { LAUNCHER_MS, startReads } from "./launcher-badges.ts";

const page = (hidden = false) => Object.assign(new EventTarget(), { hidden });
const flip = (doc: ReturnType<typeof page>, hidden: boolean) => {
  doc.hidden = hidden;
  doc.dispatchEvent(new Event("visibilitychange"));
};
const MIN = 60_000;

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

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
  jest.advanceTimersByTime(MIN);
  expect(n).toEqual({ widgets: 1, develop: 2, inbox: 2, storeUpdates: 1, usage: 1 });
  jest.advanceTimersByTime(4 * MIN);
  expect(n).toEqual({ widgets: 2, develop: 6, inbox: 6, storeUpdates: 2, usage: 2 });
  stop();
  jest.advanceTimersByTime(10 * MIN);
  expect(n).toEqual({ widgets: 2, develop: 6, inbox: 6, storeUpdates: 2, usage: 2 });
});

test("a hidden page reads nothing; shown again it reads everything at once and starts the periods afresh", () => {
  const doc = page();
  const { n, stop } = launcher(doc, new EventTarget());
  jest.advanceTimersByTime(30_000);
  flip(doc, true);
  jest.advanceTimersByTime(20 * MIN);
  expect(n).toEqual({ widgets: 1, develop: 1, inbox: 1, storeUpdates: 1, usage: 1 });
  flip(doc, false);
  expect(n).toEqual({ widgets: 2, develop: 2, inbox: 2, storeUpdates: 2, usage: 2 });
  // A minute from the return, not from load: no second read right after the first.
  jest.advanceTimersByTime(MIN - 1);
  expect(n.inbox).toBe(2);
  jest.advanceTimersByTime(1);
  expect(n.inbox).toBe(3);
  stop();
});

test("a page loaded hidden waits until it is shown", () => {
  const doc = page(true);
  const { n, stop } = launcher(doc, new EventTarget());
  jest.advanceTimersByTime(10 * MIN);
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
