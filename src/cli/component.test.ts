import { describe, expect, test } from "bun:test";
import { runCli } from "./testing.ts";

const GEMS = { id: "3f9a", title: "Gems", version: 1, agent: null, conversationId: null, createdAt: 1, updatedAt: 1 };

describe("space component", () => {
  test("create reads the HTML from stdin and prints the line that shows it", async () => {
    const r = await runCli(["component", "create", "Gems"], (t) => t.scripted.reply({ status: 201, body: { ok: true, component: GEMS } }), { stdin: async () => "<p>hi</p>" });
    expect(r.calls[0]).toMatchObject({ method: "POST", body: { title: "Gems", html: "<p>hi</p>" } });
    expect(r.out).toEqual(["Gems  3f9a  version 1", "[[show component:3f9a]]"]);
  });

  test("update sends a new title alone without waiting for HTML, and a missing file is a usage error", async () => {
    const r = await runCli(["component", "update", "3f9a", "--title", "Stones"], (t) => t.scripted.reply({ status: 200, body: { ok: true, component: GEMS } }), { stdin: () => Promise.reject(new Error("not read")) });
    expect(r.calls[0]).toMatchObject({ method: "PATCH", body: { title: "Stones" } });
    expect((await runCli(["component", "update", "3f9a", "no-such.html"])).code).toBe(2);
  });

  test("show --html prints a version's HTML as it is", async () => {
    const r = await runCli(["component", "show", "3f9a", "--html", "--version", "2"], (t) => t.scripted.reply({ status: 200, body: { ok: true, component: GEMS, html: "<p>\n2</p>", htmlVersion: 2, versions: [] } }));
    expect(r.calls[0]!.url).toEndWith("/api/components/3f9a?html=1&version=2");
    expect(r.out).toEqual(["<p>", "2</p>"]);
  });
});
