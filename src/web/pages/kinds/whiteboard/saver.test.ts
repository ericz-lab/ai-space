import { describe, expect, test } from "bun:test";
import { Saver, type SaveResult } from "./saver.ts";

/** A saver whose sends are answered by hand; nothing is sent by itself but by `flush`, `keep` or a given delay. */
function setup(delay = 60_000) {
  const states: string[] = [];
  const sent: { base: string; apart: boolean; answer(r: SaveResult): void; fail(): void }[] = [];
  const saver = new Saver({
    rev: "r0", delay, retry: 60_000,
    send: (base, apart) => new Promise((ok, no) => sent.push({ base, apart, answer: ok, fail: () => no(new Error("offline")) })),
    onState: (s) => states.push(s),
  });
  return { saver, sent, states };
}
const done = (rev: string): SaveResult => ({ rev, updatedAt: `at ${rev}` });

describe("saving a board as it is changed", () => {
  test("each save goes over the one before it; nothing to save sends nothing", async () => {
    const { saver, sent, states } = setup();
    await saver.flush();
    expect(sent).toHaveLength(0);
    saver.touch();
    const first = saver.flush();
    sent[0]!.answer(done("r1"));
    await first;
    expect([saver.rev, saver.at, saver.dirty]).toEqual(["r1", "at r1", false]);
    expect(states).toEqual(["waiting", "saving", "saved"]);
    saver.touch();
    const second = saver.flush();
    expect(sent[1]!.base).toBe("r1");
    sent[1]!.answer(done("r2"));
    await second;
    saver.stop();
  });

  test("a change made while saving is not taken for saved, and is sent after it", async () => {
    const { saver, sent } = setup();
    saver.touch();
    const first = saver.flush();
    saver.touch();
    sent[0]!.answer(done("r1"));
    await first;
    expect([saver.state, saver.dirty]).toEqual(["waiting", true]);
    const second = saver.flush();
    sent[1]!.answer(done("r2"));
    await second;
    expect([sent.length, sent[1]!.base, saver.dirty]).toEqual([2, "r1", false]);
    saver.stop();
  });

  test("two flushes that waited for the same save send the next one once", async () => {
    const { saver, sent } = setup();
    saver.touch();
    const first = saver.flush();
    saver.touch();
    const both = [saver.flush(), saver.flush()];
    sent[0]!.answer(done("r1"));
    await first;
    await Bun.sleep(1);
    expect(sent.map((s) => s.base)).toEqual(["r0", "r1"]);
    sent[1]!.answer(done("r2"));
    await Promise.all(both);
    expect([sent.length, saver.state]).toEqual([2, "saved"]);
    saver.stop();
  });

  test("a failed save keeps the change and can be sent again", async () => {
    const { saver, sent } = setup();
    saver.touch();
    const first = saver.flush();
    sent[0]!.fail();
    await first;
    expect([saver.state, saver.dirty, saver.rev]).toEqual(["failed", true, "r0"]);
    const again = saver.flush();
    sent[1]!.answer(done("r1"));
    await again;
    expect(saver.state).toBe("saved");
    saver.stop();
  });

  test("after a conflict nothing is sent until someone decides; keeping this board makes a version of its own", async () => {
    const { saver, sent } = setup();
    saver.touch();
    const first = saver.flush();
    sent[0]!.answer("conflict");
    await first;
    saver.touch();
    await saver.flush();
    expect([sent.length, saver.state]).toEqual([1, "conflict"]);
    const kept = saver.keep("theirs");
    expect([sent[1]!.base, sent[1]!.apart]).toEqual(["theirs", true]);
    sent[1]!.answer(done("r2"));
    await kept;
    saver.touch();
    const next = saver.flush();
    expect(sent[2]!.apart).toBe(false);
    sent[2]!.answer(done("r3"));
    await next;
    saver.stop();
  });

  test("taking the page's board drops what was not saved", async () => {
    const { saver, sent } = setup();
    saver.touch();
    saver.conflict();
    saver.reset("theirs");
    await saver.flush();
    expect([sent.length, saver.rev, saver.dirty, saver.state]).toEqual([0, "theirs", false, "saved"]);
  });
});
