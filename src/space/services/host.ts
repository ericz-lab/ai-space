import { homedir } from "node:os";
import { Launchctl } from "./launchd.ts";
import { defaultUnitDir } from "./manager.ts";
import { Systemctl } from "./systemd.ts";

/**
 * The host's service manager as the Space uses it, built once at boot: the supervisor's units of
 * spec-1 apps (docs/supervision.md) and the services of packages that run on their own
 * (docs/app-packages.md#running-on-its-own) are written by the same manager into the same
 * directory, the one `space service` and `space uninstall` read (src/space/services/server.ts).
 */

/** Where ai-space's units live: `SPACE_SERVICE_UNITS` when set (tests move it into their temporary home), else the manager's user directory. */
export function hostUnitDir(env: Record<string, string | undefined>, home: string, platform: "darwin" | "linux" | "win32"): string {
  return env.SPACE_SERVICE_UNITS?.trim() || defaultUnitDir(env, home, platform);
}

/** launchd on macOS, systemd everywhere else; launchd's apps log under `logs`. */
export function hostManager(env: Record<string, string | undefined>, ws: { logs: string }, opts: { platform?: string; home?: string } = {}): Launchctl | Systemctl {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  return platform === "darwin" ? new Launchctl({ logDir: ws.logs, unitDir: hostUnitDir(env, home, "darwin") }) : new Systemctl({ unitDir: hostUnitDir(env, home, "linux") });
}
