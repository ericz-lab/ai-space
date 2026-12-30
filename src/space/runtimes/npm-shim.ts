import { existsSync, readFileSync } from "node:fs";
import { win32 } from "node:path";
import { type Env, pathOf } from "../host-tools.ts";

/**
 * An agent CLI installed with npm on Windows is a `.cmd` file that starts the real program. cmd.exe reads its
 * arguments again: it ends at the first line break, expands `%…%`, acts on `& | < >` and allows 8,191 characters
 * in all, so a system prompt arrives cut or changed, or nothing starts. The file names the program it starts, so
 * that one is started instead, and the arguments reach it as they are.
 */

type Probe = { which(name: string, PATH: string | undefined): string | null; exists(path: string): boolean; read(path: string): string };
const host: Probe = {
  which: (name, PATH) => Bun.which(name, PATH === undefined ? {} : { PATH }),
  exists: existsSync,
  read: (path) => readFileSync(path, "utf8"),
};

/** The last line npm's shim ends with: `"%dp0%\…\claude.exe" %*`, or node (`%_prog%`) with a script. */
const STARTS = /"(?:%_prog%"\s+"%dp0%\\([^"%]+\.[cm]?js)|%dp0%\\([^"%]+\.exe))"\s+%\*\s*$/i;

/** `cmd` with an npm shim replaced by what it starts; anything else, and a shim of another form, as given. */
export function pastNpmShim(cmd: string[], env: Env = process.env, platform: string = process.platform, probe: Probe = host): string[] {
  const [bin, ...args] = cmd;
  if (platform !== "win32" || !bin) return cmd;
  const PATH = pathOf(env, platform);
  const shim = /[\\/]/.test(bin) ? bin : probe.which(bin, PATH);
  if (!shim || !/\.cmd$/i.test(shim)) return cmd;
  let text: string;
  try {
    text = probe.read(shim);
  } catch {
    return cmd;
  }
  const [, script, exe] = STARTS.exec(text) ?? [];
  const dir = win32.dirname(shim);
  const target = script ?? exe;
  if (!target || !probe.exists(win32.join(dir, target))) return cmd;
  if (exe) return [win32.join(dir, exe), ...args];
  if (!/"_prog=node"/i.test(text)) return cmd;
  const beside = win32.join(dir, "node.exe");
  const node = probe.exists(beside) ? beside : probe.which("node", PATH);
  // A node that is a shim itself would read the arguments the same way.
  return node && /\.exe$/i.test(node) ? [node, win32.join(dir, target), ...args] : cmd;
}
