import { expect, test as always } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STATUS_SOCKET } from "../space/remote/relay-host.ts";
import type { RelayStatus } from "../space/remote/relay.ts";
import { limitsIn } from "./relay.ts";
import { runCli } from "./testing.ts";

// The status is a socket file, which Windows does not have.
const test = always.skipIf(process.platform === "win32");

const GB = 1024 ** 3;
const status: RelayStatus = {
  zone: "relay.test", startedAt: new Date(Date.now() - 3 * 3600_000).toISOString(), memoryBytes: 90 * 1024 ** 2, heldBytes: 1024 ** 2,
  connections: { now: 12, most: 5000 }, streams: { now: 4, most: 2000 }, spaces: { connected: 1, places: 2, most: 500, waiting: 3 }, certificates: { free: 0, perWeek: 40 },
  month: { bytes: 12 * GB, most: 1000 * GB, until: new Date(Date.now() + 86_400_000).toISOString() }, turnedAway: { wait: 3, "no-such-space": 40 },
  each: [
    { label: "a".repeat(20), connected: true, streams: 4, networksToday: 2, bytes: GB, slow: false, since: "2026-12-01T00:00:00.000Z", seen: new Date().toISOString(), certified: true },
    { label: "b".repeat(20), connected: false, streams: 0, networksToday: 0, bytes: 11 * GB, slow: true, since: "2026-12-02T00:00:00.000Z", seen: new Date(Date.now() - 2 * 86_400_000 - 3_600_000).toISOString(), certified: true },
  ],
};

test("relay status shows how the relay stands, the busiest space first", async () => {
  const dir = await mkdtemp(join(tmpdir(), "s-"));
  const server = createServer((c) => c.end(`${JSON.stringify(status)}\n`));
  await new Promise<void>((done) => server.listen(join(dir, STATUS_SOCKET), done));
  try {
    const r = await runCli(["relay", "status", "--dir", dir]);
    expect([r.code, r.calls]).toEqual([0, []]);
    const out = r.out.join("\n");
    expect(out).toContain("1 connected, 2 of 500 places taken, 3 waiting");
    expect(out).toContain("12.0 GB of 1000.0 GB");
    expect(out).toContain("no-such-space 40, wait 3");
    expect(r.out.at(-2)).toMatch(/^b{20} +2d 1h ago +0 +0 +11\.0 GB +yes +yes +2026-12-02$/);
    expect(r.out.at(-1)).toMatch(/^a{20} +yes +4 +2 +1\.0 GB +no +yes +2026-12-01$/);
    expect(JSON.parse((await runCli(["relay", "status", "--dir", dir, "--json"])).out.join("\n"))).toEqual(status);
  } finally { server.close(); }
});

test("relay status says so when no relay runs there", async () => {
  const r = await runCli(["relay", "status", "--dir", await mkdtemp(join(tmpdir(), "s-"))]);
  expect(r.code).toBe(1);
  expect(r.err.join()).toContain("no relay answers at");
});

test("a limit is a name the relay knows and a number, with a unit where it is an amount", () => {
  expect(limitsIn(["spaces=200", "bytesPerMonth=1.5gb", "lineBytesPerSecond=512KB"])).toEqual({ spaces: 200, bytesPerMonth: 1.5 * GB, lineBytesPerSecond: 512 * 1024 });
  for (const bad of ["spaces", "spaces=", "spaces=-1", "spaces=0", "arrivals=5", "nothing=5", "spaces=5pb"]) expect(() => limitsIn([bad])).toThrow("--limit");
});
