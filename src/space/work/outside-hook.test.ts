import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOutsideRoutes, hookFile, hookToken, writeHookFile } from "./outside-api.ts";
import { OutsideSessions } from "./outside.ts";
import { WINDOWS } from "../testing.ts";

/** The plugin's own script against the route, over HTTP: what Claude Code would hear from it. The plugin takes macOS or Linux. */

const onPosix = test.skipIf(WINDOWS);
const HOOK = join(import.meta.dir, "../../../plugins/space-link/hook.sh");
const SID = "cf620501-8806-44b8-96f0-84aec5863c62";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

const until = async (what: () => unknown) => {
  for (let i = 0; i < 200 && !(await what()); i++) await Bun.sleep(25);
  expect(await what()).toBeTruthy();
};

async function machine() {
  const home = await mkdtemp(join(tmpdir(), "space-link-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const data = join(home, "data");
  await mkdir(data);
  const token = await hookToken(home);
  const serve = (port = 0) => {
    const sessions = new OutsideSessions({ alive: () => true });
    const seen: string[] = [];
    const routes = createOutsideRoutes({ sessions, token });
    const server = Bun.serve({ port, hostname: "127.0.0.1", fetch: async (req, self) => {
      seen.push(((await req.clone().json()) as { hook_event_name: string }).hook_event_name);
      return routes["/api/work/outside"]!.POST(Object.assign(req, { params: {} }) as never, self as never);
    } });
    cleanups.push(() => server.stop(true));
    return { sessions, server, seen };
  };
  const hook = (what: string, event: Record<string, unknown>, env: Record<string, string> = {}) => {
    const p = Bun.spawn(["/bin/sh", HOOK, what], {
      env: { HOME: home, PATH: process.env.PATH!, SPACE_HOME: home, CLAUDE_PLUGIN_DATA: data, CLAUDE_CODE_SESSION_ID: SID, CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_PID: String(process.pid), ...env },
      stdin: new Blob([JSON.stringify({ session_id: SID, cwd: "/home/eric/shop", ...event })]), stdout: "pipe", stderr: "pipe",
    });
    cleanups.push(() => p.kill(9));
    return { p, said: async () => ({ out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text(), code: await p.exited }) };
  };
  return { home, token, serve, hook, asks: () => readdir(join(data, "asks")).catch((): string[] => []) };
}
const NOTHING = { out: "", err: "", code: 0 };
const request = { hook_event_name: "PermissionRequest", prompt_id: "p1", tool_name: "Bash", tool_input: { command: "bun test 'a b' \\n é" } };
const nobody = { session_id: SID, hook_event_name: "Notification", notification_type: "permission_prompt" };

onPosix("a request waits, and Claude Code hears the person's yes or no", async () => {
  const m = await machine(), s = m.serve();
  await writeHookFile(m.home, s.server.url.origin, m.token);
  expect(await m.hook("tell", { hook_event_name: "UserPromptSubmit", prompt: "Fix it", prompt_id: "p1" }).said()).toEqual(NOTHING);
  for (const [decision, heard] of [["allow", { behavior: "allow" }], ["deny", { behavior: "deny", message: expect.stringContaining("refused") }]] as const) {
    const h = m.hook("ask", request);
    await until(() => m.asks().then((a) => a.length));
    await until(() => (s.sessions.report(nobody), s.sessions.requests("p1").length));
    const [r] = s.sessions.requests("p1");
    expect(r!.title).toBe("bun test 'a b' \\n é");
    s.sessions.respond("p1", r!.id, decision);
    const said = await h.said();
    expect(JSON.parse(said.out)).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: heard } });
    expect(said.code).toBe(0);
    expect(await m.asks()).toEqual([]);
  }
});

onPosix("answered at the computer: the hook says nothing; a tool's end is told only while something waits", async () => {
  const m = await machine(), s = m.serve();
  await writeHookFile(m.home, s.server.url.origin, m.token);
  const tool = { ...request, hook_event_name: "PostToolUse" };
  expect(await m.hook("tool", tool).said()).toEqual(NOTHING);
  expect(s.seen).toEqual([]);
  const h = m.hook("ask", request);
  await until(() => s.sessions.views().length);
  expect(await m.hook("tool", tool).said()).toEqual(NOTHING);
  expect(await h.said()).toEqual(NOTHING);
});

onPosix("a hook that Claude Code ends leaves nothing behind, here or on the Server", async () => {
  const m = await machine(), s = m.serve();
  await writeHookFile(m.home, s.server.url.origin, m.token);
  const h = m.hook("ask", request);
  await until(() => (s.sessions.report(nobody), s.sessions.views()[0]?.state === "needs-you"));
  h.p.kill("SIGTERM");
  expect(await h.said()).toEqual(NOTHING);
  await until(() => s.sessions.views()[0]?.state === "working");
  expect(await m.asks()).toEqual([]);
});

onPosix("a Server that restarts is asked again and can still answer", async () => {
  const m = await machine(), first = m.serve();
  await writeHookFile(m.home, first.server.url.origin, m.token);
  const h = m.hook("ask", request);
  await until(() => first.sessions.views().length);
  const port = first.server.port;
  await first.server.stop(true);
  expect(await hookToken(m.home)).toBe(m.token);
  const second = m.serve(port);
  await until(() => second.sessions.views()[0]?.state === "needs-you");
  second.sessions.respond("p1", second.sessions.requests("p1")[0]!.id, "allow");
  expect((await h.said()).out).toContain('"allow"');
}, 15_000);

onPosix("no Server, no ai-space, a wrong token, a script's session, ai-space's own turn: as if the hook were not there", async () => {
  const m = await machine();
  expect(await m.hook("ask", request).said()).toEqual(NOTHING);
  await writeHookFile(m.home, "http://127.0.0.1:9", m.token);
  expect(await m.hook("ask", request).said()).toEqual(NOTHING);
  const s = m.serve();
  await writeHookFile(m.home, s.server.url.origin, "x".repeat(43));
  expect(await m.hook("ask", request).said()).toEqual(NOTHING);
  await writeHookFile(m.home, s.server.url.origin, m.token);
  const before = s.seen.length;
  const alone: Record<string, string>[] = [{ CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }, { CLAUDE_CODE_SESSION_ATTENDED: "0" }, { SPACE_RUN_TOKEN: "t" }];
  for (const env of alone) expect(await m.hook("ask", request, env).said()).toEqual(NOTHING);
  expect(s.seen).toHaveLength(before);
  expect(s.sessions.views()).toEqual([]);
});

test("the token's file is the owner's alone, and the route takes nothing without it", async () => {
  const m = await machine(), s = m.serve();
  await writeHookFile(m.home, s.server.url.origin, m.token);
  if (!WINDOWS) expect((await stat(hookFile(m.home))).mode & 0o777).toBe(0o600);
  const post = (token: string, body: string) => fetch(`${s.server.url.origin}/api/work/outside`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body }).then((r) => r.status);
  expect(await post("no", JSON.stringify(nobody))).toBe(401);
  expect(await post(m.token, JSON.stringify({ hook_event_name: "Stop" }))).toBe(400);
  expect(await post(m.token, JSON.stringify(nobody))).toBe(204);
});
