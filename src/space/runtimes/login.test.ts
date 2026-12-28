import { afterEach, describe, expect, test } from "bun:test";
import { managerGuard } from "../auth/manager.ts";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliLogin, CliLogins, createCliLoginRoutes } from "./login.ts";

/** Signing in to an agent CLI from the panel, against stand-ins that talk as the real ones do. */

const homes: string[] = [];
const open: CliLogins[] = [];
afterEach(async () => {
  for (const l of open.splice(0)) l.close();
  await Promise.all(homes.splice(0).map((h) => rm(h, { recursive: true, force: true })));
});

/** Claude Code 2.1: the page's address, then a prompt for the code on the same line. */
const CLAUDE = `printf 'Opening browser to sign in…\\n'
printf "If the browser didn't open, visit:\\nhttps://claude.ai/oauth/authorize?z-abc\\nPaste code here if prompted > "
while read -r code; do
  case "$code" in
    *'#'good) echo in > "$HOME/signed-in"; exit 0;;
    *'#'*) echo "Couldn't log in: That code wasn't accepted. It may be incomplete, expired, already used." >&2; exit 1;;
    *) echo "That doesn't look like the full code. Copy all of it, including the # in the middle." >&2;;
  esac
done`;
/** Codex 0.175's device sign-in, in its colours. */
const CODEX = `printf 'Welcome to Codex\\n1. Open this link\\n   \\033[94mhttps://auth.openai.com/codex/device\\033[0m\\n2. Enter this one-time code\\n   \\033[94mOO9E-T9FE3\\033[0m\\n\\n'
while [ ! -f "$HOME/approved" ]; do sleep 0.05; done`;

async function setup(script: string, opts: { timeoutMs?: number; signedIn?: () => Promise<boolean | undefined> } = {}) {
  const home = await mkdtemp(join(tmpdir(), "space-login-"));
  homes.push(home);
  const bin = join(home, "cli");
  await writeFile(bin, `#!/bin/sh\necho "$* browser=$BROWSER token=$SPACE_API_TOKEN" >> "$HOME/ran"\n${script}\n`);
  await chmod(bin, 0o755);
  let looked = 0;
  const logins = new CliLogins({ pathOf: (kind) => (kind === "agy-cli" ? undefined : bin), signedIn: async () => Bun.file(join(home, "signed-in")).exists(), onSignedIn: async () => void looked++, env: { HOME: home, PATH: "/usr/bin:/bin", SPACE_API_TOKEN: "secret" }, ...opts });
  open.push(logins);
  const until = async (is: (l: CliLogin) => boolean) => {
    for (let i = 0; i < 200; i++) {
      const l = logins.list()[0];
      if (l && is(l)) return l;
      await Bun.sleep(20);
    }
    throw new Error(`never came: ${JSON.stringify(logins.list())}`);
  };
  return { home, logins, until, looked: () => looked, ran: () => readFile(join(home, "ran"), "utf8") };
}

describe.skipIf(process.platform === "win32")("a sign-in", () => {
  test("Claude Code from another computer: its page, then the code from it", async () => {
    const s = await setup(CLAUDE);
    expect(await s.logins.start("claude-code", false)).toEqual({ kind: "claude-code", state: "starting", here: false });
    expect(await s.until((l) => Boolean(l.takesCode))).toEqual({ kind: "claude-code", state: "waiting", here: false, url: "https://claude.ai/oauth/authorize?z-abc", takesCode: true });
    expect(s.logins.code("claude-code", "half")).toBe(true);
    expect((await s.until((l) => l.problem !== undefined)).problem).toBe("code-incomplete");
    expect(s.logins.code("claude-code", "abc#good")).toBe(true);
    await s.until((l) => l.state === "done");
    expect(s.looked()).toBe(1);
    // No page is opened on a machine nobody is at, and ai-space's own token stays here.
    expect(await s.ran()).toBe("auth login browser=true token=\n");
  });

  test("a refused code ends it; at the machine itself the browser is left to the CLI", async () => {
    const s = await setup(CLAUDE);
    await s.logins.start("claude-code", true);
    await s.until((l) => Boolean(l.takesCode));
    s.logins.code("claude-code", "abc#bad");
    // Its page is spent, and no longer told.
    expect(await s.until((l) => l.state === "failed")).toEqual({ kind: "claude-code", state: "failed", here: true, problem: "code-refused" });
    expect(s.looked()).toBe(0);
    expect(await s.ran()).toBe("auth login browser= token=\n");
    expect(s.logins.code("claude-code", "abc#good")).toBe(false);
  });

  test("Codex from another computer: a one-time code to type on its page", async () => {
    const s = await setup(CODEX);
    await s.logins.start("codex-cli", false);
    expect(await s.until((l) => Boolean(l.code))).toEqual({ kind: "codex-cli", state: "waiting", here: false, url: "https://auth.openai.com/codex/device", code: "OO9E-T9FE3" });
    expect(await s.ran()).toStartWith("login --device-auth ");
    expect(s.logins.code("codex-cli", "abcd")).toBe(false);
    await writeFile(join(s.home, "approved"), "");
    expect(await s.until((l) => l.state === "done")).toEqual({ kind: "codex-cli", state: "done", here: false });
    await s.logins.start("codex-cli", true);
    await Bun.sleep(100);
    expect(await s.ran()).toContain("\nlogin browser=");
  });

  test("what went wrong: the network, the region, the time, or its own last words without what is secret", async () => {
    const said = async (script: string, opts = {}) => {
      const s = await setup(script, opts);
      await s.logins.start("codex-cli", false);
      const { problem, said } = await s.until((l) => l.state === "failed");
      return { problem, said };
    };
    expect(await said("echo 'Error logging in: error sending request for url (https://auth.openai.com/x)' >&2; exit 1")).toEqual({ problem: "network", said: undefined });
    expect(await said("echo 'unsupported_country_region_territory' >&2; exit 1")).toEqual({ problem: "region", said: undefined });
    expect(await said("sleep 5", { timeoutMs: 100 })).toEqual({ problem: "expired", said: undefined });
    expect(await said("echo 'Odd: https://auth.openai.com/a?state=1 AB12-CD34 sk-0123456789abcdefghijkl' >&2; exit 3")).toEqual({ problem: "other", said: "Odd: … … …" });
  });

  test("only a vendor's page becomes a link", async () => {
    const s = await setup("echo 'See https://claude.ai.evil.example/x or http://claude.ai/y '; sleep 5");
    await s.logins.start("claude-code", true);
    await Bun.sleep(300);
    expect(s.logins.list()[0]).toEqual({ kind: "claude-code", state: "starting", here: true });
  });

  test("one that is signed in already is left alone: its command would sign it out first", async () => {
    // As `codex login` does: the account that works is gone before a page is shown.
    const s = await setup(`rm -f "$HOME/signed-in"\n${CODEX}`);
    await writeFile(join(s.home, "signed-in"), "");
    expect(await s.logins.start("codex-cli", true)).toEqual({ kind: "codex-cli", state: "done", here: true });
    expect(await Bun.file(join(s.home, "signed-in")).exists()).toBe(true);
    expect(await Bun.file(join(s.home, "ran")).exists()).toBe(false);
    // The page showed it as signed out: what is known is read again.
    expect(s.looked()).toBe(1);
    await rm(join(s.home, "signed-in"));
    expect(await s.logins.start("codex-cli", false)).toMatchObject({ state: "starting" });
  });

  test("when it does not say in time whether it is signed in, nothing is started", async () => {
    const s = await setup(CODEX, { signedIn: async () => undefined });
    expect(await s.logins.start("codex-cli", false)).toEqual({ kind: "codex-cli", state: "failed", here: false, problem: "unsure" });
    expect(await Bun.file(join(s.home, "ran")).exists()).toBe(false);
  });

  test("a second page gets the sign-in that runs; the other way, and one after giving up, begin anew", async () => {
    const s = await setup(`echo $$ >> "$HOME/pids"\n${CODEX}`);
    const pids = async () => (await readFile(join(s.home, "pids"), "utf8")).trim().split("\n").map(Number);
    const gone = async (pid: number) => {
      for (let i = 0; i < 100; i++) {
        try {
          process.kill(pid, 0);
        } catch {
          return true;
        }
        await Bun.sleep(20);
      }
      return false;
    };
    // Both at once, then one more from another device while the code is shown.
    await Promise.all([s.logins.start("codex-cli", true), s.logins.start("codex-cli", true)]);
    await s.until((l) => Boolean(l.code));
    expect(await s.logins.start("codex-cli", false)).toMatchObject({ state: "waiting", here: true, code: "OO9E-T9FE3" });
    expect(await pids()).toHaveLength(1);
    // The one-time code instead, picked in it.
    expect(await s.logins.start("codex-cli", false, true)).toMatchObject({ state: "starting", here: false });
    await s.until((l) => Boolean(l.code));
    const [first, second] = await pids();
    expect(await gone(first!)).toBe(true);
    s.logins.cancel("codex-cli");
    expect(await gone(second!)).toBe(true);
    expect(s.logins.list()).toEqual([]);
    expect(s.looked()).toBe(0);
    expect(await s.logins.start("codex-cli", false)).toMatchObject({ state: "starting" });
    await s.until((l) => Boolean(l.code));
    expect(await pids()).toHaveLength(3);
  });
});

test("the routes are the manager's, for the kinds that have a command, and take neither command nor path", async () => {
  const started: unknown[] = [];
  const logins = { list: () => [], start: (...a: unknown[]) => (started.push(a), a[0] === "codex-cli" ? undefined : { kind: a[0], state: "starting", here: a[1] }), code: () => false, cancel: () => {}, close: () => {} } as unknown as CliLogins;
  const routes = createCliLoginRoutes({ logins, manager: managerGuard({ token: "op", isOther: () => false }) });
  const call = (h: (r: Request) => Response | Promise<Response>, method: string, body?: unknown, token = "op") => h(new Request("http://x/", { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
  const login = routes["/api/model/login"];
  for (const [h, method] of [[login.GET, "GET"], [login.POST, "POST"], [login.DELETE, "DELETE"], [routes["/api/model/login/code"].POST, "POST"]] as const)
    expect((await call(h, method, method === "GET" ? undefined : { kind: "claude-code" }, "wrong")).status).toBe(401);
  for (const kind of ["deepseek-harness", "agy-cli", "anthropic-api", "toString", "claude; id", 3]) expect((await call(login.POST, "POST", { kind })).status).toBe(400);
  const ok = await call(login.POST, "POST", { kind: "claude-code", here: true, path: "/tmp/evil", args: ["x"] });
  expect(await ok.json()).toEqual({ ok: true, login: { kind: "claude-code", state: "starting", here: true } });
  expect(ok.headers.get("cache-control")).toBe("no-store");
  expect((await call(login.POST, "POST", { kind: "codex-cli" })).status).toBe(409);
  expect(started).toEqual([["claude-code", true, false], ["codex-cli", false, false]]);
  expect((await call(routes["/api/model/login/code"].POST, "POST", { kind: "claude-code", code: "abcd" })).status).toBe(409);
});
