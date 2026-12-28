import { expect, test } from "bun:test";
import type { HistoryMessage } from "../develop/develop-api.ts";
import { type Part, TURNS, bornHere, newerThan, olderThan, placeIn, turnsOf, withNewer, withOlder } from "./talk-part.ts";

const talk = (turns: number, name = "q"): HistoryMessage[] => Array.from({ length: turns }, (_, n): HistoryMessage[] => [{ role: "user", text: `${name}${n}` }, { role: "ai", text: `a${n}` }]).flat();
const part = (all: HistoryMessage[], from: number, to = all.length, over: { kept?: boolean } = {}): Part => ({ lines: false, kept: false, from, items: all.slice(from, to), ...over });
const people = (p: Part) => turnsOf(p).map((t) => t.person);

test("what was said since goes behind what is here, and the older turns stay", () => {
  const all = talk(40), have = part(all, 40, 60);
  expect(newerThan(have)).toEqual({ turns: TURNS, since: 59 });
  expect(newerThan(undefined)).toEqual({ turns: TURNS });
  const now = withNewer(have, part(all, 56, 80));
  expect(now).toEqual(part(all, 40, 80));
  // A turn keeps its name, so the page keeps its element.
  expect(turnsOf(now).slice(0, 10).map((t) => t.id)).toEqual(turnsOf(have).map((t) => t.id));
});

test("another conversation behind the same place takes over: gone back in, compacted, only its words left, or a long time away", () => {
  const have = part(talk(30), 20), other = talk(30, "other ");
  expect(withNewer(have, part(other, 40))).toEqual(part(other, 40));
  expect(withNewer(have, part(talk(90), 100))).toEqual(part(talk(90), 100));
  expect(withNewer(have, part(talk(30), 40, 60, { kept: true })).from).toBe(40);
  // Gone back to turn 20, whose words are the same: what stood before is still true, what came after is gone.
  expect(withNewer(have, part(talk(22), 40))).toEqual(part(talk(22), 20));
  // The whole, from a peer that knows of no parts.
  expect(withNewer(have, part(talk(31), 0))).toEqual(part(talk(31), 0));
});

test("older turns go before what is here, checked by the entry both have", () => {
  const all = talk(40), have = part(all, 40);
  expect(olderThan(have)).toEqual({ before: 41, turns: TURNS });
  expect(olderThan(have, 7)).toEqual({ before: 41, since: 7 });
  expect(withOlder(have, part(all, 10, 41))).toEqual(part(all, 10));
  expect(people(withOlder(have, part(all, 10, 41))!)[0]).toBe("q5");
  // Everything, from a peer that knows of no parts.
  expect(withOlder(have, part(all, 0))).toEqual(part(all, 0));
  expect(withOlder(have, part(talk(40, "other "), 10, 41))).toBeNull();
  expect(withOlder(have, part(all, 40, 41))).toBeNull();
});

test("a line is known by its id: what the Space notes beside it comes and goes", () => {
  const line = (n: number, over = {}) => ({ type: "user", uuid: `u${n}`, message: { content: `q${n}` }, ...over });
  const lines = (from: number, items: unknown[]): Part => ({ lines: true, kept: false, from, items });
  expect(withNewer(lines(0, [line(0), line(1, { snapshot: 3 })]), lines(1, [line(1), line(2)]))).toEqual(lines(0, [line(0), line(1), line(2)]));
  expect(withNewer(lines(0, [line(0), line(1)]), part(talk(3), 2))).toEqual(part(talk(3), 2));
});

test("a place among the turns is found again when older ones came before it", () => {
  const all = talk(40), then = turnsOf(part(all, 60)), now = turnsOf(part(all, 20));
  expect(placeIn(now, then[0]!.id, 3)).toBe(23);
  expect(now[23]!.id).toBe(then[3]!.id);
  expect(placeIn(now, "turn:gone", 3)).toBeUndefined();
  expect(placeIn(now, undefined, 0)).toBe(0);
});

test("while older turns are missing, a child nobody names is shown only where it began since, or needs to be seen", () => {
  const turns = [{ id: "a", person: "q", steps: [], end: "done" as const, startedAt: 100 }];
  expect([50, 150].map((createdAt) => bornHere({ state: "idle", createdAt }, turns))).toEqual([false, true]);
  expect(bornHere({ state: "needs-you", createdAt: 50 }, turns)).toBe(true);
});
