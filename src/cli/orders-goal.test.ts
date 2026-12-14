import { describe, expect, test } from "bun:test";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

/** `space orders give` and `space orders goal` (docs/orders.md#goals): the bodies sent and what is printed. */

const env = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_URL: "http://127.0.0.1:8711" };
const goal = { text: "Make the tests pass", doneWhen: "bun test passes", maxRounds: 3, rounds: 2, status: "active", setAt: "2026-12-09T00:00:00.000Z", checks: [{ round: 0, at: "2026-12-09T00:01:00.000Z", verdict: "not-met", reason: "not run" }, { round: 1, at: "2026-12-09T00:02:00.000Z", verdict: "error", reason: "no answer within 60 s" }] };
const topic = { id: 7, title: "Tests", state: "working", goal };

describe("space orders give", () => {
  test("sends the words, the lead and the goal; prints the order and its topic", async () => {
    const r = await runCli(["orders", "give", "make", "the", "tests", "pass", "--to", "engineer", "--goal", "Make the tests pass", "--done-when", "bun test passes", "--rounds", "2"], (t) => t.scripted.reply({ status: 201, body: { ok: true, order: { id: 12, label: "Order #12", topic: 7 } } }), { env });
    expect(r.code).toBe(EXIT.ok);
    expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/orders", body: { text: "make the tests pass", via: "type", to: "engineer", goal: { text: "Make the tests pass", doneWhen: "bun test passes", maxRounds: 2 } } });
    expect(r.out).toEqual(["Order #12 given in topic 7, with its goal"]);
    const sorted = await runCli(["orders", "give", "weather?"], (t) => t.scripted.reply({ status: 201, body: { ok: true, order: { id: 13, label: "Order #13", topic: null } } }), { env });
    expect(sorted.calls[0]!.body).not.toHaveProperty("goal");
    expect(sorted.out).toEqual(["Order #13 given; it is being sorted into a topic"]);
  });

  test("a goal needs both words; rounds 1 to 10; words are required", async () => {
    for (const argv of [["x", "--goal", "g"], ["x", "--done-when", "d"], ["x", "--goal", "g", "--done-when", "d", "--rounds", "11"], ["--to", "engineer"], ["x", "--topic", "abc"]]) {
      expect((await runCli(["orders", "give", ...argv], () => {}, { env })).code).toBe(EXIT.usage);
    }
  });
});

describe("space orders goal", () => {
  test("show prints the goal, its round and each verdict; set sends PUT; clear sends DELETE", async () => {
    const show = await runCli(["orders", "goal", "show", "7"], (t) => t.scripted.reply({ status: 200, body: { ok: true, topic } }), { env });
    expect(show.code).toBe(EXIT.ok);
    expect(show.out.slice(0, 4)).toEqual([`Topic 7 "Tests" · working`, "  goal:      Make the tests pass", "  done when: bun test passes", "  status:    active · round 2 of 3"]);
    expect(show.out[4]).toEndWith("after your turn: not-met · not run");
    expect(show.out[5]).toEndWith("after round 1: could not check · no answer within 60 s");
    const set = await runCli(["orders", "goal", "set", "7", "--goal", "Make the tests pass", "--done-when", "bun test passes"], (t) => t.scripted.reply({ status: 200, body: { ok: true, topic } }), { env });
    expect(set.calls[0]).toMatchObject({ method: "PUT", url: "http://127.0.0.1:8711/api/orders/topics/7/goal", body: { text: "Make the tests pass", doneWhen: "bun test passes" } });
    const clear = await runCli(["orders", "goal", "clear", "7"], (t) => t.scripted.reply({ status: 200, body: { ok: true, removed: true } }), { env });
    expect(clear.calls[0]).toMatchObject({ method: "DELETE", url: "http://127.0.0.1:8711/api/orders/topics/7/goal" });
    expect(clear.out).toEqual(["Topic 7's goal cleared"]);
    const none = await runCli(["orders", "goal", "show", "8"], (t) => t.scripted.reply({ status: 200, body: { ok: true, topic: { id: 8, title: "Other", state: "done" } } }), { env });
    expect(none.out).toEqual([`Topic 8 "Other" has no goal`]);
  });

  test("set needs the goal's words; a known action and a topic id", async () => {
    for (const argv of [["set", "7"], ["show", "x"], ["later", "7"], ["show"]]) {
      expect((await runCli(["orders", "goal", ...argv], () => {}, { env })).code).toBe(EXIT.usage);
    }
  });
});
