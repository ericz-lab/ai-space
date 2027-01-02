import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WINDOWS } from "../testing.ts";
import { callsSpace } from "./command.ts";
import { createPermissions, parseRule, type PermissionOptions } from "./permissions.ts";
import { programFiles } from "./real-path.ts";
import type { Access, PermissionMode } from "./types.ts";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-permissions-")));
const person = join(base, "me");
const cwd = join(person, "project");
const extra = join(base, "extra");
const home = join(person, ".ai-space", "harness");
for (const dir of [join(cwd, "src"), join(cwd, ".git", "hooks"), extra, home, join(base, "outside")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(base, "outside", "secret"), "x");
symlinkSync(join(base, "outside"), join(cwd, "out"), "dir");
symlinkSync(join(base, "outside", "new"), join(cwd, "dangling"));
symlinkSync(join(cwd, "src"), join(base, "in"), "dir");
/** As it is typed in a command or a rule: a `\` is no part of a name there. */
const slashes = (path: string) => (WINDOWS ? path.replaceAll("\\", "/") : path);
afterAll(() => rmSync(base, { recursive: true, force: true }));

let mode: PermissionMode = "default";
let sandboxed = false;
beforeEach(() => {
  mode = "default";
  sandboxed = false;
});
const make = (more: Partial<PermissionOptions> = {}) => createPermissions({ mode: () => mode, cwd, dirs: [extra], home, sandboxed: () => sandboxed, env: { HOME: person }, ...more });
type P = ReturnType<typeof make>;
const read = (p: P, path: string) => p.decide("Read", {}, { kind: "read", paths: [path] }).decision;
const write = (p: P, path: string) => p.decide("Edit", {}, { kind: "write", paths: [path] }).decision;
const bash = (p: P, command: string) => p.decide("Bash", { command }, { kind: "command", command }).decision;
const why = (p: P, tool: string, access: Access) => {
  const v = p.decide(tool, {}, access);
  return v.decision === "allow" ? "" : v.reason;
};

describe("default", () => {
  test("reads in the work directories run, everything else asks", () => {
    const p = make();
    expect([read(p, join(cwd, "a")), read(p, join(extra, "a")), read(p, join(home, "outputs", "s", "1.txt")), read(p, join(home, "memory", "x"))]).toEqual(["allow", "allow", "allow", "allow"]);
    expect([read(p, "/etc/hosts"), read(p, join(home, "settings.json")), read(p, `${cwd}2/a`), read(p, join(cwd, "..", "x"))]).toEqual(["ask", "ask", "ask", "ask"]);
    expect(write(p, join(cwd, "a"))).toBe("ask");
    expect(p.decide("WebFetch", {}, { kind: "network", url: "https://a.b/c" }).decision).toBe("ask");
    expect(p.decide("mcp__s__t", {}, { kind: "mcp", server: "s", readOnly: true }).decision).toBe("ask");
    expect(p.decide("TodoWrite", {}, { kind: "none" }).decision).toBe("allow");
  });
  test("of the sessions only the conversation's own may be read", () => {
    const at = (id: string) => join(home, "sessions", "project", `${id}.jsonl`);
    let own: string | undefined = at("one");
    const p = make({ session: () => own });
    expect([read(p, at("one")), bash(p, `grep x ${slashes(at("one"))}`), read(p, at("two")), read(p, join(home, "sessions")), write(p, at("one"))]).toEqual(["allow", "allow", "ask", "ask", "ask"]);
    own = at("two");
    expect([read(p, at("one")), read(p, at("two"))]).toEqual(["ask", "allow"]);
    own = undefined;
    expect(read(p, at("two"))).toBe("ask");
  });
  test("commands ask, unless they only read what may be read", () => {
    const p = make();
    expect([bash(p, "ls -la"), bash(p, "git status && cat src/a"), bash(p, `cat ${slashes(join(extra, "a"))}`)]).toEqual(["allow", "allow", "allow"]);
    expect([bash(p, "bun test"), bash(p, "cat /etc/hosts"), bash(p, "cat ../x"), bash(p, "cat out/secret"), bash(p, "cat ou*/secret"), bash(p, "cd .. && ls")]).toEqual(["ask", "ask", "ask", "ask", "ask", "ask"]);
  });
  test("a key of the environment is not printed unasked", () => {
    for (const mode_ of ["default", "acceptEdits"] as const) {
      mode = mode_;
      const p = make({ allow: ["Bash(bun test:*)"] });
      for (const command of ["set", "cat <<< $MY_TOKEN", "cat <<EOF\n$MY_TOKEN\nEOF", "bun test && cat <<EOF\n$MY_TOKEN\nEOF", "for x in $MY_TOKEN; do echo $x; done"]) expect({ command, is: bash(p, command) }).toEqual({ command, is: "ask" });
      for (const command of ["set -e; ls", "cat <<EOF\n$USER\nEOF", "bun test <<EOF\n$MY_TOKEN\nEOF"]) expect({ command, is: bash(p, command) }).toEqual({ command, is: "allow" });
    }
  });
  test("a command is judged from the directory it starts in", () => {
    const p = make({ allow: ["Bash(bun test:*)"] });
    const at = (command: string, dir: string) => p.decide("Bash", {}, { kind: "command", command, cwd: dir }).decision;
    expect([at("cat ../a", join(cwd, "src")), at("cat ../a", extra), at("ls", join(base, "outside"))]).toEqual(["allow", "ask", "ask"]);
    mode = "acceptEdits";
    expect([at("bun test > a", join(cwd, "src")), at("bun test > config", join(cwd, ".git")), at("bun test > ../a", extra)]).toEqual(["allow", "ask", "ask"]);
  });
  test("a path is judged where it leads", () => {
    const p = make();
    expect(read(p, join(cwd, "out", "secret"))).toBe("ask");
    expect(read(p, join(base, "in", "a"))).toBe("allow");
    expect(read(p, `${cwd}/src/../../x`)).toBe("ask");
    mode = "acceptEdits";
    expect([write(p, join(cwd, "src", "new", "a")), write(p, join(cwd, "out", "a")), write(p, join(cwd, "dangling")), write(p, `${cwd}/out/../a`)]).toEqual(["allow", "ask", "ask", "ask"]);
  });
});

describe("acceptEdits", () => {
  beforeEach(() => {
    mode = "acceptEdits";
  });
  test("writes inside run; protected files ask", () => {
    const p = make();
    expect([write(p, join(cwd, "a")), write(p, join(extra, "a")), write(p, join(base, "outside", "a"))]).toEqual(["allow", "allow", "ask"]);
    for (const file of [".git/config", ".git/hooks/pre-commit", ".GIT/config", ".mcp.json", ".claude/settings.json", ".claude/settings.local.json", "src/.mcp.json"]) expect({ file, is: write(p, join(cwd, file)) }).toEqual({ file, is: "ask" });
    const all = make({ dirs: [person], allow: ["Edit"] });
    for (const file of [".zshrc", ".ssh/config", ".ai-space/harness/settings.json", ".claude/settings.json"]) expect({ file, is: write(all, join(person, file)) }).toEqual({ file, is: "ask" });
    expect(all.suggest("Edit", {}, { kind: "write", paths: [join(person, ".zshrc")] })).toEqual([]);
  });
  test("a command that would print a file the rules forbid is refused, also when it does not name it", () => {
    const at = join(base, "kept");
    for (const dir of ["private", "src/deep", "node_modules/p"]) mkdirSync(join(at, dir), { recursive: true });
    for (const file of ["private/salary.txt", "src/a.ts", "src/deep/b.ts", "a.txt", ".env", "node_modules/p/.env"]) writeFileSync(join(at, file), "x");
    const is = (p: P, command: string) => ({ command, is: bash(p, command) });
    mode = "bypassPermissions";
    const folder = make({ cwd: at, deny: ["Read(./private/**)"] });
    for (const command of ["grep -r x .", "grep -rn x", "grep -rA 3 x", "grep -r -e x .", "rg x", "rg -n x ./", "cat */*", "cat priv*/salary.txt", "cat p*/s*", "head -3 priv*/salary.txt", "cd src && grep -r x ..", "cd src && cat ../p*/*", "diff -r private src", "bun test && grep -r x .", "bun test && cat p*/*"]) expect(is(folder, command)).toEqual({ command, is: "deny" });
    for (const command of ["grep -rn x src", "grep -r private src", "grep x a.txt", "cat a.txt | grep x", "ls | rg x", "rg x src", "git grep x src", "rg --files", "cat src/*.ts", "cat *.txt", "ls", "ls -la */*", "find . -name '*.txt'", "cd src && grep -r x .", "git status", "git diff", "bun test", "echo *"]) expect(is(folder, command)).toEqual({ command, is: "allow" });
    const reason = folder.decide("Bash", {}, { kind: "command", command: "grep -r x ." });
    expect(reason).toMatchObject({ reason: expect.stringMatching(/could print .*private.* Search with Grep/) });
    const named = make({ cwd: at, deny: ["Read(**/.env)"] });
    for (const command of ["grep -rn x .", "grep -rn --exclude='*.md' x .", "grep -rn --exclude=.env --include='.e*' x .", "grep -rn --exclude='{.env,a}' x .", "grep -r x . --exclude=.env*x", "grep -rn --include='*/.env' x .", "grep -rn --include='.*' x .", "rg --glob={.env,a} x", "rg --iglob src -g'{.env,a}' -uu x", "rg --type all x", "rg -nt sh x", "rg -tall x", "rg --hidden x", "rg -uu x", "rg x -g '.env*'", "rg x --glob=.env", "rg -ng'.e*' x", "rg -g '*' x", "rg x --iglob '.ENV'", "rg x -g '!*.md' -g '**/.env'", "rg x -g 'node_modules' -g '.env'", "rg --hidden x -g '!src/.env'", "bun test && rg x -g .env", "cat .e*", "grep x .*"]) expect(is(named, command)).toEqual({ command, is: "deny" });
    const above = make({ cwd: join(at, "src"), deny: ["Read(~/../kept/private/**)"] });
    for (const command of ["rg x ./.*", "grep -r x .*", "diff -r .? deep"]) expect(is(above, command)).toEqual({ command, is: "deny" });
    expect(is(above, "grep -r x .[a-z]*")).toEqual({ command: "grep -r x .[a-z]*", is: "allow" });
    // What does not go into the file's folder, or not into a file of its name, prints nothing of it.
    for (const command of ["grep -rn x src", "rg x", "rg x -g '*.ts'", "rg -t ts x", "rg -g'!*.md' x", "rg -e'x.u' src", "rg --type ts x", "rg x -g '*.{ts,txt}' -g '!a.txt'", "rg x -g '!*.md'", "rg x -g 'src/**/*.ts'", "rg --hidden x -g '!.env'", "rg --files -g '.env*'", "cat *", "grep -rn --include='*.ts' x .", "grep -rn --include=*.ts --exclude-dir=node_modules x .", "grep -rn --include '*.ts' x .", "grep -rn x . --exclude=.env", "grep -rn --exclude='.env*' --exclude-dir=node_modules x .", "grep -rn --exclude .env x .", "grep -rn --include='*' --exclude={.env,a.txt} x .", "ls -a"]) expect(is(named, command)).toEqual({ command, is: "allow" });
  });
  test("git grep prints the files git knows, whatever else lies there", () => {
    const at = join(base, "tracked");
    for (const dir of ["src", "conf", "many"]) mkdirSync(join(at, dir), { recursive: true });
    for (const file of [".env", "src/a.ts", "conf/keys.txt"]) writeFileSync(join(at, file), "x");
    writeFileSync(join(at, ".gitignore"), ".env\nmany\n");
    for (const args of [["init", "-q"], ["add", "."]]) Bun.spawnSync(["git", ...args], { cwd: at });
    const is = (p: P, command: string) => ({ command, is: bash(p, command) });
    for (mode of ["default", "bypassPermissions"] as const) {
      const named = make({ cwd: at, deny: ["Read(**/.env)"] });
      for (const command of ["git grep x", "git grep -n x -- '*.ts'", "git -C src grep x", "git grep -e x src", "git log -S grep", "git log --grep grep"]) expect(is(named, command)).toEqual({ command, is: "allow" });
      for (const command of ["git grep --untracked --no-exclude-standard x", "git grep --no-index x", "git -C src grep --no-index x ..", "git grep --untracked x ':!*.md'", "git -C src grep --untracked x ':/.e*'", "git grep --no-index x .env"]) expect(is(named, command)).toEqual({ command, is: "deny" });
      const known = make({ cwd: at, deny: ["Read(./conf/**)"] });
      for (const command of ["git grep x", "git grep x HEAD", "git -C src grep x ..", "cd src && git -C .. grep x", "git grep x conf", "git grep x -- '*.txt'", "git grep -e x -- ':!src'", "git --no-pager grep x", "git grep x -- ':![!.]*' conf", "git -C src grep -e x :/*.{ts,txt}", "git -C src grep x ':/[!.]*'"]) expect(is(known, command)).toEqual({ command, is: "deny" });
      for (const command of ["git grep x src", "git grep x -- '*.ts'", "git grep x -- ':!conf'", "git -C src grep x"]) expect(is(known, command)).toEqual({ command, is: "allow" });
    }
    expect(is(make({ cwd: at, deny: ["Read(**/.env)"] }), "git commit -m grep")).toEqual({ command: "git commit -m grep", is: "allow" });
  });
  test("a program that hooks run asks, wherever the project keeps it", () => {
    mkdirSync(join(cwd, "tools"), { recursive: true });
    for (const name of ["check.sh", "linked.sh", "other.sh"]) writeFileSync(join(cwd, "tools", name), "exit 0\n");
    symlinkSync("linked.sh", join(cwd, "tools", "link.sh"));
    const programs = programFiles(['bash "$CLAUDE_PROJECT_DIR"/tools/check.sh --fix; ./tools/link.sh', "bun run lint", "$CLAUDE_PROJECT_DIR/gone.sh"], cwd, person);
    const p = make({ programs });
    for (const file of [".claude/hooks/new.sh", "tools/check.sh", "tools/linked.sh", "tools/link.sh", "gone.sh"]) expect({ file, is: write(p, join(cwd, file)) }).toEqual({ file, is: "ask" });
    for (const file of ["tools/other.sh", ".claude/skills/a/SKILL.md", "lint"]) expect({ file, is: write(p, join(cwd, file)) }).toEqual({ file, is: "allow" });
    expect(p.suggest("Edit", {}, { kind: "write", paths: [join(cwd, "tools/check.sh")] })).toEqual([]);
  });
  test("the script of a hook is found however the command names it", () => {
    mkdirSync(join(cwd, "guards", "sub"), { recursive: true });
    for (const name of ["here.sh", "sub/run", "rules.json"]) writeFileSync(join(cwd, "guards", name), "");
    const files = (command: string) => programFiles([command], cwd, person).map((path) => slashes(path).slice(slashes(cwd).length + 1));
    for (const command of ["bash ~/project/guards/here.sh", 'bash "$HOME/project/guards/here.sh"', "${HOME}/project/guards/here.sh", 'cd "$CLAUDE_PROJECT_DIR/guards" && ./here.sh', "cd guards; cd sub && ../here.sh", '"${CLAUDE_PROJECT_DIR:-.}/guards/here.sh" --x', "bash $PWD/guards/here.sh", "bash $(pwd)/guards/here.sh", "cd guards && bash $PWD/here.sh", "A=1 ./guards/here.sh>>log"]) expect({ command, files: files(command) }).toEqual({ command, files: expect.arrayContaining(["guards/here.sh"]) });
    // Before it is there, too.
    for (const command of ["bash guards/later", "./guards/later --fix", "if true; then guards/later; fi", "FOO=1 node --inspect guards/later", "cd guards && ./later"]) expect({ command, files: files(command) }).toEqual({ command, files: expect.arrayContaining(["guards/later"]) });
    expect(files("python3 later.py")).toEqual(["later.py"]);
    expect(files("./guards/sub/run --rules=guards/rules.json").sort()).toEqual(["guards/rules.json", "guards/sub/run"]);
    for (const command of ["bun run lint", "git diff origin/main --stat", "jq -r .a/b", "echo guards/none > out/log.txt", "curl -s https://a.b/c"]) expect({ command, files: files(command) }).toEqual({ command, files: [] });
  });
  test("what an MCP server runs is kept, not the data it is given", () => {
    mkdirSync(join(cwd, "server"), { recursive: true });
    for (const name of ["main.ts", "dev.db", "start", "notes"]) writeFileSync(join(cwd, "server", name), "");
    chmodSync(join(cwd, "server", "notes"), 0o755);
    const files = (command: string) => programFiles([command], cwd, person, true).map((path) => slashes(path).slice(slashes(cwd).length + 1));
    expect(files("uvx mcp-server-sqlite --db-path ./server/dev.db")).toEqual([]);
    expect(files("bun run server/main.ts --db=server/dev.db server/none.db")).toEqual(["server/main.ts"]);
    expect(files("node server/start server/dev.db")).toEqual(["server/start"]);
    expect(files("./server/start server/dev.db")).toEqual(["server/start"]);
    expect(files("bash -c cd server && ./start dev.db")).not.toContain("server/dev.db");
    if (!WINDOWS) expect(files("uvx x --hook server/notes")).toEqual(["server/notes"]);
  });
  test("commands ask without a sandbox and run in one", () => {
    const p = make();
    expect(bash(p, "bun test")).toBe("ask");
    sandboxed = true;
    for (const command of ["bun test", "rm -rf dist", "for i in 1 2; do echo $((i+1)); done", "echo x > a"]) expect({ command, is: bash(p, command) }).toEqual({ command, is: "allow" });
    for (const command of ["curl https://x", "git push", "bun install", "sudo ls", "rm -rf .", "git reset --hard", "cat /etc/hosts"]) expect({ command, is: bash(p, command) }).toEqual({ command, is: "ask" });
    expect(p.decide("Bash", {}, { kind: "command", command: "bun test", outside: true }).decision).toBe("ask");
    expect(bash(make({ deny: ["Bash(rm:*)"] }), "$X a")).toBe("ask");
  });
});

describe("plan", () => {
  test("only reading; the refusal names ExitPlanMode, also where a rule allows", () => {
    mode = "plan";
    const p = make({ allow: ["Bash(bun test:*)", "Edit"], writable: [join(home, "memory", "p")] });
    expect([read(p, join(cwd, "a")), bash(p, "git log -3")]).toEqual(["allow", "allow"]);
    expect([write(p, join(cwd, "a")), bash(p, "bun test"), write(p, join(home, "memory", "p", "a"))]).toEqual(["deny", "deny", "deny"]);
    expect(why(p, "Bash", { kind: "command", command: "bun test" })).toContain("ExitPlanMode");
    expect(why(p, "mcp__s__t", { kind: "mcp", server: "s", readOnly: false })).toContain("ExitPlanMode");
    expect([p.decide("ExitPlanMode", {}, { kind: "person" }).decision, p.decide("WebFetch", {}, { kind: "network", url: "https://x.y" }).decision, read(p, "/etc/hosts")]).toEqual(["ask", "ask", "ask"]);
  });
});

test("bypassPermissions runs everything but what a rule denies, and still asks questions", () => {
  mode = "bypassPermissions";
  const p = make({ deny: ["Bash(rm:*)", "Read(.env)", "WebFetch(domain:x.y)", "mcp__s"], ask: ["Bash(ls:*)"] });
  expect([bash(p, "sudo reboot"), write(p, "/etc/x"), write(p, join(cwd, ".git/config")), bash(p, "ls")]).toEqual(["allow", "allow", "allow", "allow"]);
  expect([read(p, join(cwd, ".env")), read(p, join(cwd, "src", ".env")), bash(p, "cat .env"), bash(p, "python x.py .env")]).toEqual(["deny", "deny", "deny", "deny"]);
  expect(p.decide("WebFetch", {}, { kind: "network", url: "https://x.y./a" }).decision).toBe("deny");
  expect([p.decide("WebFetch", {}, { kind: "network", url: "https://x.y/a" }).decision, p.decide("mcp__s__t", {}, { kind: "mcp", server: "s", readOnly: true }).decision]).toEqual(["deny", "deny"]);
  expect(p.decide("AskUserQuestion", {}, { kind: "person" }).decision).toBe("ask");
});

describe("rules for commands", () => {
  test("a denied command is found in every part and behind other programs", () => {
    mode = "bypassPermissions";
    const p = make({ deny: ["Bash(rm:*)", "Bash(git push:*)"] });
    for (const command of ["rm a", "ls && rm a", "echo $(rm a)", "sudo -u root rm a", "/bin/rm a", "\\rm a", "'rm' a", "sh -c 'rm a'", "ls | xargs rm", "for f in *; do rm $f; done", "case x in a) rm b;; esac", "FOO=1 rm a", "if true; then rm a; fi", "(rm a)", "env A=1 rm a", "find . | xargs -n 1 rm", "bash -c \"cd x && git push\""]) expect({ command, is: bash(p, command) }).toEqual({ command, is: "deny" });
    for (const command of ["rmdir a", "git pull", "ls rm-old"]) expect({ command, is: bash(p, command) }).toEqual({ command, is: "allow" });
  });
  test("an allowed command runs only when every part may", () => {
    const p = make({ allow: ["Bash(bun test:*)", "Bash(git commit:*)", "Bash(npm run *)", "Bash(make)"] });
    for (const command of ["bun test", "bun test ./a.test.ts 2>&1 | tail -20", "cd src && bun test", 'git commit -m "a && b"', "git commit -m \"$(cat <<'EOF'\nfix: rm $(x)\nEOF\n)\"", "npm run build && make"]) expect({ command, is: bash(p, command) }).toEqual({ command, is: "allow" });
    for (const command of ["bun testing", "bun test && rm a", "bun test; curl x", "bun test $(rm a)", "PATH=. bun test", "bun test > /etc/x", "bun test > a", "make all", "cd .. && bun test", "bun test | sh", "cat <<EOF\n$(rm a)\nEOF"]) expect({ command, is: bash(p, command) }).toEqual({ command, is: "ask" });
    mode = "acceptEdits";
    expect([bash(p, "bun test > a"), bash(p, "bun test > .git/config"), bash(p, "bun test > out/x"), bash(p, "cd src && bun test > ../../x")]).toEqual(["allow", "ask", "ask", "ask"]);
  });
  test("a call of the Space does not take along what a here-document hides", () => {
    const p = make({ allow: ["Bash(space app:*)"] });
    const hidden = "cat <<EOF\nEO\\\nF\ntouch /x\nEOF\nspace app list";
    expect([bash(p, "space app list"), bash(p, "cat <<EOF\na \\\n b\nEOF\nspace app list"), bash(p, hidden), callsSpace(hidden)]).toEqual(["allow", "allow", "ask", false]);
  });
  test("deny beats ask beats allow", () => {
    const p = make({ allow: ["Bash"], ask: ["Bash(git:*)"], deny: ["Bash(git push:*)"] });
    expect([bash(p, "anything"), bash(p, "git commit"), bash(p, "git push")]).toEqual(["allow", "ask", "deny"]);
  });
});

test("rules for files take gitignore's patterns with Claude Code's roots", () => {
  const allows = (rule: string, path: string) => write(make({ allow: [rule] }), path) === "allow";
  expect([allows(`Edit(${WINDOWS ? "//" : "/"}${slashes(base)}/outside/**)`, join(base, "outside", "a")), allows("Edit(~/notes/**)", join(person, "notes", "a", "b")), allows("Edit(/src/**)", join(cwd, "src", "a")), allows("Edit(src/)", join(cwd, "src", "a", "b")), allows("Edit(*.md)", join(cwd, "src", "a.md")), allows("Write", join(base, "x"))]).toEqual([true, true, true, true, true, true]);
  expect([allows("Edit(/src/**)", join(cwd, "a")), allows("Edit(src/*.ts)", join(cwd, "src", "a.md")), allows("Edit(*.md)", join(base, "a.md")), allows("Edit(./*.md)", join(cwd, "src", "a.md")), allows("Edit(/out/**)", join(cwd, "out", "a"))]).toEqual([false, false, false, false, false]);
  // Through a link: /etc is one on macOS. Windows has it in no place of its own.
  if (!WINDOWS) expect(read(make({ allow: ["Edit(//etc/**)"] }), "/etc/hosts")).toBe("allow");
  expect(read(make({ deny: ["Read(secrets/**)"] }), join(cwd, "secrets", "a"))).toBe("deny");
});

test("a rule is a tool with or without brackets", () => {
  expect(parseRule("Bash(git status:*)")).toEqual({ tool: "Bash", content: "git status:*" });
  expect([parseRule("Bash(*)"), parseRule("mcp__a"), parseRule("Bash()"), parseRule("no rule"), parseRule("")]).toEqual([{ tool: "Bash" }, { tool: "mcp__a" }, null, null, null]);
  const p = make({ deny: ["Skill(deploy)", "Agent(explore)"] });
  expect([p.decide("Skill", { skill: "deploy" }, { kind: "none" }).decision, p.decide("Skill", { skill: "a" }, { kind: "none" }).decision, p.decide("Agent", { subagent_type: "explore" }, { kind: "none" }).decision]).toEqual(["deny", "allow", "deny"]);
});

describe("the rules offered with a question", () => {
  const offered = (command: string) => make().suggest("Bash", { command }, { kind: "command", command });
  test("name the program and what it does, never one that runs anything", () => {
    expect(offered("git commit -m x")).toEqual(["Bash(git commit:*)"]);
    expect(offered("bun run build --x && tsc --noEmit | tail")).toEqual(["Bash(bun run build:*)", "Bash(tsc:*)"]);
    expect(offered("python3 a.py")).toEqual(["Bash(python3 a.py)"]);
    expect(offered("rm -rf dist")).toEqual(["Bash(rm -rf dist)"]);
    expect(offered("sh -c \"$X\"")).toEqual(['Bash(sh -c "$X")']);
    expect(offered("rm *")).toEqual([]);
  });
  test("allow the same call afterwards", () => {
    for (const command of ["git commit -m x", "bun run build && tsc --noEmit", "python3 a.py", "sh -c \"$X\"", "f() { a; }; f", "ls > a"]) {
      const p = make();
      expect({ command, is: bash(p, command) }).toEqual({ command, is: "ask" });
      p.allowForSession(p.suggest("Bash", {}, { kind: "command", command }));
      expect({ command, is: bash(p, command) }).toEqual({ command, is: "allow" });
    }
    const p = make();
    const odd = join(base, "o[d]d*", "a");
    for (const access of [{ kind: "write", paths: [join(cwd, "a")] }, { kind: "write", paths: [odd] }, { kind: "read", paths: ["/etc/hosts"] }] satisfies Access[]) {
      expect(p.decide("Edit", {}, access).decision).toBe("ask");
      p.allowForSession(p.suggest("Edit", {}, access));
      expect(p.decide("Edit", {}, access).decision).toBe("allow");
    }
    expect(write(p, join(base, "odd", "a"))).toBe("ask");
    const web: Access = { kind: "network", url: "https://docs.x.y/a" };
    expect(p.suggest("WebFetch", {}, web)).toEqual(["WebFetch(domain:docs.x.y)"]);
    p.allowForSession(p.suggest("WebFetch", {}, web));
    expect([p.decide("WebFetch", {}, web).decision, p.decide("WebFetch", {}, { kind: "network", url: "https://x.y" }).decision]).toEqual(["allow", "ask"]);
    // A rule for a site holds for a picture of it, too, but not where the page may go on to any other.
    expect(p.decide("Screenshot", {}, web).decision).toBe("allow");
    expect([p.decide("Screenshot", {}, { ...web, anywhere: true }).decision, p.suggest("Screenshot", {}, { ...web, anywhere: true })]).toEqual(["ask", []]);
  });
});
