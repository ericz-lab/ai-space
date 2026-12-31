import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

/**
 * Where a path really leads, as the kernel goes: `..` after a symlink is the parent of the link's target, and
 * a link to nothing still leads where a write would create the file. Permissions and the sandbox judge this
 * path, never the one that was typed. A chain of links without an end leads to "", which is inside nothing.
 */
export function realTarget(path: string): string {
  if (process.platform === "win32") return canonical(resolve(path));
  const rest = path.split("/").filter(Boolean);
  let at = "/";
  let hops = 0;
  while (rest.length) {
    const part = rest.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      at = dirname(at);
      continue;
    }
    const next = join(at, part);
    let link: string;
    try {
      link = readlinkSync(next);
    } catch {
      at = next;
      continue;
    }
    if (++hops > 40) return "";
    if (isAbsolute(link)) at = "/";
    rest.unshift(...link.split("/").filter(Boolean));
  }
  return canonical(at);
}

/** The disk's own spelling of what exists (`.ENV` is `.env` where the disk ignores case); the rest as given. */
function canonical(path: string): string {
  const missing: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      return join(realpathSync.native(at), ...missing);
    } catch {
      if (dirname(at) === at) return path;
      missing.unshift(basename(at));
    }
  }
}

/** Whether `path` is `dir` or below it; both already real. */
export const within = (dir: string, path: string): boolean => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

const PROFILES = [".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout", ".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".profile", ".gitconfig", ".npmrc", ".config/fish", ".config/git", ".ssh"];
const SETTINGS = ["settings.json", "settings.local.json"];

/**
 * Why a write to `path` (real) is always the person's to allow: files that programs outside the sandbox run
 * or obey, so that a change in them would outlive every other limit. Null for any other path.
 */
export function guardedPath(path: string, opts: { person: string; home: string }): string | null {
  const low = path.toLowerCase();
  const parts = low.split(sep);
  if (parts.includes(".git")) return "it is inside .git";
  const name = parts.at(-1)!;
  if (name === ".mcp.json") return "it says which MCP servers are started";
  if (parts.at(-2) === ".claude" && name.startsWith("settings")) return "it holds an agent's permissions and hooks";
  if (dirname(low) === opts.home.toLowerCase() && name.startsWith("settings")) return "it holds the harness's own permissions and hooks";
  if (PROFILES.some((file) => within(join(opts.person, file).toLowerCase(), low))) return "it is a file of the person's shell or keys";
  return null;
}

/** The guarded paths below `dir` that can be named beforehand, for the sandbox to keep read-only; `.git` is its own matter there. */
export function guardedBelow(dir: string, opts: { person: string; home: string }): string[] {
  const all = [join(dir, ".mcp.json"), ...[join(dir, ".claude"), join(opts.person, ".claude"), opts.home].flatMap((d) => SETTINGS.map((f) => join(d, f))), ...PROFILES.map((f) => join(opts.person, f))];
  return [...new Set(all.filter((path) => within(dir, path)))];
}
