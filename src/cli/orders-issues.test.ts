import { describe, expect, test } from "bun:test";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

/** `space orders from-issue` and `space orders issues` (docs/cli.md, docs/orders.md#issues). */

const env = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_URL: "http://127.0.0.1:8711" };
const issue = { url: "https://github.com/acme/widgets/issues/12", repo: "acme/widgets", number: 12, title: "Export is broken" };
const topic = { id: 7, title: "widgets#12 Export is broken", mode: "plan", issue };

describe("space orders from-issue", () => {
  test("sends the issue as given, with --no-plan and --to; says what it opened or that the topic exists", async () => {
    const made = await runCli(["orders", "from-issue", "https://github.com/acme/widgets/issues/12"], (t) => t.scripted.reply({ status: 201, body: { ok: true, created: true, topic, order: { id: 30, label: "Order #30", url: "/#order=30", topic: 7 }, issue } }), { env });
    expect(made.code).toBe(EXIT.ok);
    expect(made.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/orders/from-issue", body: { issue: "https://github.com/acme/widgets/issues/12" } });
    expect(made.out).toEqual([`Topic 7 "widgets#12 Export is broken" opened from acme/widgets#12 (plan mode), Order #30`]);
    const again = await runCli(["orders", "from-issue", "acme/widgets#12", "--no-plan", "--to", "engineer"], (t) => t.scripted.reply({ status: 200, body: { ok: true, created: false, topic, order: null, issue } }), { env });
    expect(again.calls[0]!.body).toEqual({ issue: "acme/widgets#12", plan: false, to: "engineer" });
    expect(again.out).toEqual([`acme/widgets#12 already has topic 7 "widgets#12 Export is broken"; nothing new opened`]);
  });

  test("the issue is required, alone", async () => {
    expect((await runCli(["orders", "from-issue"], () => {}, { env })).code).toBe(EXIT.usage);
    expect((await runCli(["orders", "from-issue", "a/b#1", "c/d#2"], () => {}, { env })).code).toBe(EXIT.usage);
  });
});

describe("space orders issues", () => {
  const watch = { id: 2, repo: "acme/widgets", label: "space", plan: true, to: null, every: 10, enabled: true, createdAt: "2026-12-09T00:00:00.000Z", lastAt: null, nextAt: "2099-12-09T00:10:00.000Z", state: "signed-out", error: "gh is not signed in on this machine: run gh auth login", opened: 3, seen: 4 };

  test("add, ls, set, rm, poll", async () => {
    const added = await runCli(["orders", "issues", "add", "acme/widgets", "--label", "ready-to-implement", "--no-plan", "--to", "engineer", "--every", "30"], (t) => t.scripted.reply({ status: 201, body: { ok: true, watch: { ...watch, label: "ready-to-implement", plan: false, to: "engineer", every: 30 } } }), { env });
    expect(added.code).toBe(EXIT.ok);
    expect(added.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/orders/issues", body: { repo: "acme/widgets", label: "ready-to-implement", plan: false, to: "engineer", every: 30 } });
    expect(added.out).toEqual(["Watching #2 acme/widgets · label ready-to-implement · no plan mode · to engineer · every 30 min"]);
    const ls = await runCli(["orders", "issues", "ls"], (t) => t.scripted.reply({ status: 200, body: { ok: true, watches: [watch], gh: { state: "signed-out", detail: "gh is not signed in on this machine: run gh auth login" } } }), { env });
    expect(ls.out[0]).toBe("gh: gh is not signed in on this machine: run gh auth login");
    expect(ls.out[1]).toMatch(/^ID\s+REPOSITORY\s+LABEL\s+PLAN\s+TO\s+EVERY\s+STATE\s+OPENED\s+LAST\s+NEXT$/);
    expect(ls.out[2]).toMatch(/^ 2\s+acme\/widgets\s+space\s+yes\s+director\s+10m\s+signed-out\s+3\s+/);
    expect(ls.out.at(-1)).toBe("#2 acme/widgets: gh is not signed in on this machine: run gh auth login");
    const set = await runCli(["orders", "issues", "set", "2", "--disable", "--to", "director"], (t) => t.scripted.reply({ status: 200, body: { ok: true, watch: { ...watch, enabled: false } } }), { env });
    expect(set.calls[0]).toMatchObject({ method: "PATCH", url: "http://127.0.0.1:8711/api/orders/issues/2", body: { enabled: false, to: null } });
    const rm = await runCli(["orders", "issues", "rm", "2", "--yes"], (t) => t.scripted.reply({ status: 200, body: { ok: true } }), { env });
    expect(rm.calls[0]).toMatchObject({ method: "DELETE", url: "http://127.0.0.1:8711/api/orders/issues/2" });
    const poll = await runCli(["orders", "issues", "poll", "2"], (t) => t.scripted.reply({ status: 200, body: { ok: true, results: [{ id: 2, repo: "acme/widgets", state: "ok", opened: [{ number: 5, topic: 9 }], skipped: [{ number: 4, reason: "acme/widgets#4 is closed" }], waiting: 2 }] } }), { env });
    expect(poll.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/orders/issues/poll", body: { id: 2 } });
    expect(poll.out).toEqual(["acme/widgets: ok; 1 opened, 2 wait for the next poll", "  #5 → topic 9", "  #4 set aside: acme/widgets#4 is closed"]);
    expect(poll.code).toBe(EXIT.ok);
  });

  test("usage: a repository to add, something to set, a known action", async () => {
    for (const argv of [["add"], ["set", "2"], ["set", "2", "--plan", "--no-plan"], ["rm", "x", "--yes"], ["later"]]) {
      expect((await runCli(["orders", "issues", ...argv], () => {}, { env })).code).toBe(EXIT.usage);
    }
  });
});
