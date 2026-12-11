import { chmod, mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { localMachine, syncGuide } from "./guide.ts";
import { expandHome } from "./host-fs.ts";
import { DEFAULT_PORT } from "./port.ts";
import { MANIFEST_FILE } from "./scheduler/manifest.ts";

/**
 * The ai-space workspace: one directory, default `~/.ai-space`, that holds
 * everything the space owns on a machine. Created on first boot (or `init`),
 * idempotent afterwards.
 *
 *   ~/.ai-space/
 *   ├── core/    ai-space itself (this repository), when deployed here
 *   ├── apps/    one directory per app; an app with a space.yaml is picked up automatically
 *   ├── app-src/ app source checkouts for development, one per app; ai-space does not scan it (AGENTS.md, App Development Mode)
 *   ├── repos/   bare repositories that take a `git push` and deploy it, `<name>.git` each with a post-receive hook:
 *   │            ai-space.git for core/, one per app deployed by push (docs/app-spec.md#deploy); made by hand, absent on a
 *   │            machine nothing is pushed to
 *   ├── data/    runtime state: space.db, then one directory per app (its databases, blobs/ and space.env)
 *   ├── logs/
 *   ├── icons/   the panel's icon packs, one directory per pack, made on the first upload (src/space/panel/icons.ts)
 *   ├── run/     files ai-space writes for other programs: the router's Caddyfile and admin socket (src/space/router/)
 *   ├── .claude/skills/  links to every shared and app skill, for sessions started by hand (src/space/skills.ts)
 *   ├── AGENTS.md        the workspace guide for such sessions, generated from a template plus
 *   │                    AGENTS.local.md (the operator's notes); CLAUDE.md links to it (src/space/guide.ts)
 *   └── .env     ai-space configuration and the secrets app manifests reference
 */

export type Workspace = {
  home: string;
  apps: string;
  data: string;
  logs: string;
  run: string;
  envFile: string;
};

export const DEFAULT_HOME = join(homedir(), ".ai-space");

export function resolveHome(env: Record<string, string | undefined> = process.env): string {
  const raw = env.SPACE_HOME?.trim();
  if (!raw) return DEFAULT_HOME;
  return resolve(expandHome(raw, homedir()));
}

export function workspacePaths(home: string): Workspace {
  return {
    home,
    apps: join(home, "apps"),
    data: join(home, "data"),
    logs: join(home, "logs"),
    run: join(home, "run"),
    envFile: join(home, ".env"),
  };
}

const ENV_TEMPLATE = `# ai-space workspace configuration. Loaded on boot; values already set in the
# process environment win. Apps under apps/ reference these through \${VAR} in
# their space.yaml, so app secrets the scheduler must present go here too.

SPACE_HOST=127.0.0.1
SPACE_PORT=${DEFAULT_PORT}
# Bearer token for mutating API routes. Empty = no check (127.0.0.1 only).
SPACE_API_TOKEN=
SPACE_MAX_CONCURRENCY=2
# How the panel stops an app's service when it uninstalls the app; {app} = name.
# e.g. sudo systemctl disable --now {app}   or   systemctl --user disable --now {app}
SPACE_SERVICE_STOP=
`;

/**
 * Create the workspace directories and a starter .env if missing, and bring the
 * guide files up to date (`updated` names the regenerated ones). The guide names
 * the machine it is on: `SPACE_NAME` from `env` or the workspace `.env` (read
 * here without loading it), the hostname otherwise. Safe to call every boot.
 * `newEnv` is asked only when the `.env` does not exist yet, and its text is written
 * after the template's: `init` gives a new workspace its defaults that way
 * (src/space/defaults.ts, `newWorkspaceEnv`) and never touches an existing file.
 */
export async function ensureWorkspace(home: string, env: Record<string, string | undefined> = process.env, opts: { newEnv?: () => string | Promise<string> } = {}): Promise<{ ws: Workspace; created: string[]; updated: string[] }> {
  const ws = workspacePaths(home);
  const created: string[] = [];
  for (const dir of [ws.home, ws.apps, ws.data, ws.logs, ws.run]) {
    if (!(await exists(dir))) {
      await mkdir(dir, { recursive: true });
      created.push(dir);
    }
  }
  if (!(await Bun.file(ws.envFile).exists())) {
    await Bun.write(ws.envFile, ENV_TEMPLATE + ((await opts.newEnv?.()) ?? ""));
    await chmod(ws.envFile, 0o600); // it will hold secrets; Bun.write follows the umask
    created.push(ws.envFile);
  }
  const name = env.SPACE_NAME ?? (await readWorkspaceEnv(ws)).SPACE_NAME;
  const guide = await syncGuide(ws.home, localMachine(ws.home, name));
  created.push(...guide.created);
  return { ws, created, updated: guide.updated };
}

/** App directories under apps/ that carry a manifest, sorted by name. */
export async function discoverApps(ws: Workspace): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(ws.apps);
  } catch {
    return [];
  }
  const dirs: string[] = [];
  for (const name of entries.sort()) {
    const dir = join(ws.apps, name);
    if (await Bun.file(join(dir, MANIFEST_FILE)).exists()) dirs.push(dir);
  }
  return dirs;
}

/**
 * The workspace `.env` as a map, without touching process.env: `KEY=value`
 * lines, `export` prefix and surrounding quotes stripped, comments and blank
 * lines skipped. Empty when the file is missing.
 */
export async function readWorkspaceEnv(ws: Workspace): Promise<Record<string, string>> {
  const file = Bun.file(ws.envFile);
  const out: Record<string, string> = {};
  if (!(await file.exists())) return out;
  for (const raw of (await file.text()).split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    let value = line.slice(eq + 1).trim();
    // `setup` escapes `"` and `\` inside double quotes (quoteEnvValue); single quotes are literal.
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\(["\\])/g, "$1");
    else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

/**
 * Load `.env` from the workspace into process.env without overriding values
 * that are already set. Bun only auto-loads the .env in the cwd, and the
 * service runs from core/ while the config lives one level up.
 */
export async function loadWorkspaceEnv(ws: Workspace, env: Record<string, string | undefined> = process.env): Promise<number> {
  let loaded = 0;
  for (const [key, value] of Object.entries(await readWorkspaceEnv(ws))) {
    if (env[key] !== undefined) continue;
    env[key] = value;
    loaded++;
  }
  return loaded;
}

async function exists(dir: string): Promise<boolean> {
  try {
    await readdir(dir);
    return true;
  } catch {
    return false;
  }
}

/** The bare repository a push deploys `name` through: `<workspace>/repos/<name>.git` (docs/app-spec.md#deploy). */
export function deployRepo(home: string, name: string): string {
  return join(home, "repos", `${name}.git`);
}
