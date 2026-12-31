import { readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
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

/** Words after which the next one is the program, or the script that one runs. */
const STARTS = /^(-.*|(ba|z|da|k)?sh|bun|node|tsx|deno|python[\d.]*|ruby|perl|php|run|env|exec|command|nice|nohup|time|sudo|source|\.|if|then|else|elif|do|while|!)$/;
const SCRIPT = /\.(sh|bash|zsh|fish|[cm]?[jt]sx?|py|rb|pl|php|lua|ps1|bat|cmd|exe)$/i;

/**
 * The files that commands started in `dir` name: a hook or an MCP server runs outside the sandbox, so whoever writes
 * its script leaves the sandbox at its next run. A link counts itself, and as the file it leads to; a script counts
 * before it is there. It is read as text: what a variable of the command's own holds is not known. With `data` a
 * file that cannot be run is left out: an MCP server is often given a database to work on.
 */
export function programFiles(commands: string[], dir: string, home = homedir(), data = false): string[] {
  const out = new Set<string>();
  for (const command of commands) {
    /** Where it may be: after a `cd` a relative name can be there or here. */
    const places = [dir];
    const at = (word: string) => {
      const path = word.replace(/^\$(?:CLAUDE_PROJECT_DIR\b|\{CLAUDE_PROJECT_DIR[^}]*\})/, () => dir).replace(/^(?:~|\$HOME|\$\{HOME[^}]*\})(?=\/|$)/, () => home).replace(/^\$(?:PWD\b|\{PWD[^}]*\})/, ".");
      return isAbsolute(path) ? [path] : places.map((place) => join(place, path));
    };
    for (const part of command.replace(/["'\\]/g, "").replace(/\$\(pwd\)|`pwd`/g, "$PWD").split(/[;|&()`\n]+/)) {
      const words = part.split(/[\s<>]+/).filter(Boolean);
      const to = words[words.indexOf("cd") + 1];
      if (to && words.includes("cd")) places.push(...at(to));
      let runs = true;
      for (const word of words) {
        const file = word.replace(/^-*\w[\w-]*=/, "");
        const starts = runs && file === word;
        for (const path of file && !file.startsWith("-") ? at(file) : []) if (isFile(path, data && !starts) || SCRIPT.test(file) || (starts && file.includes("/"))) for (const real of [join(realTarget(dirname(path)), basename(path)), realTarget(path)]) out.add(real);
        runs &&= STARTS.test(basename(word)) || file !== word;
      }
    }
  }
  return [...out];
}

const isFile = (path: string, runnable = false): boolean => {
  try {
    const stat = statSync(path);
    return stat.isFile() && (!runnable || (stat.mode & 0o111) !== 0);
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
