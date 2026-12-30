import { expect, test } from "bun:test";
import { pastNpmShim } from "./npm-shim.ts";

const DIR = String.raw`C:\Users\dana\AppData\Roaming\npm`;
const NODE = String.raw`C:\Program Files\nodejs\node.exe`;
const CODEX = String.raw`${DIR}\node_modules\@openai\codex\bin\codex.js`;
const CLAUDE = String.raw`${DIR}\node_modules\@anthropic-ai\claude-code\bin\claude.exe`;
// As npm's cmd-shim writes them, for a script and for a program.
const HEAD = ["@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0"];
const files: Record<string, string> = {
  [`${DIR}\\codex.cmd`]: [...HEAD, "", String.raw`IF EXIST "%dp0%\node.exe" (`, String.raw`  SET "_prog=%dp0%\node.exe"`, ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "", String.raw`endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*`, ""].join("\r\n"),
  [`${DIR}\\claude.cmd`]: [...HEAD, String.raw`"%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*`, ""].join("\r\n"),
  [`${DIR}\\own.cmd`]: "@echo off\r\nset X=1\r\nmytool %*\r\nexit /b 0\r\n",
  [CODEX]: "",
  [CLAUDE]: "",
};
const probe = (over: Record<string, string | undefined> = {}, node: string | null = NODE) => {
  const all = { ...files, ...over };
  return {
    which: (name: string) => (name === "node" ? node : all[`${DIR}\\${name}.cmd`] !== undefined ? `${DIR}\\${name}.cmd` : null),
    exists: (path: string) => all[path] !== undefined,
    read: (path: string) => all[path] ?? "",
  };
};
const args = ["--append-system-prompt", 'line one\nline "two" 100% & more'];
const run = (bin: string, p = probe(), platform = "win32") => pastNpmShim([bin, ...args], {}, platform, p);

test("an npm shim on Windows is passed by: what it starts gets the arguments as they are", () => {
  expect(run("claude")).toEqual([CLAUDE, ...args]);
  expect(run(`${DIR}\\claude.cmd`)).toEqual([CLAUDE, ...args]);
  expect(run("codex")).toEqual([NODE, CODEX, ...args]);
  expect(run("codex", probe({ [`${DIR}\\node.exe`]: "" }))).toEqual([`${DIR}\\node.exe`, CODEX, ...args]);
});

test("anything else is started as given", () => {
  expect(run("claude", probe(), "darwin")).toEqual(["claude", ...args]);
  expect(run(CLAUDE)).toEqual([CLAUDE, ...args]);
  expect(run("missing")).toEqual(["missing", ...args]);
  expect(run("own")).toEqual(["own", ...args]);
  expect(run("claude", probe({ [CLAUDE]: undefined }))).toEqual(["claude", ...args]);
  expect(run("codex", probe({}, null))).toEqual(["codex", ...args]);
  expect(run("codex", probe({}, `${DIR}\\node.cmd`))).toEqual(["codex", ...args]);
});
