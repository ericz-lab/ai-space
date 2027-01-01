import { expect, test } from "bun:test";
import { deviceFromAgent, PAIRING_MS, PairingBook } from "./pairing.ts";

const book = () => {
  let now = 1000; const made: string[] = [];
  return { made, pass: (ms: number) => { now += ms; }, b: new PairingBook({ addDevice: (n) => { made.push(n); return `spd_${n}`; }, now: () => now }) };
};

const MINE = "m".repeat(44), OTHER = "o".repeat(44);

test("a code and a claim are both over after five minutes, and an answer too late lets nobody in", () => {
  const { b, pass, made } = book();
  const a = b.start(), c = b.start();
  expect(b.claim(c.code, MINE, "Phone")?.number).toMatch(/^\d{4}$/);
  pass(PAIRING_MS);
  expect(b.claim(a.code, OTHER, "Phone")).toBeUndefined();
  expect(b.view(a.id)?.state).toBe("expired");
  expect(b.decide(c.id, true)).toBe(false);
  expect(b.outcome(MINE)).toEqual({ state: "expired" });
  expect(made).toEqual([]);
});

test("nobody is let in on a code no phone took, and a refused one stays out", () => {
  const { b, made } = book();
  const a = b.start();
  expect(b.decide(a.id, true)).toBe(false);
  expect(b.claim("wrong", MINE, "x")).toBeUndefined();
  for (const weak of ["", "short", "x".repeat(65), `${"x".repeat(40)} `]) expect(b.claim(a.code, weak, "x")).toBeUndefined();
  expect(b.claim(a.code, MINE, "x")).toBeDefined();
  expect(b.decide(a.id, false)).toBe(true);
  expect(b.decide(a.id, true)).toBe(false);
  expect(b.outcome(MINE)).toEqual({ state: "refused" });
  expect(made).toEqual([]);
});

test("a phone whose network lost an answer asks again and gets the same; nobody else gets in on its code", () => {
  const { b, pass, made } = book();
  const a = b.start();
  const first = b.claim(a.code, MINE, "Phone")!;
  expect(b.claim(a.code, MINE, "Phone")).toEqual(first);
  expect(b.claim(a.code, OTHER, "Thief")).toBeUndefined();
  expect(b.view(a.id)).toMatchObject({ state: "claimed", device: "Phone", number: first.number });
  b.decide(a.id, true);
  expect(b.outcome(OTHER)).toEqual({ state: "expired" });
  // The minute runs from the first time it was given out, however long the phone took to ask.
  pass(90_000);
  expect(b.outcome(MINE)).toEqual({ state: "approved", token: "spd_Phone" });
  pass(59_999);
  expect(b.outcome(MINE)).toEqual({ state: "approved", token: "spd_Phone" });
  pass(1);
  expect(b.outcome(MINE)).toEqual({ state: "expired" });
  expect(b.view(a.id)?.state).toBe("approved");
  expect(made).toEqual(["Phone"]);
});

test("a phone's name for itself is one short line", () => {
  const { b, made } = book();
  const a = b.start();
  b.claim(a.code, MINE, `  My\n\u202Ephone ${"x".repeat(100)}`);
  b.decide(a.id, true);
  expect(made[0]).toMatch(/^My phone x+$/);
  expect(made[0]!.length).toBe(60);
  expect(deviceFromAgent("Mozilla/5.0 (Linux; Android 16; Pixel) Chrome/140 Mobile Safari/537.36")).toBe("Android · Chrome");
  expect(deviceFromAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140 Safari/537.36 AISpaceDesktop/0.6.4")).toBe("Mac · AI Space");
  expect(deviceFromAgent("AISpaceMobile/1.4 (iPhone)")).toBe("iPhone · AI Space");
  expect(deviceFromAgent("AISpaceMobile/1.4 (Android)")).toBe("Android · AI Space");
  expect(deviceFromAgent("curl/8")).toBe("Device");
});
