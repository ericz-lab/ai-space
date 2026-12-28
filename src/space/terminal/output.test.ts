import { describe, expect, test } from "bun:test";
import { RecentOutput, ScreenModes } from "./output.ts";

const enc = new TextEncoder();
const text = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b) : undefined);
const modesOf = (...parts: string[]) => {
  const m = new ScreenModes();
  for (const p of parts) m.feed(enc.encode(p));
  return m.sequence();
};

describe("screen modes", () => {
  test("what is on is said again, the alternate screen first; what is back at its start is not", () => {
    expect(modesOf("plain \x1b[1;31mred\x1b[0m text\n")).toBe("");
    expect(modesOf("\x1b[?1h\x1b=\x1b[?2004h\x1b[?1049h\x1b[?25l")).toBe("\x1b[?1049h\x1b[?1h\x1b[?25l\x1b[?2004h\x1b=");
    expect(modesOf("\x1b[?1049h\x1b[?25l", "\x1b[?25h\x1b[?1049l")).toBe("");
    expect(modesOf("\x1b[?1000;1006h")).toBe("\x1b[?1000h\x1b[?1006h");
    expect(modesOf("\x1b[?1049h\x1b=\x1bc")).toBe("");
    // A synchronized update that was cut would leave the screen frozen.
    expect(modesOf("\x1b[?2026h")).toBe("");
  });

  test("a sequence cut between two chunks, and one inside a title, are read right", () => {
    expect(modesOf("\x1b", "[", "?10", "49h")).toBe("\x1b[?1049h");
    expect(modesOf("\x1b]0;a title [?1049h\x07")).toBe("");
    expect(modesOf("\x1b]0;a title\x1b\\\x1b[?1h")).toBe("\x1b[?1h");
  });
});

describe("recent output", () => {
  test("a viewer gets exactly what it missed while it is kept", () => {
    const o = new RecentOutput(10);
    for (const s of ["abc", "defg", "hij"]) o.push(enc.encode(s));
    expect([o.start, o.end]).toEqual([0, 10]);
    expect(text(o.since(0))).toBe("abcdefghij");
    expect(text(o.since(4))).toBe("efghij");
    expect(text(o.since(10))).toBe("");
    o.push(enc.encode("KL"));
    expect([o.start, o.end]).toEqual([2, 12]);
    expect(o.since(1)).toBeUndefined();
    expect(text(o.since(2))).toBe("cdefghijKL");
    expect(o.since(13)).toBeUndefined(); // a client that claims more than there was
    expect(o.since(-1)).toBeUndefined();
    expect(o.since(2.5)).toBeUndefined();
  });

  test("a chunk larger than what is kept leaves its end", () => {
    const o = new RecentOutput(4);
    o.push(enc.encode("one\n"));
    o.push(enc.encode("0123456789"));
    expect([o.start, o.end, text(o.since(10))]).toEqual([10, 14, "6789"]);
  });

  test("a clean start begins at a line, never inside a sequence or a character, with the modes of that place", () => {
    const o = new RecentOutput(24);
    o.push(enc.encode("\x1b[?1049h\x1b[?1h early "));
    o.push(enc.encode("\x1b[38;5;200mstill this line\nnext \x1b[?1l line"));
    const r = o.recent();
    expect(text(r.bytes)).toBe("next \x1b[?1l line");
    // The change of ?1 comes after the start, so it was still on there.
    expect(r.modes).toBe("\x1b[?1049h\x1b[?1h");
    expect(r.offset).toBe(o.end - r.bytes.length);

    const wide = new RecentOutput(8);
    wide.push(enc.encode("中文字符")); // 12 bytes: the cut falls inside a character
    expect(text(wide.recent().bytes)).toBe("字符");

    const all = new RecentOutput(100);
    all.push(enc.encode("no newline yet"));
    expect(all.recent()).toMatchObject({ offset: 0, modes: "" });
    expect(text(all.recent().bytes)).toBe("no newline yet");
  });

  test("many small chunks stay cheap and whole", () => {
    const o = new RecentOutput(5000);
    let all = "";
    for (let i = 0; i < 9000; i++) {
      const c = String.fromCharCode(97 + (i % 26));
      all += c;
      o.push(enc.encode(c));
    }
    expect(text(o.since(o.start))).toBe(all.slice(-5000));
  });
});
