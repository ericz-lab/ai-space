import { expect, test } from "bun:test";
import { renderCompletion } from "./completion.ts";
import { NOUNS } from "./main.ts";
import { runCli } from "./testing.ts";
import { UsageError } from "./types.ts";

test("the completion scripts name every noun and verb", () => {
  for (const shell of ["zsh", "bash"]) {
    const s = renderCompletion(shell, NOUNS);
    for (const n of NOUNS) {
      expect(s).toContain(n.name);
      if (Object.keys(n.verbs).length > 1) for (const v of Object.keys(n.verbs)) expect(s).toContain(v);
    }
  }
  for (const shell of ["zsh", "bash"]) expect(renderCompletion(shell, NOUNS)).toContain("-c --continue -r --resume --on --model --permission --effort -p --print --deny");
  expect(renderCompletion("zsh", NOUNS)).toStartWith("#compdef space");
  expect(renderCompletion("bash", NOUNS)).toContain("complete -o default -F _space space");
  expect(() => renderCompletion("fish", NOUNS)).toThrow(UsageError);
});

test.skipIf(!Bun.which("bash"))("bash completes the conversation's flags, alone and after `code`, and no other noun's", async () => {
  const complete = async (...words: string[]) => {
    const script = `${renderCompletion("bash", NOUNS)}\nCOMP_WORDS=("$@"); COMP_CWORD=$(($# - 1)); _space; printf '%s\\n' "\${COMPREPLY[@]}"`;
    return (await new Response(Bun.spawn(["bash", "-c", script, "-", "space", ...words], { stderr: "inherit" }).stdout).text()).trim().split("\n");
  };
  expect(await complete("--re")).toEqual(["--resume"]);
  expect(await complete("code", "--p")).toEqual(["--permission", "--print"]);
  expect(await complete("-c", "--mo")).toEqual(["--model"]);
  expect(await complete("task", "--re")).toEqual([""]);
  expect(await complete("codex")).toEqual(["codex-upgrade"]);
});

test("space completion zsh prints the script", async () => {
  const r = await runCli(["completion", "zsh"]);
  expect(r.code).toBe(0);
  expect(r.out[0]).toBe("#compdef space");
});
