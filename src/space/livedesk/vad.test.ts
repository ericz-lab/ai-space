import { describe, expect, test } from "bun:test";
import { Endpointer, MIN_VOICE_RMS, nextFloor, rms, VAD_BYTES_PER_MS, type VadEvent, voiced } from "./vad.ts";

/** `ms` of 16 kHz PCM: a 300 Hz tone at `amp`, or silence. */
function pcm(ms: number, amp = 0): Uint8Array {
  const n = ms * 16;
  const s = new Int16Array(n);
  for (let i = 0; i < n; i++) s[i] = Math.round(Math.sin((2 * Math.PI * 300 * i) / 16_000) * amp);
  return new Uint8Array(s.buffer);
}

/** Feeds `ms` of audio in 100 ms pieces; the events in order. */
function feed(e: Endpointer, ms: number, amp = 0): VadEvent[] {
  const out: VadEvent[] = [];
  for (let t = 0; t < ms; t += 100) out.push(...e.push(pcm(Math.min(100, ms - t), amp)));
  return out;
}

const ends = (events: VadEvent[]) => events.filter((x): x is Extract<VadEvent, { type: "end" }> => x.type === "end");
const tuning = { startMs: 200, endSilenceMs: 800, preRollMs: 300, maxMs: 60_000 };

describe("the energy detector", () => {
  test("rms of a tone and of silence; voiced over the floor and the minimum", () => {
    expect(rms(pcm(100))).toBe(0);
    expect(rms(pcm(100, 1000))).toBeCloseTo(1000 / Math.SQRT2, -1);
    expect(voiced(1000, 100)).toBe(true);
    expect(voiced(1000, 400)).toBe(false);
    expect(voiced(MIN_VOICE_RMS - 1, 10)).toBe(false);
  });

  test("the floor falls quickly to quiet, follows non-speech, creeps under speech", () => {
    expect(nextFloor(100, 0, false)).toBe(70);
    expect(nextFloor(100, 200, false)).toBeCloseTo(105);
    expect(nextFloor(100, 3000, true)).toBeCloseTo(102.9);
    expect(nextFloor(20, 0, false)).toBe(20);
  });
});

describe("Endpointer", () => {
  test("silence starts nothing", () => {
    const e = new Endpointer(tuning);
    expect(feed(e, 5000)).toEqual([]);
    expect(e.inSpeech).toBe(false);
  });

  test("a tone burst: start after 200 ms of voice, end after the end silence, with 300 ms of pre-roll", () => {
    const e = new Endpointer(tuning);
    feed(e, 1000);
    const a = feed(e, 1000, 4000);
    expect(a).toEqual([{ type: "start", pcm: expect.any(Uint8Array) }]);
    // The pre-roll and the voice that started it.
    expect((a[0] as { pcm: Uint8Array }).pcm.byteLength / VAD_BYTES_PER_MS).toBe(300 + 200);
    expect(e.inSpeech).toBe(true);
    expect(e.voicedMs).toBe(1000);
    const b = feed(e, 1000);
    const [end] = ends(b);
    expect(end).toBeDefined();
    expect(end!.capped).toBe(false);
    // 300 ms before the voice, the voice, and the 800 ms of silence that ended it.
    expect(end!.pcm.byteLength / VAD_BYTES_PER_MS).toBe(300 + 1000 + 800);
    expect(end!.voicedMs).toBe(1000);
    expect(e.inSpeech).toBe(false);
  });

  test("a click shorter than the start is no utterance", () => {
    const e = new Endpointer(tuning);
    feed(e, 500);
    expect(feed(e, 100, 4000)).toEqual([]);
    expect(feed(e, 3000)).toEqual([]);
  });

  test("a pause shorter than the end silence stays inside the utterance", () => {
    const e = new Endpointer(tuning);
    feed(e, 500);
    const events = [...feed(e, 600, 4000), ...feed(e, 500), ...feed(e, 600, 4000), ...feed(e, 900)];
    const all = ends(events);
    expect(all.length).toBe(1);
    expect(all[0]!.pcm.byteLength / VAD_BYTES_PER_MS).toBe(300 + 600 + 500 + 600 + 800);
    expect(all[0]!.voicedMs).toBe(1200);
  });

  test("the 60 s cap sends the utterance as it is and listens on", () => {
    const e = new Endpointer({ ...tuning, maxMs: 2000 });
    feed(e, 300);
    const events = feed(e, 3000, 4000);
    const [cut] = ends(events);
    expect(cut!.capped).toBe(true);
    expect(cut!.pcm.byteLength / VAD_BYTES_PER_MS).toBe(2000);
    // The rest of the voice starts a new utterance.
    expect(events.filter((x) => x.type === "start").length).toBe(2);
  });

  test("pre-roll: at most about 300 ms of what came before, also from one long piece", () => {
    const e = new Endpointer(tuning);
    e.push(pcm(2000));
    feed(e, 300, 4000);
    const [end] = ends(feed(e, 800));
    expect(end!.pcm.byteLength / VAD_BYTES_PER_MS).toBe(300 + 300 + 800);
  });

  test("reset drops an utterance under way", () => {
    const e = new Endpointer(tuning);
    feed(e, 500, 4000);
    e.reset();
    expect(e.inSpeech).toBe(false);
    expect(ends(feed(e, 1000))).toEqual([]);
  });
});
