import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { WINDOWS } from "../testing.ts";
import { parseCommand, programs, readsOnly } from "./command.ts";
import { realTarget } from "./real-path.ts";
import { shellPath, slashed } from "./shell-path.ts";

test.skipIf(WINDOWS)("on POSIX a path in a command is the path", () => {
  expect([shellPath("/c/a", "/w"), shellPath("../a", "/w"), shellPath("a\\b", "/w"), slashed("a\\b")]).toEqual(["/c/a", "/w/../a", "/w/a\\b", "a\\b"]);
});

test.skipIf(!WINDOWS)("Git Bash's names are read as the files they mean", () => {
  const cwd = "C:\\w";
  expect([shellPath("/c/a", cwd), shellPath("/d", cwd), shellPath("C:\\a\\b", cwd), shellPath("c:", cwd), shellPath("..\\a", cwd), shellPath("/dev/null", cwd)]).toEqual(["c:/a", "d:/", "C:/a/b", "c:/", "C:\\w/../a", "/dev/null"]);
  expect([shellPath("/tmp/a", cwd), shellPath("//host/share/a", cwd)]).toEqual([`${tmpdir()}/a`, "//host/share/a"]);
  // Where these are is known to the shell alone.
  expect([shellPath("C:a", cwd), shellPath("/proc/self/environ", cwd), shellPath("/dev/tcp/x/1", cwd)]).toEqual([null, null, null]);
  expect(shellPath("/etc/hosts", cwd)).toMatch(/Git\/etc\/hosts$/);
});

test.skipIf(!WINDOWS)("other ways to write a path lead to the same file, and another machine is not asked", () => {
  const file = "C:\\Windows\\win.ini";
  for (const way of ["c:/windows/WIN.INI", "C:\\Windows\\.\\System32\\..\\win.ini", "C:\\Windows\\win.ini. ", "C:\\Windows\\win.ini::$DATA", "\\\\?\\C:\\Windows\\win.ini"]) expect({ way, to: realTarget(way).toLowerCase() }).toEqual({ way, to: file.toLowerCase() });
  expect(realTarget("//host/share/../share/a")).toBe("\\\\host\\share\\a");
});

test.skipIf(!WINDOWS)("a program is known with its ending and in any case", () => {
  expect(programs("C:/x/RM.EXE a")).not.toBeNull();
  expect(parseCommand("RM.EXE a").why).toBeFalsy();
  for (const command of ["cat C:a", "cat /proc/self/environ", "RM.EXE a", "grep -fC:a x"]) expect({ command, readOnly: readsOnly(command, { cwd: "C:\\w" }).readOnly }).toEqual({ command, readOnly: false });
});
