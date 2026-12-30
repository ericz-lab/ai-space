import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

/** `space pages …` (docs/cli.md#pages): W-Pages' commands over the Space's /api/pages routes. */

const env = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_URL: "http://127.0.0.1:8711", SPACE_AGENT_ID: "notes/writer", CLAUDE_CODE_SESSION_ID: "sess-1" };
const site = { name: "report", url: "http://127.0.0.1:8703/p/report/", current: 2, versions: 2, files: 1, bytes: 10, visibility: "public", kind: "page", spa: false, createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T01:00:00.000Z" };

describe("space pages", () => {
  test("publish sends the files as multipart with the caller's origin, and prints the address", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pages-cli-"));
    writeFileSync(join(dir, "report.html"), "<h1>hi</h1>");
    const r = await runCli(["pages", "publish", "report.html", "--note", "first"], (t) => t.scripted.reply({ status: 201, body: { ok: true, site, warnings: [{ code: "w", text: "a script from elsewhere" }] } }), { env, cwd: dir });
    expect(r.code).toBe(EXIT.ok);
    expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/pages/sites" });
    const call = r.calls[0]!;
    const form = await new Response(call.body as ArrayBuffer, { headers: { "content-type": call.headers["content-type"]! } }).formData();
    expect(form.getAll("path")).toEqual(["report.html"]);
    expect(form.get("hint")).toBe("report.html");
    expect(form.get("note")).toBe("first");
    expect(JSON.parse(String(form.get("origin")))).toEqual({ cwd: dir, source: join(dir, "report.html"), claudeSession: "sess-1", spaceAgent: "notes/writer" });
    expect(r.out).toEqual(["http://127.0.0.1:8703/p/report/  (version 2, 1 files)"]);
    expect(r.err).toEqual(["warning w: a script from elsewhere"]);
  });

  test("publish leaves hidden files and secrets of a folder at home, and names them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pages-cli-"));
    for (const d of [".vscode", ".git", ".well-known", "node_modules"]) mkdirSync(join(dir, d));
    for (const [f, text] of Object.entries({ "index.html": "x", ".env": "KEY=x", ".vscode/a.json": "{}", ".git/config": "x", "node_modules/a.js": "x", ".well-known/a.txt": "x", "tls.pem": "-----BEGIN RSA PRIVATE KEY-----", "ca.pem": "-----BEGIN CERTIFICATE-----" })) writeFileSync(join(dir, f), text);
    const r = await runCli(["pages", "publish", "."], (t) => t.scripted.reply({ status: 201, body: { ok: true, site } }), { env, cwd: dir });
    const call = r.calls[0]!;
    const form = await new Response(call.body as ArrayBuffer, { headers: { "content-type": call.headers["content-type"]! } }).formData();
    expect(form.getAll("path").map(String).sort()).toEqual([".well-known/a.txt", "ca.pem", "index.html"]);
    expect(r.err).toHaveLength(1);
    for (const f of [".env", ".vscode/", "tls.pem"]) expect(r.err[0]).toContain(f);
  });

  test("versions marks the current one and names who published each", async () => {
    const versions = [
      { num: 2, files: 1, bytes: 10, note: "", createdAt: "2026-12-08T01:00:00.000Z", current: true, kind: "page", origin: { spaceAgent: "notes/writer", claudeSession: "sess-1" } },
      { num: 1, files: 1, bytes: 9, note: "first", createdAt: "2026-12-08T00:00:00.000Z", current: false, kind: "page", origin: null },
    ];
    const r = await runCli(["pages", "versions", "report"], (t) => t.scripted.reply({ status: 200, body: { ok: true, versions } }), { env });
    expect(r.calls[0]!.url).toBe("http://127.0.0.1:8711/api/pages/sites/report/versions");
    expect(r.out).toEqual(["* v2  2026-12-08T01:00:00.000Z  1 files  10 bytes  (from notes/writer, claude sess-1)", "  v1  2026-12-08T00:00:00.000Z  1 files  9 bytes  first"]);
  });

  test("rollback patches current; export posts the version and an absolute folder", async () => {
    const back = await runCli(["pages", "rollback", "report", "1"], (t) => t.scripted.reply({ status: 200, body: { ok: true, site: { ...site, current: 1 } } }), { env });
    expect(back.calls[0]).toMatchObject({ method: "PATCH", url: "http://127.0.0.1:8711/api/pages/sites/report", body: { current: 1 } });
    expect(back.out).toEqual(["http://127.0.0.1:8703/p/report/ now shows version 1"]);
    const out = await runCli(["pages", "export", "report", "--version", "1", "--to", "work"], (t) => t.scripted.reply({ status: 200, body: { ok: true, dir: "/x/work", version: 1, files: 1, missing: [] } }), { env, cwd: "/x" });
    expect(out.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/pages/sites/report/export", body: { version: 1, to: resolve("/x", "work") } });
    expect(out.out.at(-1)).toBe("edit them there, then: space pages publish /x/work --name report");
  });

  test("rm says which folders were kept, for the work in them that was never published", async () => {
    const r = await runCli(["pages", "rm", "report", "--yes"], (t) => t.scripted.reply({ status: 200, body: { ok: true, kept: ["/x/work/report@3-ab"] } }), { env });
    expect(r.out).toEqual(["deleted report"]);
    expect(r.err.join()).toContain("kept /x/work/report@3-ab");
  });

  test("an error code from the Space reads as its sentence", async () => {
    const r = await runCli(["pages", "versions", "nope"], (t) => t.scripted.reply({ status: 404, body: { ok: false, error: "not_found" } }), { env });
    expect(r.code).toBe(EXIT.failed);
    expect(r.err.join("\n")).toContain("not_found: ");
  });

  test("import wpages sends --from absolute and --dry-run; prints counts, skips and the new addresses", async () => {
    const report = { source: "/copy/wpages", dryRun: true, added: { sites: 2, versions: 3, objects: 1, threads: 1, messages: 2, bindings: 1 }, already: { sites: 0, versions: 0, objects: 0, threads: 0, messages: 0, bindings: 0 }, skipped: [{ item: "binding of design", reason: "editor" }], addresses: [{ name: "report", from: "http://127.0.0.1:9191/p/report/", to: "http://127.0.0.1:8703/p/report/" }] };
    const r = await runCli(["pages", "import", "wpages", "--from", "/copy/wpages", "--dry-run"], (t) => t.scripted.reply({ status: 200, body: { ok: true, report } }), { env });
    expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/pages/import", body: { app: "wpages", from: "/copy/wpages", dryRun: true } });
    expect(r.out[0]).toBe("Dry run: nothing written. wpages from /copy/wpages:");
    expect(r.out).toContain("    binding of design: editor");
    expect(r.out.at(-1)).toBe("  report: http://127.0.0.1:9191/p/report/ -> http://127.0.0.1:8703/p/report/");
    expect((await runCli(["pages", "import", "decree"], () => {}, { env })).code).toBe(EXIT.usage);
    expect((await runCli(["pages", "versions", "Bad_Name"], () => {}, { env })).code).toBe(EXIT.usage);
  });

  test("import whiteboard needs --from; prints each board, what it left out and what it skipped", async () => {
    const report = { source: "/copy/main.db", dryRun: false, boards: [{ id: "b1", title: "Plan", name: "plan", shapes: 4, state: "new", url: "http://127.0.0.1:8703/p/plan/", left: ["image s9"] }], skipped: [{ item: "board b2", reason: "it is empty" }] };
    const r = await runCli(["pages", "import", "whiteboard", "--from", "/copy/main.db"], (t) => t.scripted.reply({ status: 200, body: { ok: true, report } }), { env });
    expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8711/api/pages/import", body: { app: "whiteboard", from: "/copy/main.db", dryRun: false } });
    expect(r.out).toEqual(["boards from /copy/main.db:", "  new      plan  Plan, 4 shapes  http://127.0.0.1:8703/p/plan/", "           left out: image s9", "  skipped: 1", "    board b2: it is empty"]);
    expect((await runCli(["pages", "import", "whiteboard"], () => {}, { env })).code).toBe(EXIT.usage);
  });
});
