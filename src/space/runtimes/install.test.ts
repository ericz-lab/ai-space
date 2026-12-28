import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managerGuard } from "../auth/manager.ts";
import { type CliInstall, CliInstalls, type InstallProblem, createCliInstallRoutes } from "./install.ts";

/** Installing an agent CLI from the panel, with stand-ins for the vendors' installers. */

const homes: string[] = [];
const open: CliInstalls[] = [];
afterEach(async () => {
  for (const i of open.splice(0)) i.close();
  await Promise.all(homes.splice(0).map((h) => rm(h, { recursive: true, force: true })));
});

type Answer = Response | (() => Promise<Response>);
async function setup(answer: Answer, opts: { installed?: boolean | undefined; timeoutMs?: number } = {}) {
  const home = await mkdtemp(join(tmpdir(), "space-install-test-"));
  homes.push(home);
  const asked: string[] = [];
  let installed = "installed" in opts ? opts.installed : false;
  const installs = new CliInstalls({
    installed: () => installed,
    onInstalled: async () => void (installed = await Bun.file(join(home, ".local/bin/cli")).exists()),
    fetch: async (url) => (asked.push(url), typeof answer === "function" ? answer() : answer.clone()),
    env: { HOME: home, PATH: "/usr/bin:/bin", SPACE_API_TOKEN: "secret" },
    platform: "linux",
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  });
  open.push(installs);
  const until = async (is: (i: CliInstall) => boolean) => {
    for (let n = 0; n < 200; n++) {
      const i = installs.list()[0];
      if (i && is(i)) return i;
      await Bun.sleep(20);
    }
    throw new Error(`never came: ${JSON.stringify(installs.list())}`);
  };
  return { home, installs, asked, until };
}
const script = (body: string) => new Response(`#!/bin/sh\n${body}\n`);
const puts = 'mkdir -p "$HOME/.local/bin"; echo x > "$HOME/.local/bin/cli"';

describe.skipIf(process.platform === "win32")("an install", () => {
  test("the vendor's installer, run in the person's home, then looked for", async () => {
    const s = await setup(script(`echo "$CODEX_NON_INTERACTIVE token=$SPACE_API_TOKEN $PWD" > "$HOME/ran"; echo '==> Downloading Codex CLI'; sleep 0.2; echo '==> Installing standalone package to x'; sleep 0.3; ${puts}`));
    await mkdir(join(s.home, "x"));
    expect(s.installs.start("codex-cli")).toEqual({ kind: "codex-cli", state: "downloading" });
    // Pressed twice, it is one install.
    expect(s.installs.start("codex-cli")).toMatchObject({ kind: "codex-cli" });
    await s.until((i) => i.state === "installing");
    await s.until((i) => i.state === "done");
    expect(s.asked).toEqual(["https://chatgpt.com/codex/install.sh"]);
    expect(await readFile(join(s.home, "ran"), "utf8")).toMatch(/^1 token= .*space-install-test-/);
    // It is here now: there is nothing to install.
    expect(s.installs.start("codex-cli")).toBeUndefined();
  });

  test("only what is known to be missing, and only a kind with an installer", async () => {
    const here = await setup(script(puts), { installed: true });
    expect(here.installs.start("claude-code")).toBeUndefined();
    const unknown = await setup(script(puts), { installed: undefined });
    expect(unknown.installs.start("claude-code")).toBeUndefined();
    const s = await setup(script(puts));
    expect(s.installs.start("deepseek-harness")).toBeUndefined();
    expect([...here.asked, ...unknown.asked, ...s.asked]).toEqual([]);
  });

  test("what went wrong is told apart, and it can be tried again", async () => {
    const cases: [Answer, InstallProblem, string?][] = [
      [async () => Promise.reject(new Error("offline")), "network"],
      [new Response("no", { status: 503 }), "network"],
      [new Response("no", { status: 403 }), "region"],
      [new Response("<!doctype html><p>Not here"), "region"],
      [script("echo 'curl: (6) Could not resolve host: downloads.claude.ai' >&2; exit 6"), "network"],
      [script("echo 'This can happen if ... not available in your region - see https://www.anthropic.com/supported-countries' >&2; exit 1"), "region"],
      [script("echo 'tar: write error: No space left on device' >&2; exit 1"), "disk"],
      [script("echo 'mkdir: /home/me/.local: Permission denied' >&2; exit 1"), "permission"],
      [script("echo 'Checksum verification failed' >&2; exit 1"), "damaged"],
      [script("echo 'Either curl or wget is required but neither is installed' >&2; exit 1"), "needs-curl"],
      [script("echo 'Unsupported architecture: riscv64' >&2; exit 1"), "unsupported"],
      [script("echo 'Odd thing at https://x.example/y' >&2; exit 1"), "other", "Odd thing at …"],
      // It says it went well, and the CLI is nowhere.
      [script("echo done"), "other", "done"],
    ];
    for (const [answer, problem, said] of cases) {
      const s = await setup(answer);
      s.installs.start("claude-code");
      expect(await s.until((i) => i.state === "failed")).toEqual({ kind: "claude-code", state: "failed", problem, ...(said ? { said } : {}) });
      expect(s.installs.start("claude-code")).toMatchObject({ state: "downloading" });
    }
    const slow = await setup(script("sleep 5"), { timeoutMs: 100 });
    slow.installs.start("claude-code");
    expect((await slow.until((i) => i.state === "failed")).problem).toBe("timeout");
  });

  test("stopped, it ends and leaves the list", async () => {
    const s = await setup(script(`echo $$ > "$HOME/pid"; sleep 30; ${puts}`));
    s.installs.start("claude-code");
    let pid = 0;
    while (!pid) {
      await Bun.sleep(20);
      pid = Number(await readFile(join(s.home, "pid"), "utf8").catch(() => ""));
    }
    s.installs.cancel("claude-code");
    expect(s.installs.list()).toEqual([]);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let n = 0; n < 100 && alive(); n++) await Bun.sleep(20);
    expect(alive()).toBe(false);
  });
});

test("the routes are the manager's, for the kinds that have an installer, and take no address", async () => {
  const started: unknown[] = [];
  const installs = { list: () => [], start: (kind: string) => (started.push(kind), kind === "codex-cli" ? undefined : { kind, state: "downloading" }), cancel: () => {} } as unknown as CliInstalls;
  const { "/api/model/install": route } = createCliInstallRoutes({ installs, manager: managerGuard({ token: "op", isOther: () => false }) });
  const call = (h: (r: Request) => Response | Promise<Response>, method: string, body?: unknown, token = "op") => h(new Request("http://x/", { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
  for (const [h, method] of [[route.GET, "GET"], [route.POST, "POST"], [route.DELETE, "DELETE"]] as const) expect((await call(h, method, method === "GET" ? undefined : { kind: "claude-code" }, "wrong")).status).toBe(401);
  for (const kind of ["deepseek-harness", "agy-cli", "constructor", "x; id", null]) expect((await call(route.POST, "POST", { kind })).status).toBe(400);
  expect(await (await call(route.POST, "POST", { kind: "claude-code", url: "https://evil.example/x.sh" })).json()).toEqual({ ok: true, install: { kind: "claude-code", state: "downloading" } });
  expect((await call(route.POST, "POST", { kind: "codex-cli" })).status).toBe(409);
  expect(started).toEqual(["claude-code", "codex-cli"]);
});
