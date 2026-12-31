import { readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

const WINDOWS = process.platform === "win32";
const PARTS = WINDOWS ? /[\\/]+/ : "/";

/**
 * Where a path really leads, as the kernel goes: `..` after a symlink is the parent of the link's target, and
 * a link to nothing still leads where a write would create the file. Permissions and the sandbox judge this
 * path, never the one that was typed. A chain of links without an end leads to "", which is inside nothing.
 *
 * On Windows a stream of a file (`a:b`) counts as the file. A path on another machine
 * (`\\host\share`) is only tidied: a look at it would already greet that machine with the person's sign-in.
 * `realTargetThere` looks all the same, for what is in a work directory there.
 */
export const realTarget = (path: string): string => leadsTo(path, false);
export const realTargetThere = (path: string): string => leadsTo(path, true);

function leadsTo(path: string, remote: boolean): string {
  let full = path;
  if (WINDOWS) {
    full = path.replace(/^[\\/]{2}[?.][\\/](?=[a-z]:)/i, "");
    if (onOtherMachine(full) && !remote) return resolve(full);
    if (!isAbsolute(full)) full = join(resolve("."), full);
  }
  let at = WINDOWS ? parse(resolve(full)).root : "/";
  const rest = (WINDOWS ? full.slice(parse(full).root.length) : full).split(PARTS).filter(Boolean);
  let hops = 0;
  while (rest.length) {
    let part = rest.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      at = dirname(at);
      continue;
    }
    if (WINDOWS) {
      // `.env::$DATA` and `.env.` are `.env` to the system.
      part = part.replace(/:.*$/s, "").replace(/[. ]+$/, "");
      if (!part) return "";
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
    if (WINDOWS) link = link.replace(/^[\\/]{2}\?[\\/](?=[a-z]:)/i, "");
    if (WINDOWS && onOtherMachine(link) && !remote) return resolve(link, ...rest);
    if (isAbsolute(link)) at = WINDOWS ? parse(resolve(at, link)).root : "/";
    rest.unshift(...(WINDOWS ? link.slice(parse(link).root.length) : link).split(PARTS).filter(Boolean));
  }
  return canonical(at);
}

/** Windows: a share of another machine, or a device; not a file on a drive. */
export const onOtherMachine = (path: string): boolean => WINDOWS && /^[\\/]{2}/.test(path);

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

const PROFILES = [".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout", ".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".profile", ".gitconfig", ".npmrc", ".config/fish", ".config/git", ".ssh", ...(WINDOWS ? [".minttyrc", "Documents/PowerShell", "Documents/WindowsPowerShell", "AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup"] : [])];
const SETTINGS = ["settings.json", "settings.local.json"];

type Guarded = { person: string; home: string; /** What hooks and MCP servers run (`programFiles`). */ programs?: readonly string[] };

/**
 * The files that commands started in `dir` name: a hook or an MCP server runs outside the sandbox, so whoever writes
 * its script leaves the sandbox at its next run. A link counts itself, and as the file it leads to.
 */
export function programFiles(commands: string[], dir: string): string[] {
  const words = commands.flatMap((command) => command.replace(/["'\\]/g, "").split(/[\s;|&()<>=`]+/)).filter((word) => word && !word.startsWith("-"));
  const paths = words.map((word) => word.replace(/^\$(?:CLAUDE_PROJECT_DIR|\{CLAUDE_PROJECT_DIR\})/, () => dir)).map((word) => (isAbsolute(word) ? word : join(dir, word)));
  return [...new Set(paths.filter(isFile).flatMap((path) => [join(realTarget(dirname(path)), basename(path)), realTarget(path)]))];
}

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * Why a write to `path` (real) is always the person's to allow: files that programs outside the sandbox run
 * or obey, so that a change in them would outlive every other limit. Null for any other path.
 */
export function guardedPath(path: string, opts: Guarded): string | null {
  const low = path.toLowerCase();
  const parts = low.split(sep);
  if (parts.includes(".git")) return "it is inside .git";
  const name = parts.at(-1)!;
  if (name === ".mcp.json") return "it says which MCP servers are started";
  if (parts.at(-2) === ".claude" && name.startsWith("settings")) return "it holds an agent's permissions and hooks";
  if (parts.some((part, i) => part === ".claude" && parts[i + 1] === "hooks")) return "hooks are run from there, outside the sandbox";
  if (opts.programs?.some((file) => file.toLowerCase() === low)) return "a hook or an MCP server runs it, outside the sandbox";
  if (dirname(low) === opts.home.toLowerCase() && name.startsWith("settings")) return "it holds the harness's own permissions and hooks";
  if (PROFILES.some((file) => within(join(opts.person, file).toLowerCase(), low))) return "it is a file of the person's shell or keys";
  return null;
}

/** The guarded paths below `dir` that can be named beforehand, for the sandbox to keep read-only; `.git` is its own matter there. */
export function guardedBelow(dir: string, opts: Guarded): string[] {
  const all = [join(dir, ".mcp.json"), ...[dir, opts.person].map((d) => join(d, ".claude", "hooks")), ...(opts.programs ?? []), ...[join(dir, ".claude"), join(opts.person, ".claude"), opts.home].flatMap((d) => SETTINGS.map((f) => join(d, f))), ...PROFILES.map((f) => join(opts.person, f))];
  return [...new Set(all.filter((path) => within(dir, path)))];
}
