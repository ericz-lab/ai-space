import { expect, test } from "bun:test";
import { runCli } from "./testing.ts";

test("memory ls lists the scopes, and one scope's files with --app or --shared", async () => {
  const scopes = { ok: true, scopes: [
    { scope: "shared", dir: "/w/memory", files: 2, agents: ["space/assistant", "notes/helper"] },
    { scope: "app", app: "notes", dir: "/w/data/notes/memory", files: 0, agents: ["notes/librarian"] },
  ] };
  const r = await runCli(["memory"], (t) => t.scripted.reply({ status: 200, body: scopes }));
  expect(r.code).toBe(0);
  expect(r.calls[0]).toMatchObject({ method: "GET", url: expect.stringMatching(/\/api\/memory$/) });
  expect(r.out.find((l) => l.startsWith("shared "))).toMatch(/2 +space\/assistant,notes\/helper +\/w\/memory/);
  expect(r.out.find((l) => l.startsWith("app notes "))).toContain("/w/data/notes/memory");

  const files = { ok: true, dir: "/w/data/notes/memory", files: [{ name: "MEMORY.md", size: 30, modifiedAt: 0, title: "", description: "", indexed: true }, { name: "tags.md", size: 9, modifiedAt: 0, title: "Tag rules", description: "", indexed: false }] };
  const one = await runCli(["memory", "ls", "--app", "notes"], (t) => t.scripted.reply({ status: 200, body: files }));
  expect(one.calls[0]!.url).toMatch(/\/api\/memory\/apps\/notes$/);
  expect(one.out[0]).toBe("/w/data/notes/memory");
  expect(one.out.find((l) => l.startsWith("tags.md "))).toMatch(/Tag rules +no +- +9/);
  const shared = await runCli(["memory", "ls", "--shared"], (t) => t.scripted.reply({ status: 200, body: { ...files, files: [] } }));
  expect(shared.calls[0]!.url).toMatch(/\/api\/memory\/shared$/);
  expect(shared.err).toContain("no memories yet");
});

test("memory show prints a file; write sends stdin whole; rm asks unless --yes", async () => {
  const show = await runCli(["memory", "show", "MEMORY.md"], (t) => t.scripted.reply({ status: 200, body: { ok: true, name: "MEMORY.md", text: "- [A](a.md) — a" } }));
  expect(show.calls[0]!.url).toMatch(/\/api\/memory\/shared\/MEMORY\.md$/);
  expect(show.out).toEqual(["- [A](a.md) — a"]);

  const write = await runCli(["memory", "write", "a.md", "--app", "notes"], (t) => t.scripted.reply({ status: 200, body: { ok: true, name: "a.md" } }), { stdin: async () => "fact\n" });
  expect(write.calls[0]).toMatchObject({ method: "PUT", url: expect.stringMatching(/\/api\/memory\/apps\/notes\/a\.md$/) });
  expect(write.calls[0]!.body).toEqual({ text: "fact\n" });

  expect((await runCli(["memory", "rm", "a.md"])).code).toBe(2); // no terminal to ask on
  const rm = await runCli(["memory", "rm", "a.md", "--yes"], (t) => t.scripted.reply({ status: 200, body: { ok: true, name: "a.md" } }));
  expect(rm.calls[0]).toMatchObject({ method: "DELETE", url: expect.stringMatching(/\/api\/memory\/shared\/a\.md$/) });
  expect(rm.out).toEqual(["deleted a.md"]);
  const json = await runCli(["memory", "rm", "a.md", "--yes", "--json"], (t) => t.scripted.reply({ status: 200, body: { ok: true, name: "a.md" } }));
  expect(JSON.parse(json.out.join("\n"))).toEqual({ ok: true, name: "a.md" });
  expect((await runCli(["memory", "show"])).code).toBe(2);
});
