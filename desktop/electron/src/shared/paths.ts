/**
 * Where the client keeps its files: the same folder the retired native clients used, so a person who
 * used one finds their saved Spaces here (`connections.json`; their `screens.json` is not read):
 *
 *   macOS    ~/Library/Application Support/ai-space/
 *   Windows  %APPDATA%\ai-space\
 *   Linux    $XDG_CONFIG_HOME/ai-space/ (~/.config/ai-space/)
 *
 * The client's own preferences go beside them as `desktop-settings.json` (the native Linux client's
 * `preferences.json` had another shape), the window's size and place as `desktop-window.json`. Caches (the last catalogue, icons) go under the cache
 * folder of the system. `--user-data=<dir>` puts all of it, and Electron's own data, in that
 * folder instead, so a development or screenshot run never touches the real files.
 */
import type { Platform } from "./platform.ts";

export type Dirs = { config: string; cache: string };

const join = (platform: Platform, ...parts: string[]) => {
  const sep = platform === "win32" ? "\\" : "/";
  return parts.map((p, i) => (i === 0 ? p.replace(/[\\/]+$/, "") : p.replace(/^[\\/]+|[\\/]+$/g, ""))).join(sep);
};

export function nativeDirs(platform: Platform, env: Record<string, string | undefined>, home: string): Dirs {
  if (platform === "darwin") return { config: join(platform, home, "Library", "Application Support", "ai-space"), cache: join(platform, home, "Library", "Caches", "ai-space-desktop") };
  if (platform === "win32") {
    const roaming = env.APPDATA || join(platform, home, "AppData", "Roaming");
    const local = env.LOCALAPPDATA || join(platform, home, "AppData", "Local");
    return { config: join(platform, roaming, "ai-space"), cache: join(platform, local, "ai-space-desktop", "Cache") };
  }
  const config = env.XDG_CONFIG_HOME?.trim() || join(platform, home, ".config");
  const cache = env.XDG_CACHE_HOME?.trim() || join(platform, home, ".cache");
  return { config: join(platform, config, "ai-space"), cache: join(platform, cache, "ai-space-desktop") };
}

/** Everything under one folder: a development or screenshot run. */
export function userDataDirs(platform: Platform, dir: string): Dirs {
  return { config: join(platform, dir, "config"), cache: join(platform, dir, "cache") };
}

export const FILES = { connections: "connections.json", screens: "screens.json", settings: "desktop-settings.json", window: "desktop-window.json" } as const;
