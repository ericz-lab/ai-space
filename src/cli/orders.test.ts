import { describe, expect, test } from "bun:test";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

/** `space orders import` (docs/cli.md#orders): the Space reads the source; the command prints the counts and what it skipped. */

const env = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_URL: "http://127.0.0.1:8711" };
const report = { kind: "hive", from: "/tmp/hive/hive.db", dryRun: true, added: { topics: 2, orders: 5, pictures: 1, transcripts: 2 }, matched: 1, unchanged: 0, skipped: [{ item: "hive decree (hive's machine)#8", reason: "hive kept no text of it" }] };

describe("space orders import", () => {
  test("sends the kind, an absolute --from and the flags; prints a count per kind and each skipped item", async () => {
    const r = await runCli(["orders", "import", "hive", "--from", "/tmp/hive/hive.db", "--hive-machine", "david", "--dry-run"], (t) => t.scripted.reply({ status: 200, body: { ok: true, report } }), { env });
    expect(r.code).toBe(EXIT.ok);
    expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/orders/import", body: { kind: "hive", from: "/tmp/hive/hive.db", hiveMachine: "david", dryRun: true } });
    expect(r.out[0]).toBe("Dry run: nothing written. hive from /tmp/hive/hive.db:");
    expect(r.out).toContain("  orders would add:      5");
    expect(r.out.at(-1)).toBe("    hive decree (hive's machine)#8: hive kept no text of it");
  });

  test("hive needs --from; only decree or hive", async () => {
    expect((await runCli(["orders", "import", "hive"], () => {}, { env })).code).toBe(EXIT.usage);
    expect((await runCli(["orders", "import", "tasks"], () => {}, { env })).code).toBe(EXIT.usage);
  });
});

describe("space orders schedule", () => {
  const view = { id: 3, title: "Morning brief", text: "Summarise my inbox", to: null, model: null, schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "Asia/Seoul" }, into: "new", topicId: null, enabled: true, createdAt: "2026-12-07T00:00:00.000Z", lastAt: null, nextAt: "2099-12-08T00:00:00.000Z", lastOrderId: null };

  test("add sends one schedule with its zone; ls lists them; run and rm name the id", async () => {
    const added = await runCli(["orders", "schedule", "add", "--title", "Morning brief", "--text", "Summarise my inbox", "--cron", "0 9 * * 1-5", "--tz", "Asia/Seoul", "--to", "engineer", "--same"], (t) => t.scripted.reply({ status: 201, body: { ok: true, schedule: view } }), { env });
    expect(added.code).toBe(EXIT.ok);
    expect(added.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/orders/schedules", body: { title: "Morning brief", text: "Summarise my inbox", schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "Asia/Seoul" }, to: "engineer", into: "same", enabled: true } });
    expect(added.out[0]).toStartWith("Schedule #3 added: cron 0 9 * * 1-5 Asia/Seoul, next ");
    const every = await runCli(["orders", "schedule", "add", "--title", "t", "--text", "x", "--every", "2h"], (t) => t.scripted.reply({ status: 201, body: { ok: true, schedule: { ...view, schedule: { kind: "every", everyMs: 7_200_000 } } } }), { env });
    expect(every.calls[0]!.body).toMatchObject({ schedule: { kind: "every", everyMs: 7_200_000 }, into: "new" });
    const ls = await runCli(["orders", "schedule", "ls"], (t) => t.scripted.reply({ status: 200, body: { ok: true, schedules: [view] } }), { env });
    expect(ls.out[0]).toMatch(/^ID\s+TITLE\s+TO\s+WHEN\s+INTO\s+NEXT\s+LAST$/);
    expect(ls.out[1]).toMatch(/^ 3\s+Morning brief\s+director\s+cron 0 9 \* \* 1-5 Asia\/Seoul\s+new\s+in /);
    const run = await runCli(["orders", "schedule", "run", "3"], (t) => t.scripted.reply({ status: 200, body: { ok: true, order: { id: 9, label: "Order #9", topic: 4 } } }), { env });
    expect(run.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/orders/schedules/3/run" });
    expect(run.out).toEqual(["Order #9 given in topic 4"]);
    const rm = await runCli(["orders", "schedule", "rm", "3", "--yes"], (t) => t.scripted.reply({ status: 200, body: { ok: true } }), { env });
    expect(rm.calls[0]).toMatchObject({ method: "DELETE", url: "http://127.0.0.1:8711/api/orders/schedules/3" });
  });

  test("a cron needs --tz; exactly one of --cron, --at, --every; a known action", async () => {
    for (const argv of [["add", "--title", "t", "--text", "x", "--cron", "0 9 * * *"], ["add", "--title", "t", "--text", "x"], ["add", "--title", "t", "--text", "x", "--at", "2026-12-08T09:00:00Z", "--every", "1h"], ["add", "--text", "x", "--every", "1h"], ["rm", "x", "--yes"], ["later"]]) {
      expect((await runCli(["orders", "schedule", ...argv], () => {}, { env })).code).toBe(EXIT.usage);
    }
  });
});
