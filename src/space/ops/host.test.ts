import { expect, test } from "bun:test";
import { HostReader, cpuPercent, parseMeminfo, parseMemoryLevel, parseProcStat } from "./host.ts";

test("reads the kernel's figures, and refuses what is not one", () => {
  expect(parseProcStat("cpu  100 0 50 800 50 0 0 0 30 0\ncpu0 1 2 3 4\n")).toEqual({ idle: 850, total: 1000 });
  expect(parseProcStat("intr 1 2")).toBeUndefined();
  expect(parseMeminfo("MemTotal:       1000 kB\nMemFree: 10 kB\nMemAvailable:    400 kB\n")).toEqual({ total: 1_024_000, available: 409_600 });
  expect(parseMeminfo("MemTotal:       1000 kB\n")).toBeUndefined();
  expect(parseMemoryLevel("41\n")).toBe(41);
  expect(parseMemoryLevel("sysctl: unknown oid")).toBeUndefined();
});

test("the CPU share is of the time between two readings", () => {
  expect(cpuPercent({ idle: 100, total: 200 }, { idle: 150, total: 400 })).toBe(75);
  expect(cpuPercent({ idle: 100, total: 200 }, { idle: 100, total: 200 })).toBeUndefined();
  expect(cpuPercent({ idle: 100, total: 200 }, { idle: 90, total: 400 })).toBeUndefined();
});

test("this machine: no CPU share on the first reading, memory and disk within their totals", async () => {
  const r = await new HostReader(import.meta.dir).read(0);
  expect(r.cpu).toBeUndefined();
  expect(r.sampledAt).toBe("1970-01-01T00:00:00.000Z");
  for (const part of [r.memory!, r.disk!]) {
    expect(part.usedBytes).toBeLessThanOrEqual(part.totalBytes);
    expect(part.percent).toBeWithin(0, 100.1);
  }
});
