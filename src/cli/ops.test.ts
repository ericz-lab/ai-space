import { expect, test } from "bun:test";
import type { OpsAnswer } from "../space/ops/types.ts";
import { runCli } from "./testing.ts";

const view = { watching: 3, problems: [], recent: [], inspections: [], backups: true, outbound: true };
const disk = { id: 1, check: "host:disk", kind: "host" as const, app: "host", name: "disk", code: "host_disk", detail: "The data disk is 97% full", openedAt: "2026-12-20T00:00:00.000Z" };
const body: OpsAnswer = {
  ok: true, name: "mac", ...view, scannedAt: "2026-12-26T00:00:00.000Z", asOf: "2026-12-26T00:00:00.000Z",
  settings: { notify: true, diskPercent: 90, memoryPercent: 95, cpuPercent: 90 },
  machines: [
    { name: "david", health: "ok", sleeps: false, ops: { ...view, problems: [disk], resources: { sampledAt: "", disk: { usedBytes: 97, totalBytes: 100, percent: 97 } } } },
    { name: "laptop", health: "down", sleeps: true },
  ],
};
const reply = (t: Parameters<NonNullable<Parameters<typeof runCli>[1]>>[0]) => t.scripted.reply({ status: 200, body });

test("ops lists every machine and every open problem, a peer's under the peer's name", async () => {
  const r = await runCli(["ops"], reply);
  expect(r.code).toBe(0);
  expect(r.calls[0]).toMatchObject({ method: "GET", url: expect.stringMatching(/\/api\/ops$/) });
  expect(r.out.find((l) => l.startsWith("david "))).toMatch(/up +1 +- +- +97%/);
  expect(r.out.find((l) => l.startsWith("laptop "))).toMatch(/down \(may sleep\) +-/);
  expect(r.out.find((l) => l.startsWith("david/host:disk "))).toContain("The data disk is 97% full");
  expect(JSON.parse((await runCli(["ops", "--json"], reply)).out.join("\n"))).toMatchObject({ name: "mac", machines: [{ name: "david" }, { name: "laptop" }] });
});

test("ops ignore, sleeps and set send what they name", async () => {
  const sent = async (argv: string[]) => {
    const { method, url, body: b } = (await runCli(["ops", ...argv], reply)).calls[0]!;
    return [method, new URL(url).pathname, typeof b === "string" ? JSON.parse(b) : b];
  };
  expect(await sent(["ignore", "david/host:disk"])).toEqual(["PATCH", "/api/ops/checks", { check: "david/host:disk", ignored: true }]);
  expect(await sent(["sleeps", "laptop", "--off"])).toEqual(["PATCH", "/api/ops/checks", { check: "peer:laptop", sleeps: false }]);
  expect(await sent(["set", "--notify", "off", "--disk", "85"])).toEqual(["PATCH", "/api/ops/settings", { notify: false, diskPercent: 85 }]);
  for (const argv of [["ignore"], ["set", "--notify", "maybe"], ["set", "--disk", "lots"], ["sleeps"]]) expect((await runCli(["ops", ...argv])).code).toBe(2);
});
