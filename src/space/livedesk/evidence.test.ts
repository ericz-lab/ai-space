import { describe, expect, test } from "bun:test";
import { callKey, compare, decodeGray, ELSEWHERE_MIN_SHARE, EvidenceError, type Gray, grayOfPng, isScrollCall, noiseMask, PIXEL_NOISE, pointerBox, provedByTool, REGION_MIN_PX, SCREEN_MIN_PX, SCROLL_REGION_MIN_PX, sameCall, settleKindOf, shareWords, unionMask } from "./evidence.ts";

/** A zlib stream (PNG's IDAT): `Bun.deflateSync` writes raw deflate, so the header and the Adler-32 are added here. */
function zlib(raw: Uint8Array<ArrayBuffer>): Uint8Array {
  let a = 1;
  let b = 0;
  for (const v of raw) {
    a = (a + v) % 65521;
    b = (b + a) % 65521;
  }
  const body = Bun.deflateSync(raw);
  const out = new Uint8Array(body.length + 6);
  out.set([0x78, 0x01]);
  out.set(body, 2);
  new DataView(out.buffer).setUint32(body.length + 2, ((b << 16) | a) >>> 0);
  return out;
}

/** A PNG of `channels` (1 grey, 3 RGB) whose rows are written with `filter` (0 to 4), as an encoder may. */
function png(w: number, h: number, value: (x: number, y: number, c: number) => number, channels: 1 | 3 = 3, filter = 0): Uint8Array {
  const stride = w * channels;
  const rows: Uint8Array[] = [];
  for (let y = 0; y < h; y++) {
    const r = new Uint8Array(stride);
    for (let x = 0; x < w; x++) for (let c = 0; c < channels; c++) r[x * channels + c] = value(x, y, c);
    rows.push(r);
  }
  const raw = new Uint8Array(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    const cur = rows[y]!;
    const prev = y ? rows[y - 1]! : new Uint8Array(stride);
    raw[y * (stride + 1)] = filter;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels]! : 0;
      const b = prev[i]!;
      const c = i >= channels ? prev[i - channels]! : 0;
      const p = a + b - c;
      const pred = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? (Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c) : 0;
      raw[y * (stride + 1) + 1 + i] = (cur[i]! - pred) & 0xff;
    }
  }
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    dv.setUint32(8 + data.length, Bun.hash.crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr[8] = 8;
  ihdr[9] = channels === 1 ? 0 : 2;
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib(raw)), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const flat = (w: number, h: number, v = 200): Gray => ({ w, h, px: new Uint8Array(w * h).fill(v) });
const painted = (g: Gray, x0: number, y0: number, x1: number, y1: number, v: number): Gray => {
  const px = g.px.slice();
  for (let y = y0; y < y1; y++) px.fill(v, y * g.w + x0, y * g.w + x1);
  return { ...g, px };
};

describe("reading a picture as luminance", () => {
  test("every PNG row filter, grey and RGB", () => {
    for (const channels of [1, 3] as const)
      for (let filter = 0; filter <= 4; filter++) {
        const g = grayOfPng(png(17, 9, (x, y, c) => (x * 13 + y * 29 + c * 7) % 256, channels, filter));
        expect(g.w).toBe(17);
        expect(g.h).toBe(9);
        for (const [x, y] of [
          [0, 0],
          [16, 8],
          [5, 3],
        ] as const) {
          const v = (c: number) => (x * 13 + y * 29 + c * 7) % 256;
          expect(g.px[y * 17 + x]).toBe(channels === 1 ? v(0) : (v(0) * 77 + v(1) * 150 + v(2) * 29) >> 8);
        }
      }
  });

  test("a JPEG through Bun.Image, at its size or stretched to another", async () => {
    const jpeg = await new Bun.Image(png(64, 40, (x) => (x < 32 ? 20 : 230))).jpeg({ quality: 85 }).bytes();
    const g = await decodeGray(jpeg);
    expect([g.w, g.h]).toEqual([64, 40]);
    expect(g.px[20 * 64 + 5]!).toBeLessThan(60);
    expect(g.px[20 * 64 + 60]!).toBeGreaterThan(190);
    const small = await decodeGray(jpeg, { w: 32, h: 20 });
    expect([small.w, small.h]).toEqual([32, 20]);
    // The same picture twice: the same pixels (identical frames are no change).
    expect(compare(g, await decodeGray(jpeg)).changed).toBe(false);
  });

  test("bytes that are no picture are refused at once", async () => {
    await expect(decodeGray(new Uint8Array([1, 2, 3]))).rejects.toBeInstanceOf(EvidenceError);
    expect(() => grayOfPng(new Uint8Array([1, 2, 3]))).toThrow(EvidenceError);
  });
});

describe("comparing two pictures", () => {
  const a = flat(480, 300);

  test("identical, or within JPEG's noise: no change", () => {
    expect(compare(a, a)).toMatchObject({ comparable: true, changed: false, px: 0 });
    expect(compare(a, painted(a, 0, 0, 480, 300, 200 + PIXEL_NOISE)).changed).toBe(false);
  });

  test("a small change counts around the action point, the same far from it does not; a bigger one counts anywhere", () => {
    // A checkbox's tick: four pixels.
    const tick = painted(a, 240, 150, 242, 152, 0);
    expect(compare(a, tick, { at: { x: 0.5, y: 0.5 } })).toMatchObject({ changed: true, where: "around", regionPx: 4 });
    expect(compare(a, tick, { at: { x: 0.1, y: 0.1 } })).toMatchObject({ changed: false });
    expect(compare(a, tick).changed).toBe(false);
    expect(4).toBeGreaterThanOrEqual(REGION_MIN_PX);
    // A dialog elsewhere.
    const dialog = painted(a, 300, 200, 320, 220, 0);
    expect(compare(a, dialog, { at: { x: 0.1, y: 0.1 } })).toMatchObject({ changed: true, where: "elsewhere", px: 400, share: 400 / (480 * 300) });
    expect(400 / (480 * 300)).toBeGreaterThanOrEqual(ELSEWHERE_MIN_SHARE);
    // With no action point (keys), the same counts by pixels alone.
    expect(compare(a, painted(a, 300, 200, 310, 210, 0)).changed).toBe(true);
    expect(100).toBeGreaterThanOrEqual(SCREEN_MIN_PX);
  });

  test("a few pixels elsewhere are not a change of an action with a point: the 28 of a scroll that did nothing (2026-12-16)", () => {
    // 28 pixels far from the point (an animation the noise probe missed): under 0.1 % of the picture.
    const blip = painted(a, 400, 20, 407, 24, 0);
    expect(compare(a, blip, { at: { x: 0.1, y: 0.9 } })).toMatchObject({ changed: false, px: 28 });
    // The measured scroll of an inner box: 405 pixels around its point, 709 in all (0.48 %): a change, around.
    const scrolled = painted(painted(a, 20, 120, 40, 140, 0), 20, 141, 37, 160, 0);
    expect(compare(a, scrolled, { at: { x: 30 / 480, y: 140 / 300 }, scroll: true })).toMatchObject({ changed: true, where: "around" });
    // A scroll is judged by more around its point than a click: a caret's blink there is not a scroll.
    const caret = painted(a, 30, 140, 32, 150, 0);
    expect(compare(a, caret, { at: { x: 30 / 480, y: 140 / 300 } }).changed).toBe(true);
    expect(compare(a, caret, { at: { x: 30 / 480, y: 140 / 300 }, scroll: true }).changed).toBe(false);
    expect(20).toBeLessThan(SCROLL_REGION_MIN_PX);
    expect(shareWords(0.0048)).toBe("0.48% of the screen");
    expect(shareWords(0.024)).toBe("2.4% of the screen");
    expect(shareWords(0.35)).toBe("35% of the screen");
  });

  test("a call of scrolls only is judged as a scroll", () => {
    expect(isScrollCall({ name: "computer", args: { commands: "scroll 500 500 0 300\nwait 200" } })).toBe(true);
    expect(isScrollCall({ name: "computer", args: { commands: "scroll 500 500 0 300\nclick 1 1" } })).toBe(false);
    expect(isScrollCall({ name: "computer", args: { commands: "wait 200" } })).toBe(false);
    expect(isScrollCall({ name: "ui_act", args: { commands: "scroll 1 1 0 1" } })).toBe(false);
  });

  test("pictures of another size cannot be compared (the display changed): counted as a change", () => {
    expect(compare(a, flat(320, 200))).toMatchObject({ comparable: false, changed: true });
  });

  test("animation between two pictures before the action is masked, with a cell around it", () => {
    const spin1 = painted(a, 440, 10, 470, 40, 0);
    const spin2 = painted(a, 440, 10, 470, 40, 255);
    const mask = noiseMask(spin1, spin2);
    expect(mask).toBeDefined();
    expect(compare(spin1, spin2).changed).toBe(true);
    expect(compare(spin1, spin2, { mask }).changed).toBe(false);
    // A change next to it, one cell off, is masked too; one well away is not.
    expect(compare(spin1, painted(spin2, 433, 10, 440, 40, 0), { mask }).changed).toBe(false);
    expect(compare(spin1, painted(spin2, 100, 100, 120, 120, 0), { mask }).changed).toBe(true);
    expect(noiseMask(a, a)).toBeUndefined();
    expect(unionMask(mask, undefined)).toBe(mask);
  });

  test("the real pointer's box at the point it clicked is left out (the foreground)", () => {
    const withPointer = painted(a, 240, 150, 245, 158, 0);
    expect(compare(a, withPointer, { at: { x: 0.5, y: 0.5 } }).changed).toBe(true);
    expect(compare(a, withPointer, { at: { x: 0.5, y: 0.5 }, ignore: [pointerBox({ x: 0.5, y: 0.5 })] }).changed).toBe(false);
  });
});

describe("settling and the repeat guard", () => {
  test("the kind of settle a call needs: its slowest line", () => {
    expect(settleKindOf({ name: "computer", args: { commands: 'click 10 10\ntype "x"' } })).toBe("click");
    expect(settleKindOf({ name: "computer", args: { commands: 'type "x"\npath 10 10 20 20 30 10' } })).toBe("click");
    expect(settleKindOf({ name: "computer", args: { commands: 'type "x"\nkey enter' } })).toBe("enter");
    expect(settleKindOf({ name: "computer", args: { commands: "key cmd+return" } })).toBe("enter");
    expect(settleKindOf({ name: "computer", args: { commands: "key cmd+s" } })).toBe("key");
    expect(settleKindOf({ name: "computer", args: { commands: "key tab enter" } })).toBe("enter");
    expect(settleKindOf({ name: "computer", args: { commands: 'type "hello\\n"' } })).toBe("enter");
    expect(settleKindOf({ name: "computer", args: { commands: 'type "C:\\\\new"' } })).toBe("type");
    expect(settleKindOf({ name: "computer", args: { commands: 'replace "x"' } })).toBe("type");
    expect(settleKindOf({ name: "computer", args: { commands: 'type "hello"' } })).toBe("type");
    expect(settleKindOf({ name: "ui_act", args: { ref: "@s1:e1", action: "setValue" } })).toBe("setValue");
    expect(settleKindOf({ name: "ui_act", args: { ref: "@s1:e1", action: "confirm" } })).toBe("enter");
    expect(settleKindOf({ name: "ui_act", args: { ref: "@s1:e1", action: "press" } })).toBe("click");
    expect(settleKindOf({ name: "open_app", args: { name: "TextEdit" } })).toBe("app");
    expect(settleKindOf({ name: "desk", args: { action: "show_desktop" } })).toBe("app");
  });

  test("the same action: clicks within 8 on the grid, spaces and case aside; typed text exact; a ref without its snapshot", () => {
    const k = (commands: string) => callKey({ name: "computer", args: { commands } });
    expect(sameCall(k("click 500 500"), k("  CLICK  504 497 "))).toBe(true);
    expect(sameCall(k("click 500 500"), k("click 509 500"))).toBe(false);
    expect(sameCall(k("click 500 500"), k("double 500 500"))).toBe(false);
    expect(sameCall(k('type "Hello"'), k('type "Hello"'))).toBe(true);
    expect(sameCall(k('type "Hello"'), k('type "hello"'))).toBe(false);
    expect(sameCall(k("click 500 500\nkey enter"), k("click 500 500"))).toBe(false);
    expect(sameCall(callKey({ name: "computer", args: { commands: "click 5 5", app: "Safari" } }), k("click 5 5"))).toBe(false);
    expect(sameCall(callKey({ name: "computer", args: { commands: "click 5 5", app: "Safari" } }), callKey({ name: "computer", args: { app: "safari", commands: "click 5 5" } }))).toBe(true);
    // The same click again from a later rung of the click ladder is another action.
    expect(sameCall(callKey({ name: "computer", args: { commands: "click 5 5", from: "private" } }), k("click 5 5"))).toBe(false);
    expect(sameCall(k('click 470 175 "Show 70 posts"'), k('click 472 171 "Show 70 posts"'))).toBe(true);
    const app = () => "TextEdit";
    const ref = (r: string, action = "press") => callKey({ name: "ui_act", args: { ref: r, action } }, app);
    expect(sameCall(ref("@s3:e7"), ref("@s4:e7"))).toBe(true);
    expect(sameCall(ref("@s3:e7"), ref("@s3:e8"))).toBe(false);
    expect(sameCall(ref("@s3:e7"), ref("@s3:e7", "showMenu"))).toBe(false);
    expect(sameCall(callKey({ name: "desk", args: { action: "hide", app: "Mail" } }), callKey({ name: "desk", args: { app: "Mail", action: "hide" } }))).toBe(true);
  });

  test("what the tools prove themselves", () => {
    expect(provedByTool({ ok: true, readBack: { length: 3, equals: true } })).toBe(true);
    expect(provedByTool({ ok: true, readBack: { length: 3, equals: false } })).toBe(false);
    expect(provedByTool({ ok: true, changed: true })).toBe(true);
    expect(provedByTool({ ok: true, changed: false })).toBe(false);
    expect(provedByTool({ ok: true, changed: "nothing in the content" })).toBe(false);
    expect(provedByTool("ok")).toBe(false);
  });
});
