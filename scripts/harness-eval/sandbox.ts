import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_PORT } from "../../src/space/port.ts";

/**
 * The outer sandbox: model-written commands run on the person's machine, so the engine that has no sandbox
 * around its commands, and every check that runs what a model wrote, is started inside this one. Writes go to
 * the run's own directory, the person's home cannot be read, nothing but this machine can be reached (the Space
 * on it cannot), and no process outside can be signalled. macOS only: elsewhere the eval refuses to run such a command.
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
  if (process.platform !== "darwin") throw new Error("the eval's outer sandbox needs macOS (sandbox-exec)");
  return ["/usr/bin/sandbox-exec", "-p", outerProfile(root, readable), ...argv];
}

/** Where `claude` is installed, and what of it must be readable. */
export function claudeInstall(): { bin: string; readable: string[] } | null {
  const bin = Bun.which("claude");
  return bin ? { bin, readable: [bin, join(homedir(), ".local/share/claude")] } : null;
}
