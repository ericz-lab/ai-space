import { expect, test } from "bun:test";
import type { VoiceNote, VoiceState } from "../../voice.ts";
import { type Mark, type Said, pieces, toggle } from "../../spoken-edits.ts";
import { type Correcting, type Trouble, dictate, dictationAt } from "./dictation.ts";

/** A recorder the test speaks for: `heard`, `turn` and `fail` are what the speech service would say. */
function spoken(at: string, before = "", waitMs?: number, typingMs?: number, correcting?: Correcting, pauseMs?: number) {
  let on!: { text: (t: string) => void; state: (s: VoiceState) => void; error: (e: string) => void; note: (n: VoiceNote | null) => void };
  const did: string[] = [];
  const d = dictate(at, before, (text, state, error, note) => {
    on = { text, state, error, note };
    return { start: async () => void did.push("start"), stop: () => void did.push("stop"), dispose: () => void did.push("dispose") };
  }, waitMs, typingMs, correcting, pauseMs);
  d.start();
  on.state("recording");
  return { d, did, heard: (t: string) => on.text(t), turn: (s: VoiceState) => on.state(s), note: (n: VoiceNote | null) => on.note(n), fail: (e: string) => (on.error(e), on.state("idle")) };
}
function box() {
  const wrote: string[] = [], sent: [string, boolean][] = [], told: Trouble[] = [];
  return { wrote, sent, told, write: (t: string) => void wrote.push(t), send: (t: string, alt: boolean) => void sent.push([t, alt]), tell: (x: Trouble) => void told.push(x) };
}

test("Enter over a draft ends the recording, waits, and sends the corrected whole once", () => {
  const v = spoken("a", "typed"), b = box();
  v.d.attach(b);
  v.heard("half a");
  v.d.send(false);
  expect(v.did).toEqual(["start", "stop"]);
  expect(v.d.view.sends).toBe(true);
  // Enter again, with Alt or not: the same one message.
  v.d.send(false);
  v.d.send(true);
  v.turn("transcribing");
  expect(b.sent).toEqual([]);
  v.heard("half a sentence.");
  v.turn("idle");
  expect(b.sent).toEqual([["typed half a sentence.", false]]);
  expect(dictationAt("a")).toBeUndefined();
  // Whatever still comes writes and sends nothing.
  const wrote = b.wrote.length;
  v.heard("half a sentence. And more");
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

test("ended by the microphone: the words are in, and the box says why once they are; not for a message that was waiting", () => {
  for (const waiting of [false, true]) {
    const v = spoken("a"), b = box();
    v.d.attach(b);
    v.note({ kind: "link" });
    expect(v.d.view.note).toEqual({ kind: "link" });
    v.turn("transcribing");
    v.note({ kind: "mic" });
    if (waiting) v.d.send(false);
    v.heard("all of it");
    expect(b.told).toEqual([]);
    v.turn("idle");
    expect(b.told).toEqual(waiting ? [] : [{ note: { kind: "mic" } }]);
    expect(b.sent).toEqual(waiting ? [["all of it", false]] : []);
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

test("let go: the recorder is off and says nothing more", () => {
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

/** Long enough for a pause of 5 ms in the typing to be over. */
const pause = () => Bun.sleep(30);

test("words heard while the person types wait until they pause, and join what they wrote", async () => {
  const v = spoken("a", "", undefined, 5), b = box();
  v.d.attach(b);
  v.heard("half");
  v.d.edit("half X", 6);
  v.heard("half a");
  v.heard("half a sentence");
  expect(b.wrote).toEqual(["", "half"]);
  await pause();
  expect(b.wrote).toEqual(["", "half", "half X a sentence"]);
  expect(v.did).toEqual(["start"]);
});

test("Enter right after a key: the last words join what was typed, and it goes once", () => {
  const v = spoken("a"), b = box();
  v.d.attach(b);
  v.heard("half");
  v.d.edit("half X", 6);
  v.heard("half a");
  v.d.send(false);
  expect(b.wrote.at(-1)).toBe("half X a");
  v.turn("transcribing");
  v.heard("Half a sentence.");
  v.turn("idle");
  expect(b.sent).toEqual([["half X a sentence.", false]]);
});

test("typed after the microphone went off: the last words still come, behind it", async () => {
  const v = spoken("a", "", undefined, 5), b = box();
  v.d.attach(b);
  v.heard("half");
  v.d.stop();
  v.turn("transcribing");
  v.d.edit("half X", 6);
  v.heard("half a sentence");
  v.turn("idle");
  // Over for the recorder, not for the box.
  expect(v.d.view.state).toBe("transcribing");
  await pause();
  expect(b.wrote.at(-1)).toBe("half X a sentence");
  expect(b.sent).toEqual([]);
  expect(dictationAt("a")).toBeUndefined();
});

test("Enter when it ended while the person was typing sends at once, and a failure then is told", () => {
  for (const fails of [false, true]) {
    const v = spoken("a"), b = box();
    v.d.attach(b);
    v.heard("half");
    v.d.edit("half X", 6);
    if (fails) v.fail("the line dropped");
    else v.turn("idle");
    expect([b.sent, b.told]).toEqual([[], []]);
    v.d.send(true);
    expect(b.sent).toEqual(fails ? [] : [["half X", true]]);
    expect(b.told).toEqual(fails ? [{ error: "the line dropped", unsent: true }] : []);
  }
});

test("nothing is written while an input method composes, however long, and Pinyin becomes its characters", async () => {
  const v = spoken("a", "", undefined, 5), b = box();
  v.d.attach(b);
  v.heard("主页");
  v.d.compose(true);
  v.d.edit("主页n", 3);
  v.d.edit("主页ni hao", 8);
  v.heard("主页修改");
  await pause();
  expect(b.wrote).toEqual(["", "主页"]);
  v.d.edit("主页你好", 4);
  v.d.compose(false);
  await pause();
  expect(b.wrote).toEqual(["", "主页", "主页你好修改"]);
});

test("left while typing: its box has what was typed and heard, and the last words when they come", () => {
  const v = spoken("a"), b = box(), away = box();
  v.d.attach(b);
  v.heard("half");
  v.d.edit("half X", 6);
  v.heard("half a");
  v.d.leave(away);
  expect(away.wrote).toEqual(["half X a"]);
  v.heard("half a sentence");
  v.turn("idle");
  expect(away.wrote.at(-1)).toBe("half X a sentence");
});

test("nothing heard: the box says so, and an Enter that waited sends only what was typed", () => {
  for (const [before, waiting] of [["", false], ["", true], ["typed", true]] as const) {
    const v = spoken("a", before), b = box();
    v.d.attach(b);
    if (waiting) v.d.send(false);
    v.turn("transcribing");
    v.note({ kind: "silent" });
    v.turn("idle");
    expect(b.told).toEqual([{ note: { kind: "silent" } }]);
    expect(b.sent).toEqual(waiting ? [[before, false]] : []);
    expect(dictationAt("a")).toBeUndefined();
  }
});

test("Enter before the microphone was open, over an empty box: it says that nothing was heard", () => {
  const v = spoken("a"), b = box();
  v.d.attach(b);
  v.d.send(false);
  v.turn("idle");
  expect(b.told).toEqual([{ note: { kind: "silent" } }]);
});

/** A dictation whose corrections are made, and a box that keeps what it shows; `model`: what one would name. */
function corrected(at: string, model: Said[] = [], before = "") {
  const asked: string[] = [], mended: Said[][] = [];
  let show = { text: before, marks: [] as Mark[] };
  const v = spoken(at, before, undefined, 20, { on: () => true, ask: async (text) => (asked.push(text), model) }, 20);
  const b = { ...box(), write: (text: string, marks: Mark[]) => void (show = { text, marks }), mend: (said: Said[]) => void mended.push(said) };
  v.d.attach(b);
  return { ...v, b, asked, mended, doc: () => show, drawn: () => pieces(show).map((p) => (p.struck ? `[${p.text}]` : p.text)).join("") };
}

test("a correction is made as it is said and grows with its last word; hesitations are not written", async () => {
  const v = corrected("c1");
  v.heard("嗯，明天3点开会，不对");
  expect(v.drawn()).toBe("明天3点开会，不对");
  v.heard("嗯，明天3点开会，不对，是4点");
  expect(v.drawn()).toBe("明天[3点]4点开会");
  await Bun.sleep(40);
  v.heard("嗯，明天3点开会，不对，是4点半，带电脑。");
  expect(v.drawn()).toBe("明天[3点]4点半开会，带电脑。");
  expect(v.asked).toEqual([]);
  v.d.drop();
});

test("Enter sends the corrected words, also those no pause came after", () => {
  const v = corrected("c2");
  v.heard("明天3点开会");
  v.d.send(false);
  v.heard("明天3点开会，不对，是4点。");
  v.turn("idle");
  expect(v.b.sent).toEqual([["明天4点开会。", false]]);
});

test("taken back, the person's words stay so while more is said", async () => {
  const v = corrected("c3");
  v.heard("明天3点开会，不对，是4点");
  await Bun.sleep(40);
  const off = toggle(v.doc(), 0);
  v.d.edit(off.text, off.text.length, off.marks);
  await Bun.sleep(40);
  v.heard("明天3点开会，不对，是4点。在5号楼，不对，6号楼。");
  await Bun.sleep(40);
  expect(v.drawn()).toBe("明天3点开会，不对，是4点。在[5号]6号楼。");
  v.d.stop();
  v.turn("idle");
  expect(v.doc().text).toBe("明天3点开会，不对，是4点。在6号楼。");
});

test("written around, a correction can still be taken back; what was typed asks for nothing", async () => {
  const v = corrected("c4", [], "不是A，不对，是4点。");
  v.heard("明天3点开会，不对，是5点");
  await Bun.sleep(40);
  expect(v.doc().text).toBe("不是A，不对，是4点。 明天5点开会");
  v.d.drop();
});

test("a model is asked about the rest, once; its answer comes late as well", async () => {
  const said: Said = { kind: "fix", old: "上海", now: "北京", said: "不对，北京" };
  const v = corrected("c5", [said]);
  v.heard("周末去上海，不对，北京。");
  await Bun.sleep(40);
  expect(v.asked).toEqual(["周末去上海，不对，北京。"]);
  expect(v.drawn()).toBe("周末去[上海]北京。");
  v.d.drop();

  const late = corrected("c6", [said]);
  late.heard("周末去上海，不对，北京。");
  late.d.stop();
  late.turn("idle");
  expect(late.doc().text).toBe("周末去上海，不对，北京。");
  await Bun.sleep(5);
  expect(late.mended).toEqual([[said]]);

  const sent = corrected("c7", [said]);
  sent.heard("周末去上海，不对，北京。");
  sent.d.send(false);
  sent.turn("idle");
  await Bun.sleep(5);
  expect([sent.asked.length, sent.b.sent.length]).toEqual([0, 1]);
});
