import { expect, test } from "bun:test";
import type { VoiceState } from "../../voice.ts";
import { type Trouble, dictate, dictationAt } from "./dictation.ts";

/** A recorder the test speaks for: `heard`, `turn` and `fail` are what the speech service would say. */
function spoken(at: string, before = "", waitMs?: number) {
  let on!: { text: (t: string) => void; state: (s: VoiceState) => void; error: (e: string) => void };
  const did: string[] = [];
  const d = dictate(at, before, (_, text, state, error) => {
    on = { text, state, error };
    return { start: async () => void did.push("start"), stop: () => void did.push("stop"), dispose: () => void did.push("dispose") };
  }, waitMs);
  d.start();
  on.state("recording");
  return { d, did, heard: (t: string) => on.text(t), turn: (s: VoiceState) => on.state(s), fail: (e: string) => (on.error(e), on.state("idle")) };
}
function box() {
  const wrote: string[] = [], sent: [string, boolean][] = [], told: Trouble[] = [];
  return { wrote, sent, told, write: (t: string) => void wrote.push(t), send: (t: string, alt: boolean) => void sent.push([t, alt]), tell: (x: Trouble) => void told.push(x) };
}

test("Enter over a draft ends the recording, waits, and sends the corrected whole once", () => {
  const v = spoken("a", "typed"), b = box();
  v.d.attach(b);
  v.heard("typed half a");
  v.d.send(false);
  expect(v.did).toEqual(["start", "stop"]);
  expect(v.d.view.sends).toBe(true);
  // Enter again, with Alt or not: the same one message.
  v.d.send(false);
  v.d.send(true);
  v.turn("transcribing");
  expect(b.sent).toEqual([]);
  v.heard("typed half a sentence.");
  v.turn("idle");
  expect(b.sent).toEqual([["typed half a sentence.", false]]);
  expect(dictationAt("a")).toBeUndefined();
  // Whatever still comes writes and sends nothing.
  const wrote = b.wrote.length;
  v.heard("typed half a sentence. And more");
  v.turn("idle");
  v.d.send(false);
  expect([b.wrote.length, b.sent.length, b.told.length]).toEqual([wrote, 1, 0]);
});

test("the microphone's button only stops: the words stay in the box", () => {
  const v = spoken("a"), b = box();
  v.d.attach(b);
  v.d.stop();
  v.heard("all of it");
  v.turn("idle");
  expect(b.wrote.at(-1)).toBe("all of it");
  expect(b.sent).toEqual([]);
});

test("a failure sends nothing and says whether a message was waiting", () => {
  for (const waiting of [true, false]) {
    const v = spoken("a"), b = box();
    v.d.attach(b);
    v.heard("half");
    if (waiting) v.d.send(false);
    v.fail("the line dropped");
    expect(b.sent).toEqual([]);
    expect(b.told).toEqual([{ error: "the line dropped", unsent: waiting }]);
    expect(b.wrote.at(-1)).toBe("half");
  }
});

test("last words that take too long are not waited for, and land in the box unsent when they come", async () => {
  const v = spoken("a", "", 5), b = box();
  v.d.attach(b);
  v.heard("half");
  v.d.send(false);
  while (!b.told.length) await Bun.sleep(1);
  expect(b.told).toEqual([{ late: true }]);
  expect(v.d.view.sends).toBe(false);
  v.heard("half and the rest");
  v.turn("idle");
  expect(b.wrote.at(-1)).toBe("half and the rest");
  expect(b.sent).toEqual([]);
});

test("kept: nothing goes by itself, and Enter may be pressed again", () => {
  const v = spoken("a"), b = box();
  v.d.attach(b);
  v.d.send(false);
  v.d.keep();
  expect(v.d.view.sends).toBe(false);
  v.d.send(true);
  v.heard("words");
  v.turn("idle");
  expect(b.sent).toEqual([["words", true]]);
});

test("written over by the person: the recorder is let go and says nothing more", () => {
  const v = spoken("a"), b = box();
  v.d.attach(b);
  v.d.stop();
  v.d.drop();
  expect(v.did.at(-1)).toBe("dispose");
  const wrote = b.wrote.length;
  v.heard("late");
  v.turn("idle");
  expect(b.wrote.length).toBe(wrote);
  expect(dictationAt("a")).toBeUndefined();
});

test("a conversation that is left gets its message as its box sends, and no other box hears of it", () => {
  const v = spoken("a"), b = box(), away = box(), other = box();
  v.d.attach(b);
  v.d.send(false);
  v.turn("transcribing");
  v.d.leave(away);
  spoken("b").d.attach(other);
  v.heard("for a");
  v.turn("idle");
  expect(b.sent).toEqual([["for a", false]]);
  expect(away.wrote).toEqual(["for a"]);
  expect([...other.wrote, ...other.sent]).toEqual([""]);
});

test("left without Enter the microphone goes off, and the last words are kept for its box", () => {
  const v = spoken("a"), b = box(), away = box();
  v.d.attach(b);
  v.d.leave(away);
  expect(v.did).toEqual(["start", "stop"]);
  v.heard("the rest");
  v.turn("idle");
  expect(away.wrote).toEqual(["the rest"]);
  expect(b.sent).toEqual([]);
});

test("a conversation that got its key takes over what is said, also when it ends before its box is there", () => {
  const v = spoken("start"), old = box(), next = box();
  v.d.attach(old);
  v.d.send(false);
  v.d.move("c1");
  expect(dictationAt("start")).toBeUndefined();
  v.heard("whole");
  v.turn("idle");
  expect(old.sent).toEqual([]);
  dictationAt("c1")!.attach(next);
  expect(next.wrote).toEqual(["whole"]);
  expect(next.sent).toEqual([["whole", false]]);
  expect(dictationAt("c1")).toBeUndefined();
});
