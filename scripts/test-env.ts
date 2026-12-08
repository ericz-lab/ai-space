/**
 * What a hermetic test environment is: shared by the test preload (scripts/test-home.ts) and the
 * parallel runner (scripts/test.ts). Importing it changes nothing.
 */
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

/** Set to HOME by the guard and the runner: this process already started hermetic. */
export const MARK = "AI_SPACE_TEST_HOME";

/** Variables that point the code at a home, a workspace, a unit directory or a live Server. */
const DROPPED = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "CODEX_HOME", "DSH_HOME", "CLAUDE_CONFIG_DIR"];

/** Whether a variable is dropped: the list above, and every `SPACE_*` a Server or app session sets (tests opt in with `SPACE_TEST_*`). */
function dropped(name: string): boolean {
  if (DROPPED.includes(name)) return true;
  return name.startsWith("SPACE_") && !name.startsWith("SPACE_TEST_");
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Whether `p` is inside the system's temporary folder (or is it), compared as given and with links resolved. */
export function underTemp(p: string | undefined, tmp = tmpdir()): boolean {
  if (!p?.trim()) return false;
  const inside = (base: string, q: string) => {
    const r = relative(base, q);
    return !r.startsWith("..") && !isAbsolute(r);
  };
  return inside(resolve(tmp), resolve(p)) || inside(real(tmp), real(p));
}

/**
 * Where a run's temporary folders go: the system's, except on macOS. There the per-user $TMPDIR
 * (/var/folders/…/T) keeps piling up entries, and Bun reads every directory above the script it
 * starts whole: under a folder of 140,000 entries a `bun` start took 0.3 s instead of 0.02 s, for
 * every fake CLI a test spawned from its scratch directory.
 */
export function runTmpBase(platform = process.platform): string {
  return platform === "darwin" && existsSync("/private/tmp") ? "/private/tmp" : tmpdir();
}

/**
 * The environment a test process gets: `env` with its home at `home` and nothing leading out of it;
 * with `tmp`, its temporary folder there too (TMPDIR; not on Windows).
 */
export function hermeticEnv(env: Record<string, string | undefined>, home: string, platform = process.platform, tmp?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !dropped(k)) out[k] = v;
  out.HOME = home;
  if (platform === "win32") {
    out.USERPROFILE = home;
    out.APPDATA = join(home, "AppData", "Roaming");
    out.LOCALAPPDATA = join(home, "AppData", "Local");
  }
  // Never TEMP or TMP on Windows: Git Bash keeps /tmp on the TEMP of the first MSYS process (scripts/test.ts).
  if (tmp && platform !== "win32") out.TMPDIR = tmp;
  out[MARK] = home;
  return out;
}

/** Whether `env` is already what `hermeticEnv` makes of it for its own HOME. */
export function isHermetic(env: Record<string, string | undefined>, platform = process.platform): boolean {
  const home = env.HOME;
  if (!home || env[MARK] !== home || !underTemp(home)) return false;
  if (Object.keys(env).some((k) => env[k] !== undefined && dropped(k))) return false;
  if (platform === "win32" && env.USERPROFILE !== home) return false;
  return true;
}
