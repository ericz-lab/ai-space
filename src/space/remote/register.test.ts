import { expect, test } from "bun:test";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Register, type RegisterLimits } from "./register.ts";
import { RELAY_LIMITS } from "./relay.ts";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, WEEK = 7 * DAY;
const START = Date.UTC(2026, 11, 10);
const label = (n: number) => n.toString(32).replace(/[01]/g, (d) => (d === "0" ? "y" : "z")).replace(/[89]/g, (d) => (d === "8" ? "w" : "x")).padStart(20, "a");
const nobody = { here: () => false };

async function register(limits: Partial<RegisterLimits> = {}, path?: string, at = START) {
  const clock = { now: at }, log: string[] = [];
  const r = await Register.open({ limits: { ...RELAY_LIMITS, newPerAddress: 1000, newPerDay: 1000, ...limits }, now: () => clock.now, log: (l) => log.push(l), ...(path ? { path } : {}) });
  return { r, clock, log };
}

test("one address gets so many new Spaces in a day, another is not touched, and a known one always gets in", async () => {
  const { r, clock } = await register({ newPerAddress: 2 });
  expect([1, 2, 3].map((n) => r.admit(label(n), "a", nobody)?.error)).toEqual([undefined, undefined, "address"]);
  expect(r.admit(label(4), "b", nobody)).toBeUndefined();
  expect(r.admit(label(1), "a", nobody)).toBeUndefined();
  clock.now += 13 * HOUR;
  expect(r.admit(label(3), "a", nobody)).toBeUndefined();
  expect(r.admit(label(5), "a", nobody)?.error).toBe("address");
  // Named by whoever runs the relay: no address and no day is counted.
  expect(r.admit(label(6), "a", { ...nobody, listed: true })).toBeUndefined();
});

test("a day takes so many new Spaces, and the next ones are told when", async () => {
  const { r, clock } = await register({ newPerDay: 4 });
  for (const n of [1, 2, 3, 4]) expect(r.admit(label(n), `${n}`, nobody)).toBeUndefined();
  expect(r.admit(label(5), "5", nobody)).toEqual({ error: "wait", at: new Date(START + 6 * HOUR).toISOString() });
  expect(r.admit(label(6), "6", nobody)).toEqual({ error: "wait", at: new Date(START + 12 * HOUR).toISOString() });
  clock.now += 6 * HOUR + MINUTE;
  // Both went silent for hours, so whoever asks now is first.
  expect(r.admit(label(6), "6", nobody)).toBeUndefined();
});

test("who has asked longest comes in first", async () => {
  const { r, clock } = await register({ newPerDay: 72, certificatesPerWeek: 1000 });
  for (let n = 0; n < 72; n++) r.admit(label(100 + n), `${n}`, nobody);
  expect(r.admit(label(1), "a", nobody)?.error).toBe("wait");
  expect(r.admit(label(2), "b", nobody)?.error).toBe("wait");
  clock.now += 21 * MINUTE;
  expect(r.admit(label(2), "b", nobody)?.error).toBe("wait");
  expect(r.admit(label(1), "a", nobody)).toBeUndefined();
  expect(r.waiting).toBe(1);
});

test("one address cannot fill the queue", async () => {
  const { r } = await register({ newPerDay: 1, newPerAddress: 2 });
  r.admit(label(1), "x", nobody);
  expect([2, 3, 4].map((n) => r.admit(label(n), "a", nobody)?.error)).toEqual(["wait", "wait", "address"]);
  expect(r.admit(label(2), "a", nobody)?.error).toBe("wait");
});

test("no more first certificates are promised than the week has, however late they are asked for", async () => {
  const { r, clock } = await register({ certificatesPerWeek: 5 });
  let admitted = 0, certified = 0;
  const asked: number[] = [], waiting: string[] = [];
  // Three weeks of 40 new Spaces a day, each asking for its certificate up to two days after it came in.
  for (let hour = 0; hour < 3 * 7 * 24; hour++) {
    clock.now = START + hour * HOUR;
    const l = label(1000 + hour);
    if (!r.admit(l, `${hour}`, nobody)) { admitted++; waiting.push(l); }
    if (hour % 48 === 47) for (const w of waiting.splice(0)) if (r.certify(w)) { certified++; asked.push(clock.now); }
    r.tidy(() => true);
  }
  expect(admitted).toBeGreaterThan(5);
  expect(certified).toBeGreaterThan(5);
  // A bucket of five that fills in a week: never more than it held and what came back since.
  for (const from of asked) for (const to of asked) if (to >= from) expect(asked.filter((t) => t >= from && t <= to).length).toBeLessThanOrEqual(5 + ((to - from) / WEEK) * 5 + 1e-6);
});

test("a renewal takes nothing from the week, and a Space that let its share go is told to wait", async () => {
  const { r, clock } = await register({ certificatesPerWeek: 1 });
  r.admit(label(1), "a", nobody);
  expect([r.certify(label(1)), r.certify(label(1)), r.free()]).toEqual([true, true, 0]);
  expect(r.admit(label(2), "b", nobody)).toEqual({ error: "wait", at: new Date(START + WEEK).toISOString() });
  clock.now += WEEK + MINUTE;
  expect(r.admit(label(2), "b", nobody)).toBeUndefined();
  // It asks for nothing for two days; the share goes to the next, and is gone when it asks after all.
  clock.now += 2 * DAY; r.tidy(() => true);
  expect(r.admit(label(3), "c", nobody)).toBeUndefined();
  expect([r.certify(label(2)), r.certify(label(3)), r.certify(label(9))]).toEqual([false, true, false]);
  expect(r.certify(label(1))).toBe(true);
});

test("a full relay gives the place of whoever is away longest, never of one that is here or was here lately", async () => {
  const { r, clock } = await register({ spaces: 3, awayDays: 30 });
  for (const n of [1, 2, 3]) { r.admit(label(n), `${n}`, nobody); r.certify(label(n)); clock.now += DAY; }
  const here = (l: string) => l === label(1);
  expect(r.admit(label(4), "4", { here })).toEqual({ error: "full" });
  clock.now = START + 40 * DAY;
  expect(r.admit(label(4), "4", { here })).toBeUndefined();
  expect([1, 2, 3, 4].map((n) => r.place(label(n)) !== undefined)).toEqual([true, false, true, true]);
});

test("a new Space that is refused for something else takes nobody's place", async () => {
  const { r, clock } = await register({ spaces: 2, newPerAddress: 1 });
  r.admit(label(1), "x", nobody); r.certify(label(1));
  clock.now += 40 * DAY;
  r.admit(label(2), "a", nobody); r.certify(label(2));
  expect(r.admit(label(3), "a", nobody)).toEqual({ error: "address" });
  expect(r.place(label(1))).toBeDefined();
  expect(r.admit(label(3), "b", nobody)).toBeUndefined();
  expect(r.place(label(1))).toBeUndefined();
});

test("who set nothing up is forgotten in a day, everybody else in half a year", async () => {
  const { r, clock } = await register();
  r.admit(label(1), "a", nobody); r.admit(label(2), "b", nobody); r.certify(label(2));
  clock.now += DAY + MINUTE; r.tidy(() => false);
  expect([r.place(label(1)), r.size]).toEqual([undefined, 1]);
  clock.now += 180 * DAY; r.tidy(() => false);
  expect(r.size).toBe(0);
});

test("the month's amount slows a Space down, and so does the relay's; both begin again with the month", async () => {
  const { r, clock } = await register({ bytesPerMonth: 100, relayBytesPerMonth: 150 });
  r.admit(label(1), "a", nobody); r.admit(label(2), "b", nobody);
  r.used(label(1), 99); expect(r.slow(label(1))).toBe(false);
  r.used(label(1), 1); expect([r.slow(label(1)), r.slow(label(2))]).toEqual([true, false]);
  r.used(label(2), 50); expect(r.slow(label(2))).toBe(true);
  expect(r.until()).toBe("2027-01-01T00:00:00.000Z");
  clock.now = Date.UTC(2027, 0, 1);
  expect([r.slow(label(1)), r.slow(label(2)), r.passed, r.place(label(1))?.bytes]).toEqual([false, false, 0, 0]);
});

test("a restart keeps places, amounts and the week's certificates, and writes no address", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "r-")), "spaces.json");
  const { r } = await register({ certificatesPerWeek: 2 }, path);
  r.admit(label(1), "203.0.113.9", nobody); r.certify(label(1)); r.used(label(1), 700);
  await r.save();
  expect(await Bun.file(path).text()).not.toContain("203.0.113");
  expect((await stat(path)).mode & 0o077).toBe(process.platform === "win32" ? 0o066 : 0);
  const { r: next, clock } = await register({ certificatesPerWeek: 2 }, path, START + HOUR);
  expect([next.place(label(1))?.bytes, next.passed, next.free()]).toEqual([700, 700, 1]);
  clock.now = Date.UTC(2027, 1, 1);
  expect(next.place(label(1))?.bytes).toBe(0);
  await Bun.write(path, "{");
  await expect(register({}, path)).rejects.toThrow("spaces.json");
});

test("a disk that takes nothing more is said once and costs only the counts", async () => {
  // A folder that is a file stands for every reason a write fails.
  const file = join(await mkdtemp(join(tmpdir(), "r-")), "file");
  await Bun.write(file, "");
  const { r, log } = await register({}, join(file, "spaces.json"));
  r.admit(label(1), "a", nobody);
  await r.save(); r.used(label(1), 5); await r.save();
  expect(log.filter((l) => l.includes("was not written")).length).toBe(1);
  expect(r.place(label(1))?.bytes).toBe(5);
});
