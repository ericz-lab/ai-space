import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_PORT } from "../../src/space/port.ts";

/**
 * The outer sandbox: model-written commands run on the person's machine, so the engine that has no sandbox
 * around its commands, and every check that runs what a model wrote, is started inside this one. Writes go to
 * the run's own directory, the person's home cannot be read, nothing but this machine can be reached (the Space
 * on it cannot), and no process outside can be signalled. macOS and Linux: elsewhere the eval refuses to run such a command.
 */

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** The checkout this eval belongs to: `space` runs from it. */
export const REPO = resolve(import.meta.dir, "../..");

export function outerProfile(root: string, readable: string[] = []): string {
  const q = (p: string) => JSON.stringify(p);
  const home = real(homedir());
  return `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath ${q(real(root))}) (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/(tty|fd/|std)"))
(deny file-read* (subpath ${q(home)}))
(allow file-read-metadata (subpath ${q(home)}))
(allow file-read* ${[dirname(process.execPath), ...readable].flatMap((p) => [p, real(p)]).map((p) => `(subpath ${q(p)})`).join(" ")} (subpath ${q(real(root))}))
(deny network*)
(allow network* (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*"))
(deny network-outbound (remote ip "localhost:${DEFAULT_PORT}"))
(deny signal)
(allow signal (target same-sandbox))
(deny appleevent-send)
(deny lsopen)
`;
}

/** `argv` inside the outer sandbox. */
export function outer(argv: string[], root: string, readable: string[] = []): string[] {
  if (process.platform === "darwin") return ["/usr/bin/sandbox-exec", "-p", outerProfile(root, readable), ...argv];
  if (process.platform === "linux") return outerBwrap(argv, root, readable);
  throw new Error("the eval's outer sandbox needs macOS (sandbox-exec) or Linux (bwrap)");
}

/** Where the ports of this machine that a run may reach are handed in, one socket each, named by its port. Beside the run's directory: the harness's sandbox hides what holds a socket. */
const doors = (root: string) => `${root}.doors`;

/**
 * The same limits with `bwrap`. It cannot tell ports apart, so there is no network at all: `openDoors` puts the
 * relay's ports beside the run's directory as sockets, and `socat` listens for them on the loopback inside.
 */
export function outerBwrap(argv: string[], root: string, readable: string[] = []): string[] {
  const read = [...new Set([dirname(process.execPath), ...readable].flatMap((p) => [p, real(p)]))].filter((p) => existsSync(p));
  const start = 'for s in "$0"/*; do [ -S "$s" ] && socat "TCP-LISTEN:${s##*/},bind=127.0.0.1,fork,reuseaddr" "UNIX-CONNECT:$s" & done; [ -d "$0" ] && sleep 0.2; exec "$@"';
  return [
    "bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/run", "--tmpfs", real(homedir()),
    ...read.flatMap((p) => ["--ro-bind", p, p]), "--bind", real(root), real(root), "--ro-bind-try", doors(real(root)), doors(real(root)),
    ...["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-net", "--die-with-parent", "--", "/bin/sh", "-c", start, doors(real(root)), ...argv],
  ];
}

/** What a run with the real engines needs here and does not find. */
export const missingPrograms = (): string[] => (process.platform === "linux" ? ["bwrap", "socat"].filter((name) => !Bun.which(name)) : []);

/** Linux: opens the doors to these addresses of this machine; the answer closes them. Without `socat` only what runs outside the sandbox (the tests' engine) reaches them; `run.ts` refuses to begin. */
export async function openDoors(root: string, urls: string[]): Promise<() => void> {
  if (process.platform !== "linux" || !Bun.which("socat")) return () => {};
  const dir = doors(real(root));
  mkdirSync(dir, { recursive: true });
  const ports = [...new Set(urls.map((url) => new URL(url).port))];
  const servers = ports.map((port) => Bun.spawn(["socat", `UNIX-LISTEN:${join(dir, port)},fork`, `TCP:127.0.0.1:${port}`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }));
  for (let i = 0; i < 100 && !ports.every((port) => existsSync(join(dir, port))); i++) await Bun.sleep(10);
  const close = () => {
    for (const s of servers) s.kill();
    rmSync(dir, { recursive: true, force: true });
    process.off("exit", close);
  };
  process.on("exit", close);
  return close;
}

/** Where `claude` is installed, and what of it must be readable. */
export function claudeInstall(): { bin: string; readable: string[] } | null {
  const bin = Bun.which("claude");
  return bin ? { bin, readable: [bin, join(homedir(), ".local/share/claude")] } : null;
}
