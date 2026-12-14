import { chmod, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The launcher of a Develop session's CLI (docs/develop.md#chat-or-cli): a small `sh` script the
 * Server writes with mode 0600 in a 0700 directory of the Space's data, so that the runtime's
 * environment (a gateway's address and token, the keys a chat turn's process gets) reaches the CLI
 * without passing through the terminal's visible text, the page or the terminal's own environment
 * (which strips credentials). The script removes itself first, records its process id (the CLI's,
 * after `exec`, and the leader of the process group the pseudo-terminal made), prints the command
 * with anything secret hidden, sets the environment and `exec`s the CLI.
 */

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Names a value is a credential by (the terminal's own rule, terminal/config.ts). */
const SECRET_NAME_RE = /(TOKEN|SECRET|PASSWORD|PASSPHRASE|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)$/i;
/** Arguments whose value is never shown: Claude Code's settings (a gateway's token), long prompts. */
const HIDDEN_VALUE = new Set(["--settings", "--append-system-prompt"]);
/** The terminal's own variables, left as it sets them. */
const TERMINAL_OWN = new Set(["TERM", "COLORTERM", "LANG", "LC_ALL", "SPACE_TERMINAL_SESSION", "SPACE_HOME"]);

/** A word for `sh`, single-quoted. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command as the terminal shows it: the value after `--settings` and `--append-system-prompt`
 * hidden, and any argument holding a credential's value (from `env`) replaced, so a token never
 * reaches the screen.
 */
export function visibleCommand(argv: string[], env: Record<string, string | undefined>): string {
  const secrets = Object.entries(env)
    .filter(([k, v]) => v !== undefined && v.length >= 8 && SECRET_NAME_RE.test(k))
    .map(([, v]) => v!);
  const words = argv.map((a, i) => {
    if (i > 0 && HIDDEN_VALUE.has(argv[i - 1]!)) return "…";
    if (secrets.some((s) => a.includes(s))) return "…";
    return /^[\w@%+=:,./-]+$/.test(a) ? a : shQuote(a);
  });
  return words.join(" ");
}

/**
 * What the CLI's environment adds to and takes from the terminal's: the variables to export (set
 * in `want` and different in `have`) and to unset (in `have`, not in `want`), the terminal's own
 * variables kept.
 */
export function envDelta(want: Record<string, string | undefined>, have: Record<string, string>): { set: [string, string][]; unset: string[] } {
  const set: [string, string][] = [];
  for (const [k, v] of Object.entries(want)) {
    if (v === undefined || !NAME_RE.test(k) || TERMINAL_OWN.has(k) || v.includes("\0")) continue;
    if (have[k] !== v) set.push([k, v]);
  }
  const unset = Object.keys(have).filter((k) => !(k in want) && NAME_RE.test(k) && !TERMINAL_OWN.has(k));
  return { set: set.sort(([a], [b]) => (a < b ? -1 : 1)), unset: unset.sort() };
}

/** The script's text. */
export function launcherScript(o: { argv: string[]; env: Record<string, string | undefined>; have: Record<string, string>; pidFile: string; title: string }): string {
  const { set, unset } = envDelta(o.env, o.have);
  return [
    "#!/bin/sh",
    `# ai-space: ${o.title.replace(/[\r\n]/g, " ")}; this file removes itself`,
    "umask 077",
    'rm -f -- "$0"',
    `echo $$ > ${shQuote(o.pidFile)}`,
    `printf '\\033[2m$ %s\\033[0m\\r\\n' ${shQuote(visibleCommand(o.argv, o.env))}`,
    ...unset.map((k) => `unset ${k}`),
    ...set.map(([k, v]) => `export ${k}=${shQuote(v)}`),
    `exec ${o.argv.map(shQuote).join(" ")}`,
    "",
  ].join("\n");
}

export type Launcher = { path: string; pidFile: string; remove(): Promise<void> };

/** The directory the launchers live in, made 0700. */
export async function launcherDir(dataDir: string): Promise<string> {
  const dir = join(dataDir, "develop-cli");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  return dir;
}

/** Write a launcher for session `id` (0600), with its pid file's name beside it. */
export async function writeLauncher(dataDir: string, id: number, o: { argv: string[]; env: Record<string, string | undefined>; have: Record<string, string>; title: string }): Promise<Launcher> {
  const dir = await launcherDir(dataDir);
  const stem = `session-${id}-${crypto.randomUUID()}`;
  const path = join(dir, `${stem}.sh`);
  const pidFile = join(dir, `${stem}.pid`);
  await writeFile(path, launcherScript({ ...o, pidFile }), { mode: 0o600, flag: "wx" });
  await chmod(path, 0o600);
  return { path, pidFile, remove: async () => void (await Promise.all([rm(path, { force: true }), rm(pidFile, { force: true })])) };
}

/** Remove what a Server that stopped while a CLI was open left behind. */
export async function sweepLaunchers(dataDir: string): Promise<number> {
  const dir = join(dataDir, "develop-cli");
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(names.map((n) => rm(join(dir, n), { force: true })));
  return names.length;
}
