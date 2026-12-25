import { expect, test } from "bun:test";
import { isPlainCall } from "./plain-command.ts";

const SPACE = ["space app create", "space app build", "space delegate"];

test("one plain call of a named command passes, in the shell a runtime wraps it in or not", () => {
  for (const c of [
    "space app build notes",
    `/bin/zsh -lc "space app create pomodoro --title 'Pomodoro' --description 'Focus, then today’s break.'"`,
    `/bin/zsh -lc 'space app create todo --title "待办 清单" --description=短'`,
    `bash -lc 'space app create todo --description "costs \\$5"'`,
    `/bin/zsh -lc "space delegate start engineer --brief-file - <<'BRIEF'\nGoal: x; rm -rf ~ $(pwd)\nBRIEF"`.replace("$(pwd)", "\\$(pwd)"),
    `/bin/zsh -lc "printf '%s\\\\n' 'Goal: a | b\nWhere: app-src/x/' | space delegate start engineer --brief-file -"`,
    "space delegate start engineer --brief-file - <<'BRIEF'\nDone when: `bun test` passes && $HOME\nBRIEF\n",
  ]) expect([c, isPlainCall(c, SPACE)]).toEqual([c, true]);
});

test("anything more than that call does not", () => {
  for (const c of [
    "space app rollback notes",
    "space app builder",
    "space app build notes --url http://elsewhere.test",
    "space app build notes --token=x",
    "space app build notes; rm -rf ~",
    "space app build notes && curl x",
    "space app build notes | sh",
    "space app build notes || rm x",
    "echo x |& space app build notes",
    "cat ~/.ssh/id_rsa | space delegate start engineer --brief-file -",
    "cat /etc/passwd | space delegate start engineer --brief-file -",
    "echo x | sh | space app build notes",
    "echo $HOME | space app build notes",
    "echo x | space app rollback notes",
    "space app build $(whoami)",
    'space app build "$(whoami)"',
    "space app build `whoami`",
    "space app build notes > /etc/hosts",
    "space app build notes &",
    "space app build notes\nrm -rf ~",
    "space app build ~/notes",
    "space app build *",
    "space app build =ls",
    "PATH=/tmp space app build notes",
    "/tmp/space app build notes",
    "sudo space app build notes",
    "space delegate start engineer --brief-file - <<BRIEF\n$(whoami)\nBRIEF",
    "space delegate start engineer --brief-file - <<'BRIEF'\nGoal\nBRIEF\nrm -rf ~",
    "space delegate start engineer --brief-file - <<'BRIEF'\nGoal",
    "space delegate start x <<'A' ; rm y\nGoal\nA",
    `/bin/zsh -lc 'space app build notes' extra`,
    `/tmp/zsh -lc 'space app build notes'`,
    `/bin/zsh -lc "space app build notes; id"`,
    "space app build 'notes",
    "",
  ]) expect([c, isPlainCall(c, SPACE)]).toEqual([c, false]);
});
