import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { win32 } from "node:path";
import { hostShell } from "../host-tools.ts";

/**
 * The file a path in a shell command means. On POSIX that is the path. On Windows the shell is Git Bash, which has
 * names of its own: `/c/Users` is a drive, `/tmp` the person's temporary folder, and any other `/x` lies where Git is
 * installed.
 */

const WINDOWS = process.platform === "win32";

/** Git's folder, or null where it is unknown or its `fstab` gives folders other names. */
function gitRoot(): string | null {
  try {
    const root = win32.dirname(win32.dirname(hostShell("bash")));
    const mounts = readFileSync(win32.join(root, "etc", "fstab"), "utf8").split(/\r?\n/).filter((line) => /^\s*[^#\s]/.test(line));
    return mounts.every((line) => /^\s*none\s+(\/\s+cygdrive|\/tmp\s+usertemp)\s/.test(line)) ? root : null;
  } catch {
    return null;
  }
}
let root: string | null | undefined;

/** Absolute, but not tidied: the shell takes `..` after a link from where the link leads. Null when it cannot be told. */
export const shellPath: (text: string, cwd: string) => string | null = !WINDOWS
  ? (text, cwd) => (text.startsWith("/") ? text : `${cwd}/${text}`)
  : (text, cwd) => {
      const path = slashed(text);
      if (/^[a-z]:(\/|$)/i.test(path)) return path.length === 2 ? `${path}/` : path;
      // `C:x` is from the folder that the drive was last in.
      if (/^[a-z]:/i.test(path)) return null;
      if (path.startsWith("//")) return path;
      if (!path.startsWith("/")) return `${cwd}/${path}`;
      const drive = /^\/([a-z])(\/.*)?$/i.exec(path);
      if (drive) return `${drive[1]}:${drive[2] ?? "/"}`;
      if (path === "/dev/null" || path === "/dev/stdin") return path;
      if (/^\/tmp(\/|$)/.test(path)) return tmpdir() + path.slice(4);
      if (/^\/(dev|proc)(\/|$)/.test(path)) return null;
      root = root === undefined ? gitRoot() : root;
      return root && root + path;
    };

/** With `/` between its parts, as shells and patterns have it. */
export const slashed: (path: string) => string = WINDOWS ? (path) => path.replaceAll("\\", "/") : (path) => path;
