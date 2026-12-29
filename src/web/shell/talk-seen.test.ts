import { expect, test } from "bun:test";
import type { DevTurn } from "../develop/develop-turns.ts";
import { seenIn } from "./talk-seen.ts";
import type { SeenTurn } from "./talk-state.ts";
import { withEnded } from "./talk-turns.ts";

// What the page saw of a turn stays on it until the transcript has it (docs/unified-shell.md#connection).

let n = 0;
const turn = (person: string | null, ...texts: string[]): DevTurn => ({ id: `t${++n}`, person, end: "done", steps: texts.map((text, i) => ({ kind: "text", id: `s${n}:${i}`, text, live: false })) });
const lost = (at: number | undefined, ...texts: string[]): SeenTurn => ({ ...turn("go on", ...texts), id: "run:r1", partial: true, ...(at !== undefined ? { at } : {}) });
const drawn = (history: DevTurn[], e: SeenTurn) => withEnded(history, seenIn(history, [e])).map((t) => [t.id, t.person, t.steps.map((s) => (s.kind === "text" ? s.text : s.kind)).join("|")]);

test("an answer whose end was not seen stays until the transcript has it, in whatever order they come", () => {
  const old = turn("hi", "hello");
  for (const at of [1, undefined]) {
    const e = lost(at, "One", "Two and a ha");
    // Not read at all, read before the turn began, and as it began, with the person's message alone: all three keep it.
    expect(drawn([], e)).toEqual([["run:r1", "go on", "One|Two and a ha"]]);
    expect(drawn([old], e).at(-1)).toEqual(["run:r1", "go on", "One|Two and a ha"]);
    expect(drawn([old, turn("go on")], e).slice(1)).toEqual([["run:r1", "go on", "One|Two and a ha"]]);
    // As it went: a part of what is here.
    expect(drawn([old, turn("go on", "One")], e).slice(1)).toEqual([["run:r1", "go on", "One|Two and a ha"]]);
    // It has it: the whole answer, where the same turn stood.
    expect(drawn([old, turn("go on", "One", "Two and a half.")], e).slice(1)).toEqual([["run:r1", "go on", "One|Two and a half."]]);
  }
});

test("a turn of which only the newest part was read gives way to the whole one, as long as it is", () => {
  const e = lost(0, "end of a long answer.");
  expect(drawn([turn("go on", "The beginning and the\nend of a long answer.")], e)).toEqual([["run:r1", "go on", "The beginning and the\nend of a long answer."]]);
  // The same words said before are another turn's.
  const before = turn("go on", "an answer");
  expect(drawn([before, turn("go on")], lost(1, "a new ans"))).toEqual([[before.id, "go on", "an answer"], ["run:r1", "go on", "a new ans"]]);
});

test("one seen to its end is as it was", () => {
  const e: SeenTurn = { ...turn("go on", "All of it."), id: "run:r1", at: 0 };
  expect(seenIn([turn("go on")], [e])).toEqual([e]);
});
