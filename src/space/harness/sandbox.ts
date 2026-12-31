import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { hostShell } from "../host-tools.ts";
import { guardedBelow, realTarget, within } from "./real-path.ts";
import { secretPaths, spacePorts } from "./secrets.ts";
import type { Sandbox } from "./types.ts";

/**
 * The machine's sandbox for commands (docs/harness.md#sandbox): Seatbelt on macOS, bubblewrap on Linux, where it
 * works. A command reads everything and writes only below the given directories, in a cache of the sandbox's own,
 * and in `/tmp`, though not to what was there before. Credentials are not read (secrets.ts), and the Space's own
 * Server is not reached: it does whatever its operator asks. Read-only there too are the files that programs outside obey: git's hooks and config, `.mcp.json`,
 * agents' settings (real-path.ts). Without `network` only this machine itself can be reached.
 */

type Env = Record<string, string | undefined>;
/** `/tmp`, where many programs write without asking for `TMPDIR`, and what was in it before: other programs' files. */
type Shared = { dir: string; taken: string[] };
type Rules = { writable: string[]; readOnly: string[]; secret: string[]; ports: number[]; /** The socket of ssh-agent: it signs with keys and never gives them away. */ agent?: string; network: boolean; shared: Shared | null };
/**
 * What in `/tmp` is kept one by one; where it holds more, nothing new is written there. More take longer than most
 * commands: 1155 mounts took 0.6 s each time, 1000 rules of Seatbelt over a second, and at some thousands its profile
 * is refused and there is no sandbox at all.
 */
const MAX_TAKEN = { seatbelt: 500, bubblewrap: 200 };
const NO_RULES: Rules = { writable: [], readOnly: [], secret: [], ports: [], network: false, shared: null };
/** What the Space gives its agents to call it with. */
const SPACE_TOKEN = /^SPACE_\w*TOKEN$/;

/** The shell every command runs in, without the person's profile; Git for Windows brings one along. */
function shellArgv(command: string): string[] {
  if (process.platform === "win32") return [hostShell("bash"), "-c", command];
  return [existsSync("/bin/bash") ? "/bin/bash" : (Bun.which("bash") ?? "/bin/sh"), "-c", command];
}

/** Windows takes 32,767 characters for one variable. */
const VARIABLE_CHARS = 30_000;

/**
 * How to start a command outside a sandbox: the argv, and what its environment needs besides. Git Bash makes one
 * backslash of two in an argument, also between single quotes, and cuts an argument at some 8,000 characters. So on
 * Windows the command goes in variables, which the shell takes away before it runs the text.
 */
export function shellCall(command: string, windows = process.platform === "win32"): { argv: string[]; env: Record<string, string> } {
  if (!windows || !command) return { argv: shellArgv(command), env: {} };
  const env: Record<string, string> = {};
  for (let at = 0, i = 0; at < command.length; i++) {
    let end = at + VARIABLE_CHARS;
    // Not between the halves of a character: alone they are lost.
    if (/[\uD800-\uDBFF]/.test(command[end - 1] ?? "")) end--;
    env[`SPACE_SCRIPT_${i}`] = command.slice(at, end);
    at = end;
  }
  const names = Object.keys(env);
  return { argv: shellArgv(`eval "unset ${names.join(" ")}; ${names.map((name) => `$${name}`).join("")}"`), env };
}

const NONE: Sandbox = { kind: "none", wrap: shellArgv };

/** The sandbox that works on this machine; `programs` are more files to keep read-only (real-path.ts `programFiles`). Tried, not only looked for: inside another sandbox or a container it may be refused. */
export function findSandbox(env: Env = process.env, programs: readonly string[] = [], shared: Shared | null = sharedTemp()): Sandbox {
  const person = env.HOME || homedir();
  const home = env.SPACE_HARNESS_HOME || join(person, ".ai-space", "harness");
  const make = (kind: "seatbelt" | "bubblewrap", argv: (rules: Rules, cwd: string) => string[]): Sandbox => {
    let cache: string | null | undefined;
    return {
      kind,
      wrap(command, { cwd, writable, network }) {
        cache = cache === undefined ? ownCache() : cache;
        const rules: Rules = { ...rulesFor([cwd, ...writable, ...(cache ? [cache] : [])], cwd, { person, home, env, programs }), ports: spacePorts({ person, home, env }), ...(env.SSH_AUTH_SOCK ? { agent: realTarget(env.SSH_AUTH_SOCK) } : {}), network, shared };
        return ["/usr/bin/env", ...Object.keys({ ...process.env, ...env }).filter((name) => SPACE_TOKEN.test(name)).flatMap((name) => ["-u", name]), ...(cache ? caches(cache) : []), ...argv(rules, cwd), ...shellArgv(command)];
      },
    };
  };
  if (process.platform === "darwin") {
    const program = "/usr/bin/sandbox-exec";
    const argv = (rules: Rules) => [program, ...seatbelt(rules)];
    if (existsSync(program) && works([...argv({ ...NO_RULES, writable: ["/dev"], shared }), "/usr/bin/true"])) return make("seatbelt", argv);
  } else if (process.platform === "linux") {
    const program = Bun.which("bwrap", { PATH: env.PATH ?? process.env.PATH });
    // Again when it fails: a mount point in /tmp may go while it starts, and the answer holds for the whole conversation.
    if (program && [1, 2, 3].some(() => works([program, ...bubblewrap({ ...NO_RULES, shared }, "/"), "/bin/sh", "-c", "exit 0"]))) {
      const own = ownLoopback(program);
      return make("bubblewrap", (rules, cwd) => {
        const enter = rules.network ? null : own();
        return [...(enter ?? []), program, ...bubblewrap(enter ? { ...rules, network: true } : rules, cwd)];
      });
    }
  }
  return NONE;
}

function works(argv: string[]): boolean {
  try {
    return Bun.spawnSync(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 5000 }).exitCode === 0;
  } catch {
    return false;
  }
}

function sharedTemp(): Shared | null {
  if (process.platform === "win32") return null;
  try {
    const dir = realpathSync("/tmp");
    return { dir, taken: readdirSync(dir).map((name) => join(dir, name)) };
  } catch {
    return null;
  }
}

/**
 * Package managers keep their caches in the person's home, which is read-only here, and what a sandboxed command
 * wrote there would be run by the person's own projects later. So they get a cache apart, kept between commands.
 */
function ownCache(): string | null {
  const dir = join(tmpdir(), `space-harness-cache-${process.getuid?.() ?? 0}`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    // The name can be guessed, and on Linux everybody writes to /tmp.
    return stat.isDirectory() && stat.uid === process.getuid?.() ? realpathSync(dir) : null;
  } catch {
    return null;
  }
}

const caches = (dir: string) =>
  Object.entries({ BUN_INSTALL_CACHE_DIR: "bun", npm_config_cache: "npm", YARN_CACHE_FOLDER: "yarn", PIP_CACHE_DIR: "pip", UV_CACHE_DIR: "uv", GOCACHE: "go-build", GOMODCACHE: "go-mod", XDG_CACHE_HOME: "xdg", PYTHONPYCACHEPREFIX: "pycache", CLANG_MODULE_CACHE_PATH: "clang" }).map(([name, sub]) => `${name}=${join(dir, sub)}`);

function rulesFor(dirs: string[], cwd: string, homes: { person: string; home: string; env: Env; programs: readonly string[] }): Pick<Rules, "writable" | "readOnly" | "secret"> {
  const real = [...new Set(dirs.map(realTarget).filter(Boolean))].filter((dir) => dir !== "/");
  const git = gitDirs(realTarget(cwd));
  const people = { person: realTarget(homes.person), home: realTarget(homes.home), programs: homes.programs };
  const own = [...new Set([...real, ...(git ? [git.common] : [])])];
  const repos = [...new Set([...real.map((dir) => join(dir, ".git")).filter((dir) => existsSync(dir)), ...(git ? [git.common] : [])])];
  return { writable: own, secret: secretPaths(homes, real), readOnly: [...new Set([...real.flatMap((dir) => guardedBelow(dir, people)), ...repos.flatMap((dir) => gitGuarded(dir, git?.own))])] };
}

/** What in a git directory decides what git runs: whoever may write it runs commands outside the sandbox at the person's next `git status`. */
function gitGuarded(dir: string, own: string | undefined): string[] {
  let isFile = true;
  try {
    isFile = !statSync(dir).isDirectory();
  } catch {
    /* it went away */
  }
  if (isFile) return [dir];
  const below = (sub: string) => {
    try {
      return readdirSync(join(dir, sub)).map((name) => join(dir, sub, name));
    } catch {
      return [];
    }
  };
  const files = (at: string, names: string[]) => names.map((name) => join(at, name));
  return [
    ...files(dir, ["hooks", "config", "config.worktree", "commondir"]),
    ...below("modules").flatMap((at) => files(at, ["hooks", "config"])),
    ...below("worktrees").flatMap((at) => (at === own ? files(at, ["config.worktree", "commondir", "gitdir"]) : [at])),
  ];
}

/**
 * The repository `cwd` is in: its common directory, where a commit's objects go, and for a linked worktree its own
 * part of it. A worktree's `.git` is a file that says where, and anybody can write such a file: it counts only
 * when the repository it names knows this worktree.
 */
function gitDirs(cwd: string): { common: string; own?: string } | null {
  for (let at = cwd; ; at = dirname(at)) {
    const git = join(at, ".git");
    let stat: ReturnType<typeof lstatSync> | undefined;
    try {
      stat = lstatSync(git);
    } catch {
      /* not here */
    }
    if (stat?.isDirectory()) return { common: git };
    if (stat?.isFile()) {
      try {
        const own = realTarget(join(readFileSync(git, "utf8").replace(/^gitdir:\s*/, "").trim().replace(/^(?!\/)/, `${at}/`)));
        const common = dirname(dirname(own));
        const known = basename(dirname(own)) === "worktrees" && realTarget(readFileSync(join(own, "gitdir"), "utf8").trim()) === git && existsSync(join(common, "objects")) && existsSync(join(common, "HEAD"));
        return known ? { common, own } : null;
      } catch {
        return null;
      }
    }
    if (stat || dirname(at) === at) return null;
  }
}

// ---------------------------------------------------------------- macOS

/** System services a program may ask: none that starts programs or writes files for it (launchd jobs, Finder, `open`, preferences), and not the keychain. */
const SERVICES = [
  "com.apple.bsd.dirhelper", "com.apple.system.opendirectoryd.libinfo", "com.apple.system.opendirectoryd.membership", "com.apple.system.logger", "com.apple.system.notification_center", "com.apple.logd", "com.apple.logd.events", "com.apple.diagnosticd",
  "com.apple.trustd", "com.apple.trustd.agent", "com.apple.ocspd", "com.apple.SystemConfiguration.DNSConfiguration", "com.apple.SystemConfiguration.configd", "com.apple.networkd", "com.apple.dnssd.service",
  "com.apple.PowerManagement.control", "com.apple.FSEvents", "com.apple.fonts", "com.apple.FontObjectsServer", "com.apple.coreservices.quarantine-resolver", "com.apple.cfprefsd.agent", "com.apple.cfprefsd.daemon", "com.apple.system.DirectoryService.libinfo_v1", "com.apple.espd", "com.apple.CoreServices.coreservicesd", "com.apple.lsd.mapdb", "com.apple.MTLCompilerService",
];

const quoted = (text: string) => `"${text.replace(/["\\]/g, "\\$&")}"`;

/** The arguments of `sandbox-exec`; paths go as parameters, so no name can end a string of the profile. */
function seatbelt({ writable, readOnly, secret, ports, agent, network, shared }: Rules): string[] {
  const params: string[] = [];
  const param = (value: string) => {
    params.push("-D", `P${params.length / 2}=${value}`);
    return `(param "P${params.length / 2 - 1}")`;
  };
  const roots = writable.map(param);
  const kept = readOnly.map(param);
  const hidden = secret.map((path) => `(subpath ${param(path)})`).join(" ");
  // Moving a directory away and putting another in its place would undo the rule for what is in it.
  const above = [...new Set([...readOnly, ...secret].flatMap((path) => {
    const list: string[] = [];
    for (let at = dirname(path); writable.some((dir) => dir !== at && within(dir, at)); at = dirname(at)) list.push(at);
    return list;
  }))].filter((path) => existsSync(path)).map(param);
  const open = shared && shared.taken.length <= MAX_TAKEN.seatbelt ? shared : null;
  const profile = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec process-fork)",
    // It is setuid, which nothing in a sandbox may be. It writes only its output, and shows what sysctl gives every program in here anyway.
    '(allow process-exec (literal "/bin/ps") (with no-sandbox))',
    "(allow signal (target same-sandbox))",
    "(allow process-info* (target same-sandbox))",
    "(allow process-info-pidinfo process-info-listpids)",
    "(allow sysctl-read)",
    "(allow file-read* file-test-existence file-map-executable)",
    '(allow file-write-data file-ioctl (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (regex #"^/dev/ttys[0-9]+$") (subpath "/dev/fd"))',
    "(allow pseudo-tty)",
    '(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))',
    "(allow ipc-posix-sem ipc-posix-shm)",
    "(allow user-preference-read)",
    "(allow system-socket)",
    '(allow iokit-open (iokit-registry-entry-class "RootDomainUserClient"))',
    `(allow mach-lookup ${SERVICES.map((name) => `(global-name ${quoted(name)})`).join(" ")})`,
    // Wherever TMPDIR points, `mktemp` and xcrun (git, clang) write to the person's own temporary directory.
    '(allow file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/[TC]/xcrun_db") (regex #"^/private/var/folders/[^/]+/[^/]+/T/tmp\\.[A-Za-z0-9]+(/.*)?$"))',
    ...(open ? [`(allow file-write* (subpath ${param(open.dir)}))`] : []),
    ...(open?.taken.length ? [`(deny file-write* ${open.taken.map((path) => `(subpath ${param(path)})`).join(" ")})`] : []),
    ...roots.map((p) => `(allow file-write* file-ioctl (subpath ${p}))`),
    ...kept.map((p) => `(deny file-write* (subpath ${p}))`),
    ...[...roots, ...above].map((p) => `(deny file-write-unlink (literal ${p}))`),
    // Sockets of other programs are doors out of here (Docker's, an editor's), so only those in the work directories.
    network ? '(allow network-outbound (remote ip))(allow network-inbound network-bind (local ip))(allow network-outbound (literal "/private/var/run/mDNSResponder"))' : '(allow network-outbound (remote ip "localhost:*"))(allow network-inbound network-bind (local ip "localhost:*"))',
    ...roots.map((p) => `(allow network-bind network-inbound network-outbound (subpath ${p}))`),
    ...(agent ? [`(allow network-outbound (literal ${param(agent)}))`] : []),
    ...ports.map((port) => `(deny network-outbound (remote ip "*:${port}"))`),
    // Last, so that nothing above opens them again. That they are there may be seen.
    ...(hidden ? [`(deny file-read-data file-write* network-outbound ${hidden})`] : []),
  ].join("\n");
  return ["-p", profile, ...params];
}

// ---------------------------------------------------------------- Linux

/**
 * The arguments of `bwrap`. A pid namespace of its own: else `pkill node` ends the person's programs too. What a
 * command leaves behind with `&` ends with it; a server is started with `run_in_background`. No `--new-session`, so
 * that whoever started it can end its whole process group.
 * Without the network the commands of a conversation share a loopback of their own (`ownLoopback`).
 * Mounts are over what exists; a file that does not exist yet cannot be kept from being made, so a new `.mcp.json`
 * in a work directory is possible here, unlike on macOS. In a user namespace of its own a command does not get the
 * environment of processes outside. Ports cannot be told apart: with the network the Space's Server is reached,
 * without it nothing of this machine is.
 * A read-only mount does not keep a command from a socket in it, and neither does having no network: Docker's gives
 * root to its group, the user's D-Bus starts programs outside, tmux's types into the person's terminal. So `/run`,
 * where they are, is empty but for what names are looked up with, and so is what holds a socket in `/tmp`.
 */
function bubblewrap({ writable, readOnly, secret, agent, network, shared }: Rules, cwd: string): string[] {
  const present = (paths: string[]) => paths.filter((path) => existsSync(path));
  // A mount point cannot be renamed. The directories above a kept file are ones too: else `mv .git g`, or `mv data d` above an app's keys, would leave its mount behind for the next command.
  const above = (path: string): string[] => (writable.some((root) => within(root, dirname(path))) && !writable.includes(dirname(path)) ? [dirname(path), ...above(dirname(path))] : []);
  const pinned = [...new Set(present([...readOnly, ...secret]).flatMap(above))];
  const bind = (kind: "--bind" | "--ro-bind") => (path: string) => [kind, path, path];
  return [
    ...["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-ipc", "--unshare-pid", "--unshare-user"],
    ...(network ? [] : ["--unshare-net"]),
    ...["--tmpfs", "/run"],
    ...present(RUN_KEPT).flatMap(bind("--ro-bind")),
    ...(shared ? sharedMounts(shared) : []),
    ...present(writable).sort((a, b) => a.length - b.length).flatMap(bind("--bind")),
    ...pinned.sort((a, b) => a.length - b.length).flatMap(bind("--bind")),
    ...present(readOnly).flatMap(bind("--ro-bind")),
    ...present(secret).flatMap(hide),
    ...(agent ? present([agent]).flatMap(bind("--ro-bind")) : []),
    ...["--chdir", cwd, "--"],
  ];
}

/**
 * A network with nothing but a loopback, which all commands without the network enter: a dev server that one of them
 * started is reached by the next, and nothing of the machine is. An idle process holds it and ends when its input
 * closes, so also when this process is killed. Null where it cannot be entered; then each command is alone.
 */
function ownLoopback(program: string): () => string[] | null {
  const nsenter = Bun.which("nsenter");
  let holder: { proc: Bun.Subprocess; enter: string[] } | null | undefined = nsenter ? undefined : null;
  const start = () => {
    const dir = mkdtempSync(join(tmpdir(), "space-harness-net-")), said = join(dir, "pid");
    const out = openSync(said, "w");
    try {
      const proc = Bun.spawn([program, "--ro-bind", "/", "/", "--unshare-user", "--unshare-net", "--", "/bin/sh", "-c", "echo $$; exec cat"], { stdin: "pipe", stdout: out, stderr: "ignore", detached: true });
      proc.unref();
      let pid = "";
      for (let i = 0; i < 200 && !pid && proc.exitCode === null; i++) {
        pid = /^(\d+)\n/.exec(readFileSync(said, "utf8"))?.[1] ?? "";
        if (!pid) Bun.sleepSync(5);
      }
      const enter = [nsenter!, "--user", "--net", "--preserve-credentials", "--target", pid, "--"];
      if (pid && works([...enter, program, ...bubblewrap({ ...NO_RULES, network: true }, "/"), "/bin/sh", "-c", "exit 0"])) return { proc, enter };
      proc.kill();
      return null;
    } catch {
      return null;
    } finally {
      closeSync(out);
      rmSync(dir, { recursive: true, force: true });
    }
  };
  return () => {
    const ended = holder && (holder.proc.exitCode !== null || holder.proc.signalCode !== null);
    if (holder === undefined || ended) holder = start();
    return holder?.enter ?? null;
  };
}

/** Of `/run`: the name servers, and where NixOS has its programs. */
const RUN_KEPT = ["/run/systemd/resolve", "/run/resolvconf", "/run/NetworkManager/resolv.conf", "/run/current-system", "/run/opengl-driver"];
/** Other programs' files in `/tmp` come and go, so one that was there a moment ago may be gone. */
const hide = (path: string): string[] => {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? (stat.isDirectory() ? ["--tmpfs", path] : ["--ro-bind", "/dev/null", path]) : [];
};

/** Whether this is a socket or a directory with one at most two levels down (`tmux-1000/default`, `ssh-x/agent.1`). What cannot be read is not reached either. */
function holdsSocket(path: string, depth = 2): boolean {
  try {
    const stat = lstatSync(path);
    if (stat.isSocket()) return true;
    return depth > 0 && stat.isDirectory() && readdirSync(path, { withFileTypes: true }).some((e) => e.isSocket() || (e.isDirectory() && holdsSocket(join(path, e.name), depth - 1)));
  } catch {
    return false;
  }
}

/** `/tmp` with what was there kept, or, where that is too much to mount one by one, `/tmp` as it is and nothing new in it. What holds a socket now is hidden either way, also what came later: the person's programs go on. */
function sharedMounts({ dir, taken }: Shared): string[] {
  const kept = taken.filter((path) => existsSync(path));
  const sockets = readdirSync(dir).map((name) => join(dir, name)).filter((path) => holdsSocket(path));
  const mounts = kept.length > MAX_TAKEN.bubblewrap ? [] : ["--bind", dir, dir, ...kept.filter((path) => !sockets.includes(path)).flatMap((path) => ["--ro-bind-try", path, path])];
  return [...mounts, ...sockets.flatMap(hide)];
}
