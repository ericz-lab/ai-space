import { describe, expect, test } from "bun:test";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

/** `space chat search` (docs/sessions.md#search): one call to the Space's index, a line per message found. */

const env = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_URL: "http://127.0.0.1:8711" };
const hit = { agent: "notes/librarian", sid: "cafe0001-0000-4000-8000-000000000000", title: "invoices", ts: Date.now() - 3 * 60_000, runtime: "claude", seq: 4, role: "user", snippet: "where is the invoice template" };

describe("space chat search", () => {
  test("sends the words, the agent and the count; prints where each hit is", async () => {
    const r = await runCli(["chat", "search", "invoice", "template", "--agent", "notes/librarian", "-n", "5"], (t) => t.scripted.reply({ status: 200, body: { ok: true, hits: [hit] } }), { env });
    expect(r.code).toBe(EXIT.ok);
    expect(r.calls[0]).toMatchObject({ method: "GET", url: "http://127.0.0.1:8711/api/sessions/search?q=invoice+template&limit=5&agent=notes%2Flibrarian" });
    expect(r.out[0]).toMatch(/^AGENT\s+SESSION\s+MSG\s+WHEN\s+TEXT$/);
    expect(r.out[1]).toMatch(/^notes\/librarian\s+cafe0001-0000-4000-8000-000000000000\s+4\s+3 ?m(in)? ago\s+you: where is the invoice template$/);
  });

  test("nothing found says so; no words is a usage error", async () => {
    const none = await runCli(["chat", "search", "nothing"], (t) => t.scripted.reply({ status: 200, body: { ok: true, hits: [] } }), { env });
    expect(none.code).toBe(EXIT.ok);
    expect([...none.out, ...none.err].join("\n")).toContain("nothing found");
    expect((await runCli(["chat", "search"], () => {}, { env })).code).toBe(EXIT.usage);
  });
});
