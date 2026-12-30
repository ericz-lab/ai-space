import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mdHtml } from "../../web/chat-markdown.ts";
import { CAN_SYMLINK } from "../testing.ts";
import { heldBack, linksTo, plainPath, replyFile, replyTexts, wholePath } from "./reply-files.ts";

test("every file link the chat draws is one the route finds in the reply", () => {
  for (const reply of [
    "[r](/w/report.pdf)", "[r](file:///w/a%20b.docx)", "[r](</w/my report (1).pdf>)", "[r](/w/a(1).pdf \"title\")", "[r](/w/a.ts:12-20)", "[r](/w/a.md#set-up)",
    "[r](/w/a.ts#L3-L9)", "[r](/w/a\\_b.csv)", "[报告](/w/季度 报告.pdf) [r](/w/季度.pdf)", "[r](C:/Users/me/a%20b.ts)", String.raw`[r](C:\Users\me\.x\a.pdf)`, "**[r](/w/100%.zip)**",
    "[r](out/report.pdf)", "[r](~/a%20b.pdf)", "[r](../my files/a report (1).pdf 'title')", "[r](/w/my report.pdf:12)", "![d](/w/my flow.svg \"a b\")", "![d](flow.svg)",
  ]) {
    const drawn: string[] = [];
    const html = mdHtml(reply, { localFile: (path) => (drawn.push(path), `/file?path=${encodeURIComponent(path)}`) });
    expect(html).toContain("download>");
    expect(drawn.length).toBeGreaterThan(0);
    for (const path of drawn) expect([reply, path, linksTo(reply, path)]).toEqual([reply, path, true]);
  }
});

test("a path in passing, or a part of a linked one, is no link to it", () => {
  expect(linksTo("I read /w/secret.txt and `[x]` (/w/secret.txt)", "/w/secret.txt")).toBe(false);
  expect(linksTo("[r](/w/report.pdf)", "/w/report")).toBe(false);
  expect(linksTo("[r](/w/reports/a.pdf)", "/w/reports")).toBe(false);
});

test("only what the agent said counts, not what its tools read", () => {
  const lines = [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "cat a.md" } }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "[k](/w/printed.txt)" }] } }),
    "not json",
    JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "Here: [r](/w/re" } } }),
    JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "port.pdf)" } } }),
  ];
  expect(replyTexts(lines)).toEqual(["Here: [r](/w/report.pdf)"]);
});

test("a path is read from the conversation's directory or the home; a whole one only as it is", () => {
  // Windows joins them with its own slash.
  const at = (said: string) => wholePath(said, "/w/board", "/h/me")?.replaceAll("\\", "/") ?? null;
  expect([at("out/a.png"), at("./a.png"), at("../b/a.png"), at("~/a.png"), at("~//etc/a.png"), at("/w/a.png")]).toEqual(["/w/board/out/a.png", "/w/board/a.png", "/w/b/a.png", "/h/me/a.png", "/h/me/etc/a.png", "/w/a.png"]);
  for (const p of ["", "/w/../a.png", "a\0.png", "x".repeat(1025)]) expect(at(p)).toBeNull();
});

test("an absolute, plain path only", () => {
  expect(plainPath("/w/a.pdf")).toBe(true);
  for (const p of ["", "w/a.pdf", "~/a.pdf", "/w/../a.pdf", "/w//a.pdf", "/w/\0a"]) expect(plainPath(p)).toBe(false);
});

test("hidden files, secrets and the Space's own state are held back; a hidden folder worked in hides nothing", () => {
  const home = "/h/me/.ai-space";
  const held = (path: string, ...bases: string[]) => heldBack(path, { home, bases, db: "/srv/state/space.sqlite" });
  for (const p of ["/h/me/.ssh/config", "/h/me/work/.env", "/w/prod.env", "/w/id_ed25519", "/w/credentials.json", `${home}/.env`, `${home}/data/space.db`, `${home}/space.db`, `${home}/space.db-wal`, `${home}/old.db-shm`, "/srv/state/space.sqlite", "/srv/state/space.sqlite-wal", `${home}/run/Caddyfile`, `${home}/remote/account.json`, `${home}/data/board/space.env`]) {
    expect([p, held(p, "/h/me", home)]).toEqual([p, true]);
  }
  for (const p of ["/w/report.pdf", "/w/shop.db", `${home}/data/board/export.db`, "/srv/state/report.pdf", `${home}/work/map.pdf`, `${home}/data/pages/work/plan/index.html`]) expect([p, held(p)]).toEqual([p, false]);
  expect(held("/w/repo/.claude/worktrees/x/out.pdf")).toBe(true);
  expect(held("/w/repo/.claude/worktrees/x/out.pdf", "/w/repo/.claude/worktrees/x")).toBe(false);
  expect(held("/w/repo/.claude/worktrees/x/.git/config", "/w/repo/.claude/worktrees/x")).toBe(true);
});

test("a file is sent to save, in parts where asked, and never as a page", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "reply-files-")));
  const home = join(dir, "space");
  await Bun.write(join(dir, "季度 'Q1'.html"), "<script>alert(1)</script>");
  await Bun.write(join(dir, "server.key"), "-----BEGIN PRIVATE KEY-----\nabc");
  await Bun.write(join(dir, "talk.key"), "a Keynote file");
  await Bun.write(join(dir, ".env"), "A=1");
  await Bun.write(join(dir, "empty.txt"), "");
  await mkdir(join(dir, "folder"));
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => replyFile(req, new URL(req.url).searchParams.get("path")!, { home, bases: [], db: join(dir, "link.sqlite") }) });
  const get = (name: string, range?: string, more: Record<string, string> = {}) => fetch(`http://127.0.0.1:${server.port}/?path=${encodeURIComponent(join(dir, name))}`, { headers: { ...(range ? { range } : {}), ...more } });
  try {
    const page = await get("季度 'Q1'.html");
    expect([page.status, page.headers.get("content-type"), page.headers.get("x-content-type-options")]).toEqual([200, "application/octet-stream", "nosniff"]);
    expect(page.headers.get("content-disposition")).toBe(`attachment; filename="__ 'Q1'.html"; filename*=UTF-8''${encodeURIComponent("季度 ")}%27Q1%27.html`);
    expect(page.headers.get("content-security-policy")).toContain("sandbox");
    expect(await page.text()).toBe("<script>alert(1)</script>");
    const part = await get("季度 'Q1'.html", "bytes=1-6");
    expect([part.status, part.headers.get("content-range"), part.headers.get("content-length"), await part.text()]).toEqual([206, "bytes 1-6/25", "6", "script"]);
    // Changed since the first part was taken: the whole file.
    expect((await get("季度 'Q1'.html", "bytes=1-6", { "if-range": '"old"' })).status).toBe(200);
    expect((await get("empty.txt", "bytes=0-0")).status).toBe(416);
    expect((await get("talk.key")).status).toBe(200);
    for (const [name, status, reason] of [["gone.pdf", 404, "gone"], ["server.key", 403, "refused"], [".env", 403, "refused"], ["folder", 400, "folder"]] as const) {
      const r = await get(name);
      expect([name, r.status, await r.json()]).toEqual([name, status, expect.objectContaining({ ok: false, reason })]);
    }
    if (CAN_SYMLINK) {
      await symlink(join(dir, ".env"), join(dir, "notes.txt"));
      expect((await get("notes.txt")).status).toBe(403);
      // The configured path leads to the database, and the database itself is asked for.
      await Bun.write(join(dir, "real.sqlite"), "db");
      await symlink(join(dir, "real.sqlite"), join(dir, "link.sqlite"));
      expect((await get("real.sqlite")).status).toBe(403);
    }
  } finally {
    server.stop(true);
  }
});
