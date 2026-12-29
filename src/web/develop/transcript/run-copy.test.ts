import { afterEach, beforeEach, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { type Scripted, scripted } from "../../testing-net.ts";
import type { DevTurn } from "../develop-turns.ts";
import { useDevelopRun } from "./live.ts";
import { copyOf, keepCopy, leaveCopy, newCopy, playRun, readEarlier, takeCopy } from "./run-copy.ts";

let net: Scripted;
beforeEach(() => void (net = scripted()));
afterEach(() => net.restore());

const BASE = "/api/peers/home/agents/a/b";
const says = (seq: number) => `id: ${seq}\ndata: ${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `part ${seq}.` }] } })}\n\n`;
const DONE = 'data: {"type":"done"}\n\n';
const words = (turn: DevTurn | null | undefined) => turn?.steps.flatMap((s) => (s.kind === "text" ? [s.text] : [])).join(" ");

/** Read a run as the page does, from its copy when it has one. */
function open(runId: string, until: number) {
  const ctrl = new AbortController();
  let copy = takeCopy(BASE, runId);
  const had = words(copy?.turn.turn());
  if (!copy) keepCopy(BASE, runId, (copy = newCopy("go", 1)));
  const o = { had, drawn: [] as string[], leave: () => (ctrl.abort(), leaveCopy(BASE, runId, copy!)), over: false };
  void playRun(BASE, runId, copy, { until, draw: (turn) => o.drawn.push(words(turn) ?? ""), event: () => {}, signal: ctrl.signal }).then(
    () => ((o.over = true), leaveCopy(BASE, runId, copy!, true)),
    () => {},
  );
  return o;
}

test("what happened before the page came is drawn once, then each read as it comes", async () => {
  const o = open("cold", 4);
  await net.pass(0);
  net.last().open(says(1));
  await net.pass(500);
  net.last().say(says(2) + says(3));
  await net.pass(500);
  expect(o.drawn).toEqual([]);
  net.last().say(says(4));
  await net.pass(0);
  expect(o.drawn).toEqual(["part 1. part 2. part 3. part 4."]);
  net.last().say(says(5));
  await net.pass(0);
  expect(o.drawn).toHaveLength(2);
  net.last().say(DONE);
  await net.pass(0);
  expect(o.over).toBe(true);
  expect(copyOf(BASE, "cold")).toBeUndefined();
});

test("a run that ended without the events that were counted is drawn at its end", async () => {
  const o = open("short", 9);
  await net.pass(0);
  net.last().open(says(1) + DONE);
  await net.pass(0);
  expect(o.drawn).toEqual(["part 1."]);
});

test("left and opened again: there at once, and read on after its last seq", async () => {
  const first = open("again", 0);
  await net.pass(0);
  net.last().open(says(1) + says(2));
  await net.pass(0);
  first.leave();
  await net.pass(0);
  expect(net.last().gone).toBe(true);

  const second = open("again", 3);
  expect(second.had).toBe("part 1. part 2.");
  await net.pass(0);
  expect(net.last().url).toBe(`${BASE}/runs/again/events?after=2`);
  // A Space that sends some of it twice changes nothing.
  net.last().open(says(2) + says(3));
  await net.pass(0);
  expect(second.drawn).toEqual(["part 1. part 2. part 3."]);
  second.leave();
});

test("the page draws the copy before it has asked for anything", () => {
  const copy = newCopy("go", 1);
  copy.turn.apply(JSON.parse(says(1).split("data: ")[1]!), 1);
  keepCopy(BASE, "seen", copy);
  leaveCopy(BASE, "seen", copy);
  const Page = ({ runId }: { runId: string }) => {
    const run = useDevelopRun(BASE, runId, true, undefined, { event: () => {}, whole: () => {} }, true);
    return createElement("p", null, `${run.live} ${run.message} ${words(run.turn)}`);
  };
  expect(renderToString(createElement(Page, { runId: "seen" }))).toBe("<p>true go part 1.</p>");
  expect(renderToString(createElement(Page, { runId: "other" }))).toBe("<p>false null undefined</p>");
  expect(net.asked).toHaveLength(0);
});

test("two readers of one run do not share a turn, and only the newest copies are kept", () => {
  const one = newCopy("go", 1);
  keepCopy(BASE, "r0", one);
  expect(takeCopy(BASE, "r0")).toBeUndefined();
  const two = newCopy("go", 1);
  keepCopy(BASE, "r0", two);
  leaveCopy(BASE, "r0", two, true);
  expect(copyOf(BASE, "r0") === one).toBe(true);
  leaveCopy(BASE, "r0", one);
  for (let i = 1; i <= 5; i++) {
    const copy = newCopy("go", 1);
    keepCopy(BASE, `r${i}`, copy);
    leaveCopy(BASE, `r${i}`, copy);
  }
  expect(copyOf(BASE, "r0")).toBeUndefined();
  expect(copyOf(BASE, "r1")).toBeDefined();
});

test("a long turn opens with its newest part, and its beginning is put before it while it goes on", async () => {
  const o = open("long", 90);
  await net.pass(0);
  const live = net.last();
  expect(live.url).toEndWith("/events?after=0&tail=64000");
  live.open(`data: {"type":"earlier","to":88}\n\n${says(1)}${says(89)}${says(90)}`);
  await net.pass(0);
  expect(o.drawn).toEqual(["part 1. part 89. part 90."]);
  const copy = copyOf(BASE, "long")!;
  expect(copy.earlier?.to).toBe(88);

  const ctrl = new AbortController();
  const read = readEarlier(BASE, "long", copy, ctrl.signal);
  await net.pass(0);
  const older = net.last();
  expect(older.url).toEndWith("/events?after=0&to=88");
  older.open(says(1) + says(2));
  live.say(says(91));
  await net.pass(0);
  // Cut in the middle: it goes on where it stood, and the turn is not touched before it is whole.
  older.drop();
  await net.pass(500);
  expect(net.last().url).toEndWith("/events?after=2&to=88");
  expect(words(copy.turn.turn())).toBe("part 1. part 89. part 90. part 91.");
  net.last().open(says(88) + DONE);
  await net.pass(0);
  const ids = copy.turn.turn().steps.map((s) => s.id);
  await read;
  expect(copy.turn.turn().steps.map((s) => s.id).slice(-ids.length)).toEqual(ids);
  expect(words(copy.turn.turn())).toBe("part 1. part 2. part 88. part 89. part 90. part 91.");
  expect(copy.earlier).toBeUndefined();
  live.say(says(92));
  await net.pass(0);
  expect(o.drawn.at(-1)).toBe("part 1. part 2. part 88. part 89. part 90. part 91. part 92.");
  o.leave();
});

test("a Space that does not know the tail sends the whole turn, and nothing is said to be missing", async () => {
  const o = open("old", 3);
  await net.pass(0);
  net.last().open(says(1) + says(2) + says(3));
  await net.pass(0);
  expect(o.drawn).toEqual(["part 1. part 2. part 3."]);
  expect(copyOf(BASE, "old")!.earlier).toBeUndefined();
  // Caught up: a drop after that asks for all that came since, however much.
  net.last().drop();
  await net.pass(500);
  expect(net.last().url).toEndWith("/events?after=3");
  o.leave();
});

test("a turn that is read anew for a page that shows it already comes whole, and is not drawn half built", async () => {
  const copy = newCopy("go", 1);
  const drawn: (string | undefined)[] = [];
  const ctrl = new AbortController();
  void playRun(BASE, "anew", copy, { until: 3, whole: true, draw: (turn) => drawn.push(words(turn)), event: () => {}, signal: ctrl.signal }).catch(() => {});
  await net.pass(0);
  expect(net.last().url).toEndWith("/events?after=0");
  for (const seq of [1, 2]) {
    net.last()[seq === 1 ? "open" : "say"](says(seq));
    await net.pass(500);
  }
  net.last().drop();
  await net.pass(500);
  expect(drawn).toEqual([]);
  net.last().open(says(3));
  await net.pass(0);
  expect(drawn).toEqual(["part 1. part 2. part 3."]);
  ctrl.abort();
});
