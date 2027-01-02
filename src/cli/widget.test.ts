import { describe, expect, test } from "bun:test";
import { checkPayload } from "../space/made-widgets/payload.ts";
import { runCli } from "./testing.ts";
import { EXAMPLE, widgetNoun } from "./widget.ts";

const SHOPPING = { id: "3f9a12cd34ef", title: "Shopping", icon: "🛒", size: "2x1", agent: null, conversationId: null, createdAt: 1, updatedAt: 1, payload: { ...EXAMPLE, blocks: EXAMPLE.blocks.map((b) => (b.action?.id === "milk" ? { ...b, action: { ...b.action, done: true } } : b)) } };
const PRINTED = ["🛒 Shopping  3f9a12cd34ef  2x1", "  To buy", "  [x] Milk  (milk)", "  [ ] Bread  (bread)", "[[show widget:space/made-3f9a12cd34ef]]"];
const answer = (status = 200) => (t: { scripted: { reply: (r: { status: number; body: unknown }) => void } }) => t.scripted.reply({ status, body: { ok: true, widget: SHOPPING } });

describe("space widget", () => {
  test("create sends the JSON with its size and icon, and ends with the line that shows it", async () => {
    const r = await runCli(["widget", "create", "Shopping", "-", "--size", "2x1", "--icon", "🛒"], answer(201), { stdin: async () => JSON.stringify(EXAMPLE) });
    expect(r.calls[0]).toMatchObject({ method: "POST", body: { title: "Shopping", size: "2x1", icon: "🛒", payload: EXAMPLE } });
    expect(r.calls[0]!.url).toEndWith("/api/made-widgets");
    expect(r.out).toEqual(PRINTED);
  });

  test("a turn speaks with its run token", async () => {
    const r = await runCli(["widget", "show", "3f9a12cd34ef"], answer(), { env: { SPACE_HOME: "/nonexistent/x", SPACE_API_TOKEN: "op-token", SPACE_RUN_TOKEN: "srt_1" } });
    expect(r.calls[0]!.headers.authorization).toBe("Bearer srt_1");
  });

  test("a widget is named by its id, by made- and it, or as the panel does", async () => {
    for (const id of ["3f9a12cd34ef", "made-3f9a12cd34ef", "space/made-3f9a12cd34ef", "widget:space/made-3f9a12cd34ef"]) {
      const r = await runCli(["widget", "show", id], answer());
      expect(r.calls[0]!.url).toEndWith("/api/made-widgets/3f9a12cd34ef");
      expect(r.out).toEqual(PRINTED);
    }
  });

  test("update sends a title, a size or an icon alone without waiting for content", async () => {
    const r = await runCli(["widget", "update", "made-3f9a12cd34ef", "--title", "Groceries", "--size", "1x1"], answer(), { stdin: () => Promise.reject(new Error("not read")) });
    expect(r.calls[0]).toMatchObject({ method: "PATCH", body: { title: "Groceries", size: "1x1" } });
    const piped = await runCli(["widget", "update", "made-3f9a12cd34ef"], answer(), { stdin: async () => '{"items":[]}' });
    expect(piped.calls[0]!.body).toEqual({ payload: { items: [] } });
  });

  test("what is not JSON, and a missing file, are usage errors; the Server's refusal is printed", async () => {
    const bad = await runCli(["widget", "create", "X"], () => {}, { stdin: async () => "{blocks: 1}" });
    expect([bad.code, bad.calls.length]).toEqual([2, 0]);
    expect(bad.err.join("\n")).toContain("the content is not JSON");
    expect((await runCli(["widget", "update", "made-1", "no-such.json"])).code).toBe(2);
    const refused = await runCli(["widget", "create", "X"], (t) => t.scripted.reply({ status: 400, body: { ok: false, error: "blocks[1].tone must be positive, negative, warning or neutral" } }), { stdin: async () => "{}" });
    expect(refused.code).not.toBe(0);
    expect(refused.err.join("\n")).toContain("blocks[1].tone must be positive");
  });

  test("the example in the help is one the Server takes, as printed", async () => {
    const help = (await runCli(["widget", "--help"])).out;
    const from = help.findIndex((l) => l.startsWith('  {"blocks"'));
    const to = help.findIndex((l) => l.startsWith("  ], "));
    const printed: unknown = JSON.parse(help.slice(from, to + 1).join("\n"));
    expect(printed).toEqual(EXAMPLE);
    expect(checkPayload(printed) as unknown).toEqual(EXAMPLE);
    expect(widgetNoun.notes!.every((l) => l.length <= 170)).toBe(true);
  });
});
