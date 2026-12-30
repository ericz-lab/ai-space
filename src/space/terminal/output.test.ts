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

  test("a clean start asks the terminal nothing again and copies nothing again; every other byte and every offset stays", () => {
    const o = new RecentOutput(1000);
    const acts = ["\x1b[c", "\x1b[>0c", "\x1b[=c", "\x1bZ", "\x1b[6n", "\x1b[?6n", "\x1b[5n", "\x1b[?2026$p", "\x1b[4$p", "\x1b[>q", "\x1b[>0q", "\x1b[?u", "\x1b[18t", "\x1b[14;2t", "\x1b]11;?\x07", "\x1b]10;?\x1b\\", "\x1b]4;1;?\x07", "\x1b]52;c;aGk=\x07", "\x1b]52;;aGk=\x1b\\", "\x1b]52;c;?\x07", "\x1bP$qm\x1b\\", "\x1bP+q544e\x1b\\"];
    const stays = ["\x1b[1;31mred\x1b[0m", "\x1b[>4;2m", "\x1b[2;5H", "\x1b[2 q", "\x1b[22;0;0t", "\x1b[!p", "\x1b]0;what now?\x07", "\x1b]11;#ffffff\x07", "\x1b]8;;https://a.b/?c\x07link\x1b]8;;\x07", "中文 ✅", "\x1b[>4n"];
    for (const [i, s] of acts.entries()) o.push(enc.encode(`${s}${stays[i % stays.length]}`));
    const r = o.recent();
    expect(r.bytes.length).toBe(o.end);
    expect(text(r.bytes)!.replaceAll("\0", "")).toBe(acts.map((_, i) => stays[i % stays.length]).join(""));
    // What a viewer missed was never answered: it gets that as it was.
    expect(text(o.since(0))).toContain("\x1b[6n");
  });

  test("a clean start switches focus reports on only when a program still wants them", () => {
    const recent = (...parts: string[]) => {
      const o = new RecentOutput(40);
      for (const p of parts) o.push(enc.encode(p));
      const { modes, bytes } = o.recent();
      return modes + text(bytes);
    };
    expect(recent("a\x1b[?1004hb\x1b[?1004lc")).toBe("a\x1b[?0000hb\x1b[?0000lc");
    expect(recent("\x1b[?1004h\x1b[?1004l\x1b[?2004;1004;1006h")).toBe("\x1b[?0000h\x1b[?0000l\x1b[?2004;1004;1006h");
    // Switched on before what is kept: with the modes, unless it went off since.
    const line = `${"x".repeat(38)}\n`;
    expect(recent("\x1b[?1004h", line, "on")).toBe("\x1b[?1004hon");
    expect(recent("\x1b[?1004h", line, "\x1b[?1004l")).toBe("\x1b[?0000l");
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
