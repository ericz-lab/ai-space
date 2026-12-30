import { accessSync, constants } from "node:fs";

/**
 * `NODE_EXTRA_CA_CERTS`: more certificate authorities to trust, for a machine whose HTTPS goes through
 * a company's proxy or whose model provider has a certificate of its own (docs/install.md#a-certificate-authority-of-your-own).
 * Bun reads it once, as the process starts, and nothing changes what `fetch` trusts afterwards
 * (`tls.setDefaultCACertificates` does not reach it). In the workspace `.env`, which is read later,
 * it would reach the agent CLIs the Server starts and not the Server's own calls.
 *
 * So a Server that finds it there starts again in its own place (execve): the same process id, so
 * systemd, launchd and whoever else started it see one process, now with the variable from the start.
 */

export type ExtraCaDeps = {
  /** Replaces this process; absent where the system has no such call (Windows). */
  exec?: (file: string, args: string[], env: Record<string, string>) => void;
  argv: string[];
  log: (line: string) => void;
};

const KEY = "NODE_EXTRA_CA_CERTS";

const realDeps = (log: (line: string) => void): ExtraCaDeps => ({
  ...(process.platform !== "win32" && process.execve ? { exec: (file: string, args: string[], env: Record<string, string>) => process.execve!(file, args, env) } : {}),
  argv: [process.execPath, ...process.execArgv, ...process.argv.slice(1)],
  log,
});

/**
 * Called before the Server holds anything (a lock, a port, a database). `launched` is the environment
 * the process started with, `env` the same with the workspace `.env` read into it. Does not return
 * when the process is replaced.
 */
export function takeExtraCa(launched: Record<string, string | undefined>, env: Record<string, string | undefined>, log: (line: string) => void, deps: ExtraCaDeps = realDeps(log)): void {
  const file = env[KEY]?.trim();
  if (!file || launched[KEY] !== undefined) return;
  try {
    accessSync(file, constants.R_OK);
  } catch {
    return deps.log(`${KEY}=${file} in .env cannot be read, so its certificates are not trusted; give the full path of a PEM file`);
  }
  if (!deps.exec) return deps.log(`${KEY} in .env reaches only the programs ai-space starts on this system, not its own HTTPS calls; set it as an environment variable of your user, sign in again and restart ai-space (docs/install.md)`);
  deps.log(`starting again with ${KEY}=${file} from .env`);
  const next = Object.fromEntries(Object.entries({ ...launched, [KEY]: file }).filter((e): e is [string, string] => e[1] !== undefined));
  try {
    deps.exec(deps.argv[0]!, deps.argv, next);
  } catch (e) {
    deps.log(`could not start again: ${(e as Error).message}; ${KEY} reaches only the programs ai-space starts`);
  }
}
