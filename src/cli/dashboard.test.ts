import { describe, expect, test } from "bun:test";
import { runCli } from "./testing.ts";

const HOME = { id: "home", title: "Home", items: [{ id: "a", ref: "widget:todo/today", w: 2, h: 2 }, { id: "b", ref: "app:calendar", w: 1, h: 1 }], createdAt: 1, updatedAt: 10 };
const LIST = { ok: true, dashboards: [HOME, { id: "d1", title: "Kyoto", items: [], createdAt: 2, updatedAt: 11 }], rail: [] };
const TURN = { env: { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_TOKEN: "op-token", SPACE_RUN_TOKEN: "srt_turn" } };

describe("space dashboard", () => {
  test("create and show print the cards and the line that shows the dashboard; a turn uses its run token", async () => {
    const r = await runCli(["dashboard", "create", "Kyoto", "app:calendar"], (t) => t.scripted.reply({ status: 201, body: { ok: true, dashboard: { ...HOME, id: "d2", title: "Kyoto" } } }), TURN);
    expect(r.code).toBe(0);
    expect(r.calls[0]).toMatchObject({ method: "POST", body: { title: "Kyoto", items: [{ ref: "app:calendar" }] } });
    expect(r.calls[0]!.headers.authorization).toBe("Bearer srt_turn");
    expect(r.out.at(-1)).toBe("[[show dashboard:d2]]");
    const s = await runCli(["dashboard", "show", "HOME"], (t) => t.scripted.reply({ status: 200, body: LIST }));
    expect(s.out.join("\n")).toContain("widget:todo/today");
    expect(s.out.at(-1)).toBe("[[show dashboard:home]]");
    expect(s.calls[0]!.headers.authorization).toBe("Bearer op-token");
  });

  test("a change goes with the copy it was made on, and is made again when another change came first", async () => {
    const newer = { ...HOME, items: [...HOME.items, { id: "c", ref: "app:notes", w: 1, h: 1 }], updatedAt: 12 };
    const r = await runCli(["dashboard", "move", "Home", "app:calendar", "1", "--size", "2x4"], (t) => {
      t.scripted.reply({ status: 200, body: LIST });
      t.scripted.reply({ status: 409, body: { ok: false, error: "the dashboard changed meanwhile" } });
      t.scripted.reply({ status: 200, body: { ...LIST, dashboards: [newer] } });
      t.scripted.reply({ status: 200, body: { ok: true, dashboard: newer } });
    });
    expect(r.code).toBe(0);
    const last = r.calls.at(-1)!.body as { items: { id: string; w: number; h: number }[]; base: number };
    expect(last.base).toBe(12);
    expect(last.items.map((i) => [i.id, i.w, i.h])).toEqual([["b", 2, 4], ["a", 2, 2], ["c", 1, 1]]);
  });

  test("remove takes a card's number; a card that is none, a bad size and an unknown dashboard say so before a change", async () => {
    const r = await runCli(["dashboard", "remove", "home", "1"], (t) => {
      t.scripted.reply({ status: 200, body: LIST });
      t.scripted.reply({ status: 200, body: { ok: true, dashboard: HOME } });
    });
    expect((r.calls[1]!.body as { items: { id: string }[] }).items.map((i) => i.id)).toEqual(["b"]);
    expect((await runCli(["dashboard", "add", "home", "calendar"])).err[0]).toContain("calendar is not a card");
    expect((await runCli(["dashboard", "add", "home", "app:x", "--size", "big"])).code).toBe(2);
    expect((await runCli(["dashboard", "show", "nope"], (t) => t.scripted.reply({ status: 200, body: LIST }))).err[0]).toContain("no dashboard nope");
  });

  test("delete asks for --yes without a terminal", async () => {
    const no = await runCli(["dashboard", "delete", "Kyoto"], (t) => t.scripted.reply({ status: 200, body: LIST }));
    expect([no.code, no.calls.length]).toEqual([2, 1]);
    const yes = await runCli(["dashboard", "delete", "Kyoto", "--yes"], (t) => {
      t.scripted.reply({ status: 200, body: LIST });
      t.scripted.reply({ status: 200, body: { ok: true } });
    });
    expect(yes.calls[1]).toMatchObject({ method: "DELETE" });
    expect(yes.calls[1]!.url).toEndWith("/api/dashboards/d1");
  });
});

test("the help of both nouns fits a screen, with an example for every verb", async () => {
  for (const noun of ["dashboard", "component"]) {
    const { out } = await runCli([noun, "help"]);
    expect(out.length).toBeLessThanOrEqual(32);
    const verbs = out.slice(4, out.indexOf("Examples:") - 1).filter((l) => /^ {2}\S/.test(l)).length;
    expect(out.slice(out.indexOf("Examples:") + 1)).toHaveLength(verbs);
  }
});

test("in an agent's turn another Space is asked for by the turn's own Space, and never gets the turn's token", async () => {
  const r = await runCli(["dashboard", "list", "--url", "http://other:8700"], (t) => {
    t.scripted.reply({ status: 200, body: { ok: true } });
    t.scripted.reply({ status: 200, body: { dashboards: [] } });
  }, { env: { ...TURN.env, SPACE_API_URL: "http://127.0.0.1:8711" } });
  expect(r.calls.map((c) => [c.url, c.headers.authorization])).toEqual([
    ["http://127.0.0.1:8711/api/permissions/elsewhere", "Bearer srt_turn"],
    ["http://other:8700/api/dashboards", "Bearer op-token"],
  ]);
});
