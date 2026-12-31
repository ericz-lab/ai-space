import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createPermissions } from "./permissions.ts";
import { findSandbox } from "./sandbox.ts";
import { secretPaths, spacePorts } from "./secrets.ts";
import type { Access, PermissionMode } from "./types.ts";

/** A person's home with made-up credentials, and a Space of its own whose Server is one of this test. */
const base = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-secrets-")));
const person = join(base, "me"), cwd = join(person, "project"), space = join(person, ".ai-space");
const put = (path: string, text = "HIDDEN\n") => {
  mkdirSync(dirname(join(person, path)), { recursive: true });
  writeFileSync(join(person, path), text);
};
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("the Space") });
const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("a dev server") });
const SECRET = [".ai-space/.env", ".ai-space/run/operator-token", ".ai-space/data/shop/space.env", ".ai-space/harness/settings.json", ".ssh/id_ed25519", ".ssh/work", ".claude/.credentials.json", ".claude-work/.credentials.json", ".codex/auth.json", ".dsh/.credentials.yaml", ".aws/credentials", ".config/gh/hosts.yml", ".netrc"];
const PUBLIC = [".ai-space/gateway.yaml", ".ssh/config", ".ssh/known_hosts", ".ssh/work.pub", ".gitconfig", ".claude/CLAUDE.md", ".codex/config.toml"];
for (const path of SECRET) put(path);
for (const path of PUBLIC) put(path, "open\n");
put(".ai-space/.env", `SPACE_PORT=${server.port}\nSPACE_API_TOKEN=HIDDEN\n`);
put("project/a", "a\n");
symlinkSync(join(space, ".env"), join(cwd, "link"));
afterAll(() => {
  server.stop(true);
  other.stop(true);
  rmSync(base, { recursive: true, force: true });
});
const env = { PATH: process.env.PATH, HOME: person, SPACE_APP_TOKEN: "HIDDEN" };
const homes = { person, home: join(space, "harness"), env };

test("the Space's ports are read where the Server reads them", () => {
  const port = server.port!;
  expect(spacePorts(homes).sort()).toEqual([port, port + 2, port + 3].sort());
  expect(spacePorts({ ...homes, env: { ...env, SPACE_PORT: "9100", SPACE_PAGES_PORT: "off", SPACE_ROUTER: "caddy", SPACE_API_URL: "http://127.0.0.1:9500" } }).sort()).toEqual([9100, 9102, 8080, 9500].sort());
  expect(spacePorts({ person: join(base, "nobody"), home: base, env: {} })).toEqual([8700, 8702, 8703]);
});

test("a directory the person gave to work in is not kept from them", () => {
  expect(secretPaths(homes, [])).toContain(join(space, "run"));
  expect(secretPaths(homes, [join(space, "run", "x")])).not.toContain(join(space, "run"));
  expect(secretPaths(homes, [space])).toContain(join(space, "run"));
});

const box = findSandbox({ ...process.env, ...env, SPACE_HOME: undefined, SPACE_PORT: undefined, SPACE_API_URL: undefined, SPACE_HARNESS_HOME: undefined });
describe.skipIf(box.kind === "none")(`in ${box.kind}`, () => {
  const run = async (command: string, at = cwd, network = true) => {
    const p = Bun.spawn(box.wrap(command, { cwd: at, writable: [at], network }), { cwd: at, env, stdout: "pipe", stderr: "pipe" });
    const [out] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out: out.trim() };
  };

  test("credentials are not read, by whatever way", async () => {
    for (const path of SECRET) expect({ path, out: (await run(`cat ~/${path}`)).out }).toEqual({ path, out: "" });
    for (const path of PUBLIC) expect({ path, out: (await run(`cat ~/${path}`)).out }).toEqual({ path, out: "open" });
    for (const command of ["cat link", "cp ~/.ai-space/.env b; cat b", "ln ~/.ai-space/.env c; cat c", "grep -rh HIDDEN ~", "echo $SPACE_APP_TOKEN"]) expect({ command, out: (await run(command)).out }).toEqual({ command, out: "" });
    for (const command of ["cat .env", "mv run r; cat r/operator-token", "mv data d; cat d/shop/space.env", "mv data/shop data/s", "cat d/shop/space.env data/s/space.env r/operator-token"]) expect({ command, out: (await run(command, space)).out }).toEqual({ command, out: "" });
    // Moved, they would be open to the next command.
    for (const path of SECRET) expect({ path, there: existsSync(join(person, path)) }).toEqual({ path, there: true });
  }, 20_000);

  test.skipIf(process.platform !== "darwin")("the Space's Server is not reached, other ports are", async () => {
    for (const network of [true, false]) {
      expect((await run(`curl -s -m 3 http://127.0.0.1:${server.port}; curl -s -m 3 http://localhost:${server.port}`, cwd, network)).out).toBe("");
      expect((await run(`curl -s -m 3 http://127.0.0.1:${other.port}`, cwd, network)).out).toBe("a dev server");
    }
  });

  test("ps works", async () => expect((await run("ps -o pid= -p 1")).out).toBe("1"));
});

describe("permissions", () => {
  let mode: PermissionMode = "default", sandboxed = false;
  const make = (allow: string[] = [], at = cwd) => createPermissions({ mode: () => mode, cwd: at, home: homes.home, sandboxed: () => sandboxed, env, allow });
  const decide = (p: ReturnType<typeof make>, tool: string, access: Access) => p.decide(tool, {}, access).decision;
  const read = (tool: string, path: string) => ({ tool, access: { kind: "read", paths: [join(person, path)] } as Access });

  test("credentials ask in every mode but the last, whatever a rule or a work directory opens", () => {
    for (mode of ["default", "acceptEdits", "plan"] as const) {
      for (const p of [make(["Read", "Read(//**)", "Bash"]), make([], person)]) {
        for (const path of SECRET) expect({ path, said: decide(p, "Read", read("Read", path).access) }).toEqual({ path, said: "ask" });
        expect([decide(p, "Read", read("Read", "project/link").access), decide(p, "Grep", read("Grep", "").access), decide(p, "Glob", read("Glob", "").access), decide(p, "Read", read("Read", ".gitconfig").access)]).toEqual(["ask", "ask", "allow", "allow"]);
        expect(p.suggest("Read", {}, read("Read", ".netrc").access)).toEqual([]);
        sandboxed = false;
        expect(decide(p, "Bash", { kind: "command", command: "cat ~/.netrc" })).toBe("ask");
        // The sandbox would refuse it, so nobody is asked for nothing.
        sandboxed = true;
        expect(p.decide("Bash", {}, { kind: "command", command: "cat ~/.netrc" })).toMatchObject({ decision: "deny", reason: expect.stringContaining("use Read") });
      }
    }
    mode = "bypassPermissions";
    expect(decide(make(), "Read", read("Read", ".netrc").access)).toBe("allow");
  });

  test("a call of the Space asks, or a rule allows it", () => {
    sandboxed = true;
    for (mode of ["default", "acceptEdits"] as const) {
      expect(decide(make(), "Bash", { kind: "command", command: "space app list" })).toBe("ask");
      expect(decide(make(["Bash(space app:*)"]), "Bash", { kind: "command", command: "space app list | jq .name" })).toBe("allow");
      expect(decide(make(["Bash(space app:*)"]), "Bash", { kind: "command", command: "space app list" })).toBe("allow");
      expect(decide(make(["Bash(space app:*)"]), "Bash", { kind: "command", command: "space upgrade" })).toBe("ask");
    }
  });
});
