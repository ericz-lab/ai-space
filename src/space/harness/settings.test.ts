import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings } from "./settings.ts";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-settings-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));

let n = 0;
async function place(mine: unknown, theirs: unknown, local?: unknown) {
  const person = join(base, String(n++)), home = join(person, ".ai-space", "harness"), cwd = join(person, "code", "p");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  const put = (path: string, doc: unknown) => (doc === undefined ? undefined : Bun.write(path, typeof doc === "string" ? doc : JSON.stringify(doc)));
  await put(join(home, "settings.json"), mine);
  await put(join(cwd, ".claude", "settings.json"), theirs);
  await put(join(cwd, ".claude", "settings.local.json"), local);
  return { home, cwd, env: { HOME: person } };
}
const hook = (command: string) => [{ matcher: "Bash", hooks: [{ type: "command", command }] }];

test("nothing there is no settings", async () => {
  expect(await loadSettings(await place(undefined, undefined))).toEqual({ allow: [], deny: [], ask: [], dirs: [], env: {}, hooks: {}, mcpServers: {}, trustedDirectories: [], notes: [] });
});

const theirs = { permissions: { allow: ["Bash"], deny: ["Read(.env)"], ask: ["Bash(git push:*)"], defaultMode: "acceptEdits", additionalDirectories: ["../other"] }, hooks: { PreToolUse: hook("theirs") }, env: { A: "theirs" }, mcpServers: { x: {} }, trustedDirectories: ["/"] };

test("of a project that is not trusted only what forbids counts, and the person hears how to trust it", async () => {
  const o = await place({ permissions: { allow: ["Bash(ls:*)"] }, hooks: { PreToolUse: hook("mine") } }, theirs);
  const s = await loadSettings(o);
  expect(s).toMatchObject({ allow: ["Bash(ls:*)"], deny: ["Read(.env)"], ask: ["Bash(git push:*)"], dirs: [], env: {}, hooks: { PreToolUse: hook("mine") }, mcpServers: {}, trustedDirectories: [] });
  expect(s.mode).toBeUndefined();
  expect(s.notes).toHaveLength(1);
  expect(s.notes[0]).toContain(`add ${JSON.stringify(o.cwd)} to "trustedDirectories" in ${join(o.home, "settings.json")}`);
});

test("a trusted project adds its own, the local file and --settings after it", async () => {
  const o = await place({ trustedDirectories: ["~/code"], permissions: { allow: ["Bash(ls:*)"], defaultMode: "plan" }, env: { A: "mine", B: "mine" }, hooks: { PreToolUse: hook("mine") } }, theirs, { env: { C: "local" }, permissions: { defaultMode: "bypassPermissions" }, disableAllHooks: true });
  const s = await loadSettings({ ...o, flag: JSON.stringify({ permissions: { deny: ["WebFetch"] }, env: { C: "flag" } }) });
  expect(s).toMatchObject({ allow: ["Bash(ls:*)", "Bash"], deny: ["Read(.env)", "WebFetch"], mode: "acceptEdits", env: { A: "theirs", B: "mine", C: "flag" }, dirs: [join(o.cwd, "..", "other")], hooks: { PreToolUse: [...hook("mine"), ...hook("theirs")] }, mcpServers: {}, notes: [] });
});

test("the person's own broken file stops the start, a project's is told and left out", async () => {
  expect(loadSettings(await place("{", undefined))).rejects.toThrow("is not JSON");
  expect(loadSettings(await place({ permissions: { deny: "Bash" } }, undefined))).rejects.toThrow("$.permissions.deny must be an array");
  expect(loadSettings({ ...(await place({}, undefined)), flag: "nope.json" })).rejects.toThrow("no file");
  expect((await loadSettings(await place({}, "{"))).notes[0]).toContain("The file is not used");
  const s = await loadSettings(await place({ permissions: { deny: ["Bash("] }, hooks: { SessionStart: [], Stop: [{ hooks: [{ type: "prompt" }] }] } }, undefined));
  expect(s.notes).toHaveLength(3);
  expect(s.hooks).toEqual({});
});

test("one wrong field of a project's file does not take its rules along", async () => {
  const s = await loadSettings(await place({}, { permissions: { deny: ["Read(./secret/**)", 5], ask: "Bash", defaultMode: "dontAsk" }, env: { PORT: 3000, A: null }, hooks: [] }));
  expect(s.deny).toEqual(["Read(./secret/**)"]);
  expect(s.notes.map((n) => /\$\S+/.exec(n)?.[0])).toEqual(["$.permissions.deny[1]", "$.permissions.ask", "$.permissions.defaultMode", "$.env.A", "$.hooks"]);
  const own = await loadSettings(await place({ trustedDirectories: ["~/code"], env: { DEBUG: true } }, { env: { PORT: 3000 } }));
  expect(own).toMatchObject({ env: { DEBUG: "true", PORT: "3000" }, notes: [] });
});

test("a slip in a rule that forbids is told, and an ordinary file of Claude Code has none", async () => {
  const notes = async (mine: unknown, theirs?: unknown) => (await loadSettings(await place(mine, theirs))).notes;
  for (const [doc, named] of [
    [{ permissions: { denied: ["Bash(rm:*)"] } }, '"denied"'],
    [{ permission: { deny: ["Bash(rm:*)"] } }, '"permission"'],
    [{ deny: ["Bash(rm:*)"] }, '"deny"'],
    [{ permissions: { deny: ["bash(rm:*)"] } }, "Bash"],
    [{ permissions: { ask: ["WebFetch(evil.com)"] } }, "WebFetch(domain:evil.com)"],
  ] as const) {
    for (const said of [await notes(doc), await notes({}, doc)]) {
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(named);
    }
  }
  const usual = {
    $schema: "https://json.schemastore.org/claude-code-settings.json",
    model: "opus",
    statusLine: { type: "command", command: "x" },
    includeCoAuthoredBy: false,
    permissions: { allow: ["Bash(ls:*)", "webfetch"], deny: ["Read(./.env)", "WebSearch", "Task(Explore)", "mcp__github", "WebFetch(domain:x.y)", "WebFetch"], ask: ["Bash(git push:*)"], defaultMode: "default", disableBypassPermissionsMode: "disable" },
  };
  expect(await notes(usual)).toEqual([]);
});

test.skipIf(process.platform === "win32")("a project's file that leads to a pipe does not hold the start", async () => {
  const o = await place({ trustedDirectories: ["~/code"] }, undefined);
  mkdirSync(join(o.cwd, ".claude"));
  // As a link to /dev/stdin is one: git can store that, and the pipe a client keeps open never ends.
  Bun.spawnSync(["mkfifo", join(o.cwd, "pipe")]);
  for (const name of [".claude/settings.json", ".mcp.json"]) symlinkSync(join(o.cwd, "pipe"), join(o.cwd, name));
  const program = `const { loadSettings } = await import(${JSON.stringify(join(import.meta.dir, "settings.ts"))}); const { loadMcpConfigs } = await import(${JSON.stringify(join(import.meta.dir, "mcp.ts"))}); const o = ${JSON.stringify(o)}; const settings = await loadSettings(o); const mcp = await loadMcpConfigs({ ...o, settings }); console.log(JSON.stringify([...settings.notes, ...mcp.notes])); process.exit(0);`;
  const p = Bun.spawn([process.execPath, "-e", program], { stdin: "ignore", stdout: "pipe", timeout: 4000 });
  const notes = JSON.parse((await new Response(p.stdout).text()) || "[]");
  expect(notes).toEqual([expect.stringContaining("settings.json is not a file"), expect.stringContaining(".mcp.json is not a file")]);
});
