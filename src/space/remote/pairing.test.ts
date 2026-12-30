import { expect, test } from "bun:test";
import { deviceFromAgent, PAIRING_MS, PairingBook } from "./pairing.ts";

const book = () => {
  let now = 1000; const made: string[] = [];
  return { made, pass: (ms: number) => { now += ms; }, b: new PairingBook({ addDevice: (n) => { made.push(n); return `spd_${n}`; }, now: () => now }) };
};

test("a code and a claim are both over after five minutes, and an answer too late lets nobody in", () => {
  const { b, pass, made } = book();
  const a = b.start(), c = b.start();
  const claim = b.claim(c.code, "Phone")!;
  pass(PAIRING_MS);
  expect(b.claim(a.code, "Phone")).toBeUndefined();
  expect(b.view(a.id)?.state).toBe("expired");
  expect(b.decide(c.id, true)).toBe(false);
  expect(b.outcome(claim.claim)).toEqual({ state: "expired" });
  expect(made).toEqual([]);
});

test("nobody is let in on a code no phone took, and a refused one stays out", () => {
  const { b, made } = book();
  const a = b.start();
  expect(b.decide(a.id, true)).toBe(false);
  expect(b.claim("wrong", "x")).toBeUndefined();
  const { claim } = b.claim(a.code, "x")!;
  expect(b.decide(a.id, false)).toBe(true);
  expect(b.decide(a.id, true)).toBe(false);
  expect(b.outcome(claim)).toEqual({ state: "refused" });
  expect(made).toEqual([]);
});

test("a phone's name for itself is one short line", () => {
  const { b, made } = book();
  const a = b.start();
  b.claim(a.code, `  My\n\u202Ephone ${"x".repeat(100)}`);
  b.decide(a.id, true);
  expect(made[0]).toMatch(/^My phone x+$/);
  expect(made[0]!.length).toBe(60);
  expect(deviceFromAgent("Mozilla/5.0 (Linux; Android 16; Pixel) Chrome/140 Mobile Safari/537.36")).toBe("Android · Chrome");
  expect(deviceFromAgent("curl/8")).toBe("Device");
});
