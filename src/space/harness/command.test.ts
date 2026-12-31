import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callsSpace, commandNetwork, drastic, isReadOnlyCommand, parseCommand, readsOnly, simpleCommands, wantsNetwork, wordsText } from "./command.ts";
import { shellPath } from "./shell-path.ts";

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-command-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const parts = (command: string) => simpleCommands(parseCommand(command, "/home/me").items).map((p) => wordsText(p.words));

test("a command is split at every joint, also inside substitutions, groups and scripts of the shell", () => {
  expect(parts("a 1 && b '2;3' | c \"x && y\" || d; e & f\ng # h\n")).toEqual(["a 1", "b 2;3", "c x && y", "d", "e", "f", "g"]);
  expect(parts('echo "$(rm -rf x)" `ls y`')).toEqual(['echo "$(rm -rf x)" `ls y`', "rm -rf x", "ls y"]);
  expect(parts("(cd a && rm b) > c")).toContain("rm b");
  expect(parts("if test -f a; then rm a; else ls; fi")).toEqual(["test -f a", "rm a", "ls"]);
  expect(parts("for f in a b; do rm $f; done")).toEqual(["rm $f"]);
  expect(parts("diff <(rm a) b")).toContain("rm a");
  expect(parts("cat <<EOF\n$(rm a) `rm b`\nEOF\nls")).toEqual(["cat", "rm a", "rm b", "ls"]);
  expect(parts("cat <<'EOF'\n$(rm a)\nEOF\nls")).toEqual(["cat", "ls"]);
  expect(parts("cat ~/x $HOME/y \"${HOME}/z\" '~/q'")).toEqual(["cat /home/me/x /home/me/y /home/me/z ~/q"]);
  expect(parts("r\\m 'a'b\"c\"")).toEqual(["rm abc"]);
});

test("what the reader does not know is not understood", () => {
  for (const command of ["case x in a) rm b;; esac", "f() { rm a; }", "function f { rm a; }", "echo $((x[1]))", "a=(1 2)", "[[ a == b ]]", "echo 'open", 'echo "open', "echo $(ls", "ls )", "cat <<EOF\nx", "echo ${x@P}", "echo ${!x}", "ls >", "ls\rrm a"]) {
    expect({ command, why: !!parseCommand(command).why }).toEqual({ command, why: true });
    expect(isReadOnlyCommand(command)).toBe(false);
  }
});

const READ = [
  "ls", "ls -la src", "cat a.txt b.txt", "head -n 20 a | tail -5", "grep -rn 'foo|bar' src", "rg --files -g '*.ts'", "rg foo src | wc -l", "find . -name '*.ts' -not -path './node_modules/*'", "wc -l *.ts",
  "git status", "git log --oneline -5", "git diff HEAD~1 -- src", "git show HEAD:a.ts", "git branch -a", "git branch --contains abc", "git remote -v", "git stash list", "git config --get user.name", "git --no-pager log -p", "git -C src status", "git worktree list",
  "sed -n '1,20p' a", "sed -n '/start/,/end/p' a", "sed 's/a/b/g' a", "sed -n '/^[a-z]*:/p' a", "sed -E 's/[[:space:]]+/ [/g' a", "sed 's/\\[a\\]/b/' a", "sed '/[^#]/!d' a", "awk '{print $1}' a", "awk -F, 'NR==2 {print $3}' a", "jq '.a[] | .b' a.json", "sort -u a | uniq -c", "echo hi", 'echo "exit $?"', "cd src && ls", "ls 2>/dev/null", "ls > /dev/null 2>&1", "test -f a && echo yes || echo no", "[ -f a ]",
  "node --version", "date +%F", "pwd; whoami", "diff a b", "LC_ALL=C sort a", "command -v bun", "set -euo pipefail; ls", "ls -d .*", "ls -lad .*", "ls .g*", "rg x .g*", "rg -g '.*' x", "du -sh .[a-z]*", "file .*", "cat src/*/a.ts", "grep x .e*", "grep x .*", "grep -r x .g*", "cat <<< \"$USER\"", "cat <<EOF\n$USER\nEOF", "cat <<'EOF'\n$API_KEY\nEOF", "cat <<EOF\nhello\nEOF", "echo $(git rev-parse HEAD)", "tr '/' '_' < a", "xxd -l 16 a", "xxd -s 0x10 -c 8 5", "uniq -f 1 -s 2 a", "uniq -cf 1 a",
  "cat <<EOF\ndocker run \\\n  -p 80 x\nEOF", "cat <<'EOF'\na\\\nEOF", "cat <<EOF\na \\\\\nEOF", "cat <<-EOF\n\ta \\\n\tb\n\tEOF",
  "echo \"`git log --format=\\\"%h %s\\\" -1`\"", "echo `git log --format=\"%h %s\" -1`", "cat {a}", "git show HEAD@{1}:a", "cat '{a,b}' \"{c,d}\"", "echo {a,b}", "for i in {1..3}; do echo $i; done", "for _ in 1 2; do ls; done", "for f in $(ls) *.ts; do echo \"$f\"; done", "echo ${HOME:1} ${HOME:1:3} ${HOME: -3} ${x:-a} ${x:+b} ${x-a} ${HOME#/} ${HOME%/*} ${HOME//a/b}", "[ $? -eq 0 ]", "printf '%s\\n' \"$x\"", "grep -E 'a{1,2}' b",
];
const CHANGE = [
  "", "rm a", "touch a", "ls > out", "ls >> out", "ls &> out", "ls >| out", "ls 2> err", "cat a | tee b", "echo $(touch a)", "echo `touch a`", "ls; rm a", "ls\nrm a", "ls & rm a", "diff <(touch a) b", "ls >(tee x)", "cat <<EOF\n$(touch a)\nEOF",
  "find . -delete", "find . -exec rm {} +", "find . -fprint x", "find * -name x", "find . $X", "sort -o a b", "sort -uo a b", "sort --outp=a b", "uniq a b", "uniq a 5", "uniq 5 6", "uniq -c 5 6", "uniq -- -f 5", "uniq a*", "cat .*/secret", "grep -r x .*", "rg x ./.*", "rg x .?", "diff -r ./.? src", "ls -R ./.*", "ls .*", "find .* -name x", "du -sh .*", "tree .*", "xxd src/a?", "xxd a b", "xxd a 5", "xxd -s -l 5 6", "xxd -r a b", "tree -o x", "file -C -m x", "base64 -o x a", "rg --pre ./x foo", "fd -x rm", "fd --exec rm",
  "sed -i s/a/b/ a", "sed -n -i p a", "sed 's/a/b/' -i a", "sed 's/a/b/w x' a", "sed 's/a/b/e' a", "sed 'w x' a", "sed '1e id' a", "sed -f x a", "sed -n '1p;w x' a", "sed -n '/[/ s/]/w sub/g' a", "sed 's/[/]/w x/' a", "sed -n '/[]/ s/]/w x/g' a", "sed -n '/[^]/ s/]/w x/g' a", "awk '{print > \"x\"}' a", "awk 'BEGIN{system(\"id\")}'", "awk '{print | \"sh\"}' a", "awk -f x a", "awk -i inplace x a", "awk 'BEGIN{while((getline l < \"/etc/passwd\")>0) print l}'",
  "git commit -m x", "git checkout .", "git branch new", "git branch -D x", "git branch --contains x -D y", "git tag v1", "git remote add a b", "git remote show origin", "git stash", "git stash drop", "git config a.b c", "git config --get a --unset", "git diff --output=x", "git diff --outp x", "git log --ext-diff -p", "git grep -Oless x", "git grep --open=less x", "git -c core.pager=x log", "git --git-dir=x log", "git reflog expire --all", "git worktree add x", "git fetch",
  "FOO=1 ls", "PATH=. ls", "x=1", "GIT_PAGER=x git log", "env", "env ls", "xargs rm", "ls | xargs cat", "sudo ls", "bash -c ls", "eval ls", "python3 a.py", "node -e 1", "bun test", "./ls", "src/ls", "$X", "$(echo rm) a", "l* a", "cd $X && ls", "cd && ls", "cd - && ls", "echo $API_KEY", "set", "set | grep KEY", "cat <<< $API_KEY", "cat <<< \"a ${API_KEY:0:9}\"", "cat <<EOF\n$API_KEY\nEOF", "for x in $API_KEY; do echo $x; done", "for PATH in ./evil; do cat a; done", "for GIT_DIR in x; do FOO=1 ls; done", "for PS4 in '$(touch a)'; do set -x; ls; done", "for PS4 in *; do set -x; ls; done", "for x in a; do echo ${HOME:x}; done", "echo ${HOME:0:x}", "echo ${BASH_VERSINFO[@]:x:1}", "printf '-va[$(touch a)]' x", "test $x 'a[$(touch a)]'", "printf '%s' \"$MY_TOKEN\"", "printf -v 'a[$(id)]' x", "test -v 'a[$(id)]'", "jq env a", "jq '$ENV.X' a", "date 010100002026", "hostname x", "command rm x", "curl x", "cat {a,b}", "cat ~root/x", "cat $'a'", "exec ls", "source x", ". x", "ps auxe",
];
/** Texts that bash ends somewhere else than a quick reader would: what follows runs. */
const HIDDEN = [
  "cat <<EOF\nEO\\\nF\ntouch a\nEOF", "cat <<EOF\na\\\nEOF\necho '\nEOF\ntouch a #'", "cat <<-EOF\n\tEO\\\nF\ntouch a\nEOF", "cat <<$HOME\n$HOME\ntouch a\n/home/me", 'cat <<"$HOME"\n$HOME\ntouch a\n/home/me', "cat <<~\n~\ntouch a\n/home/me", "cat <<$X\n$X\ntouch a\n\n", "cat <<EO\\\nF\n$(touch a)\nEOF",
  "echo \"`echo \\\"'\\\" ; touch a; echo \\\"'\\\"`\"",
  'find {"a b",victim,-delete}', "cat {'x y',/etc/hosts}", 'sort {a\\ b,-ox,in}', `cat {"${"a".repeat(600)}",/etc/hosts}`, 'cat x{"1 "..3}', "[ {-v,'a[$(id)]'} ]",
  // bash joins the lines before it looks at `$`, `<` or `$(`.
  "echo \"$\\\n(touch a)\"", "echo $\\\n(touch a)", "cat <<EOF\n$\\\n(touch a)\nEOF", "cat <<-EOF\n\t$\\\n(touch a)\n\tEOF", "echo `cat <<EOF\n$\\\\\n(touch a)\nEOF\n`", "cat <\\\n<EOF\necho '\nEOF\ntouch a #'", "echo $(\\\n(echo '$(touch a)'))", "cat <\\\n(touch a)", "cat $HOME\\\nX/a", "cat \"$HO\\\n\\\nME/a\"",
  // bash 3 counts brackets and quotes to the end of a substitution, whatever they stand in.
  "echo $(cat <<EOF)\ntouch a\nEOF", "echo \"$(cat <<EOF)\"\ntouch a\nEOF", "cat <(cat <<EOF)\ntouch a\nEOF", "echo $(cat <<'EOF'\n) ; touch a #\nEOF\n)", "echo \"$(cat <<'EOF'\n)\" ; touch a #\nEOF\n)\"", "echo \"$(cat <<'EOF'\n'\nEOF\n)\"; echo ')\" ; touch a #'", "echo \"$(echo a # )\" ; touch a \"\n)\"", "cat <<EOF $(echo a\necho '\nEOF\ntouch a #')\nb\nEOF",
  // It joins lines in there also where nothing is expanded.
  "echo $(cat <<'EOF'\n#\\\n'\n)\ntouch a\nEOF\n)",
  "echo $(cat <<'EOF'\nEO\\\nF\ntouch a\nEOF\n)", "echo \"$(cat <<'EOF'\n \\\nEOF\necho '\nEOF\ntouch a #'\n)\"", "echo \"$(ls # x \\\n echo '\n touch a #'\n)\"", "echo $(ls # x \\\n echo '\n touch a #'\n)", "echo `ls # x \\\n echo '\n touch a #'\n`", "echo `cat <<'EOF'\n \\\nEOF\necho '\nEOF\ntouch a #'\n`", "echo `echo a \\\\\\\n# ; touch a #\n`",
];
/** The same forms where they hide nothing. */
const PLAIN = [
  "ls \\\n  -la \\\n  src", "cat a &&\\\nls", "cat a |\\\n  head -5", "cat a\\\n  b", "echo \"a \\\nb\\\nc $HOME \\\n d\"", "cat <<EOF\n$HOME \\\n$USER a\\\nb\nEOF",
  "echo \"$(cat <<'EOF'\nfix(a): it doesn't (yet) do `b`\nEOF\n)\"", "echo \"$(cat <<EOF\nfix(a): \"b\" (c)\nEOF\n)\"", "echo \"$(cat <<'EOF'\ndocker run \\\n  -p 80 x\nEOF\n)\"", "echo $(ls) # a (b", "ls # a \\\nls", "echo \"$(ls \\\n  -la)\"", "echo $(ls # a (b)\n)", "echo \"$(basename \"$(pwd)\")\"",
];
test("commands that only read", () => {
  for (const command of READ) expect({ command, judged: readsOnly(command, { cwd: dir }) }).toMatchObject({ command, judged: { readOnly: true } });
});
test("commands that may do more", () => {
  for (const command of CHANGE) expect({ command, readOnly: isReadOnlyCommand(command) }).toEqual({ command, readOnly: false });
});
test("a command that hides behind quotes, braces or a here-document is seen", () => {
  for (const command of HIDDEN) expect({ command, readOnly: readsOnly(command, { cwd: dir, home: "/home/me" }).readOnly }).toEqual({ command, readOnly: false });
  // What programs go by is set as `EDITOR=x ls` would.
  process.env.HARNESS_TEST_NAME = "x";
  expect(isReadOnlyCommand("for HARNESS_TEST_NAME in a; do ls; done")).toBe(false);
  delete process.env.HARNESS_TEST_NAME;
  expect(isReadOnlyCommand("for HARNESS_TEST_NAME in a; do ls; done")).toBe(true);
  for (const command of PLAIN) expect({ command, readOnly: readsOnly(command, { cwd: dir, home: "/home/me" }).readOnly }).toEqual({ command, readOnly: true });
  for (const command of HIDDEN) expect({ command, space: callsSpace(`space app list; ${command}`) }).toEqual({ command, space: false });
});

describe("the files it reads", () => {
  const paths = (command: string, cwd = "/w") => {
    const judged = readsOnly(command, { cwd, home: "/home/me" });
    return judged.readOnly ? judged.paths : judged.why;
  };
  /** On Windows Git Bash has its own `/etc`. */
  const at = (path: string) => shellPath(path, "/w")!;
  test("are named by words, redirections, flags and a cd before them", () => {
    expect(paths("cat /etc/passwd")).toContain(at("/etc/passwd"));
    expect(paths("cat ~/.ssh/id_rsa")).toContain(at("/home/me/.ssh/id_rsa"));
    expect(paths("cat < ../x")).toContain("/w/../x");
    expect(paths("grep -f/etc/passwd x")).toContain(at("/etc/passwd"));
    expect(paths("grep --file=../y x")).toContain("/w/../y");
    expect(paths("grep -e x /etc/passwd")).toContain(at("/etc/passwd"));
    expect(paths("grep /not/a/file a")).not.toContain("/not/a/file");
    expect(paths("cd sub && cat ../a")).toContain("/w/sub/../a");
    expect(paths("cd /etc; cat passwd")).toEqual(expect.arrayContaining([at("/etc"), at("/etc/passwd"), "/w/passwd"]));
    expect(paths("(cd /etc) && cat passwd")).not.toContain(at("/etc/passwd"));
    expect(paths("cat /etc/pass*")).toContain(at("/etc/"));
    expect(paths("git diff /etc/passwd /dev/null")).toContain(at("/etc/passwd"));
    expect(paths("git -C /other log")).toContain(at("/other"));
  });
  test("a cd in a loop and .. behind a pattern are refused", () => {
    expect(paths("for i in 1 2 3; do cd ..; done; cat x")).toMatch(/loop/);
    expect(paths("cat */../../x")).toMatch(/not known/);
  });
  test("a pattern counts the links it may match", () => {
    symlinkSync("/etc/passwd", join(dir, "link"));
    expect(paths("cat l*", dir)).toContain(join(dir, "link"));
    expect(paths("cat x*", dir)).not.toContain(join(dir, "link"));
  });
});

test("git in a bare repository inside the project is not only reading: its config may name programs", () => {
  const bare = join(dir, "fixtures", "repo");
  for (const sub of ["objects", "refs"]) mkdirSync(join(bare, sub), { recursive: true });
  writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
  expect(readsOnly("git status", { cwd: dir }).readOnly).toBe(true);
  expect(readsOnly("cd fixtures/repo && git status", { cwd: dir }).readOnly).toBe(false);
  expect(readsOnly("git -C fixtures/repo status", { cwd: dir }).readOnly).toBe(false);
  expect(readsOnly("git -C fixtures/repo/HEAD status", { cwd: dir }).readOnly).toBe(false);
  // The same in two places, and with a HEAD that is a link: git takes both.
  const split = join(dir, "fixtures", "split"), linked = join(dir, "fixtures", "linked");
  mkdirSync(split);
  writeFileSync(join(split, "HEAD"), "ref: refs/heads/main\n");
  expect(readsOnly("cd fixtures/split && git diff", { cwd: dir }).readOnly).toBe(true);
  writeFileSync(join(split, "commondir"), "../repo\n");
  expect(readsOnly("cd fixtures/split && git diff", { cwd: dir }).readOnly).toBe(false);
  for (const sub of ["objects", "refs"]) mkdirSync(join(linked, sub), { recursive: true });
  symlinkSync("refs/heads/none", join(linked, "HEAD"));
  expect(readsOnly("cd fixtures/linked && git diff", { cwd: dir }).readOnly).toBe(false);
});

test("programs of the network are found through other programs", () => {
  for (const command of ["curl x", "git push", "git -C a fetch", "ls && npm install", "bun i", "sudo -u root curl x", "sh -c 'wget x'", "echo $(curl x)", "case x in a) curl x;; esac", "$X; curl y", "npx tsc", "yarn", "timeout 5 ssh host", "curl http://localhost.x.y", "curl localhost https://x.y"]) expect({ command, net: wantsNetwork(command) }).toEqual({ command, net: true });
  for (const command of ["ls", "git commit -m push", "bun test", "npm run build", "docker --version", "echo curl", "bun run install-hooks", "curl -s http://localhost:3000/a", "curl -X POST 127.0.0.1:80 -d x"]) expect({ command, net: wantsNetwork(command) }).toEqual({ command, net: false });
  expect(commandNetwork("./deploy.sh", "acceptEdits")).toBe(false);
  expect(commandNetwork("./deploy.sh", "default")).toBe(true);
  expect(commandNetwork("cat a", "plan")).toBe(false);
});

test("commands that throw work away or want more rights are told apart", () => {
  for (const command of ["rm -rf .", "rm -rf *", "rm -fr ./", "rm -r --force /", "rm -rf ~", "rm -rf .git", "rm -rf ../x", "rm -rf $X", "ls; rm -rf ./*", "sh -c 'rm -rf .'", "git clean -fdx", "git reset --hard HEAD~1", "sudo ls", "git -C a clean -f"]) expect({ command, why: !!drastic(command, "/home/me") }).toEqual({ command, why: true });
  for (const command of ["rm a", "rm -rf dist", "rm -rf ./build/x", "git reset HEAD a", "git clean -n", "bun test"]) expect({ command, why: !!drastic(command, "/home/me") }).toEqual({ command, why: false });
});

test("only a plain call of the Space runs outside the sandbox", () => {
  for (const command of ["space app list", "space app list 2>&1 | head -5", "space app list --json | jq '.[].name'", "cd /x && space app check", 'space notify "$TEXT"', "space a; space b 2>/dev/null"]) expect({ command, is: callsSpace(command) }).toEqual({ command, is: true });
  for (const command of ["echo space", "./space x", "PATH=. space x", "space x > f", "space x && cat f", "space x | grep -r foo", "space x | grep foo -r .", "space x | tee f", "space $(cat f)", "space a && bun b.ts", "bash -c 'space x'", "while true; do space x; done", "space x | sort -o f"]) expect({ command, is: callsSpace(command) }).toEqual({ command, is: false });
});
