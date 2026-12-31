import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ENV_FILE, parseEnvText } from "../env-file.ts";
import { portOf } from "../port.ts";
import { realTarget, within } from "./real-path.ts";

/**
 * What a command could leave the sandbox with, though it writes nothing: a token that the Space's Server or another
 * service obeys, and the Server itself on a port of this machine. The sandbox keeps commands from both; reading
 * such a file with a tool is the person's to allow.
 */

type Env = Record<string, string | undefined>;
type Homes = { /** The person's home. */ person: string; /** The harness home. */ home: string; env: Env };

/** Below the person's home; a `*` stands for any rest of a name (`.claude-work`). */
const PERSONAL = [
  ".claude*/.credentials.json", ".claude*/settings.json", ".claude*/settings.local.json", ".claude.json*", ".codex*/auth.json", ".dsh*/.credentials.yaml", ".gemini/oauth_creds.json", ".grok/auth.json", ".local/share/opencode/auth.json", ".pi/agent/auth.json",
  ".aws", ".azure", ".kube", ".config/gcloud", ".config/gh", ".config/git/credentials", ".git-credentials", ".netrc", ".pypirc", ".docker/config.json", ".cargo/credentials*", ".gnupg/private-keys-v1.d", "Library/Keychains",
  ...(process.platform === "win32" ? ["_netrc", "AppData/Roaming/gcloud", "AppData/Roaming/GitHub CLI", "AppData/Roaming/gnupg/private-keys-v1.d", "AppData/Roaming/Microsoft/Credentials", "AppData/Local/Microsoft/Credentials", "AppData/Roaming/Microsoft/Protect"] : []),
];
const SPACE = [".env*", "run", "remote", "data/space.db*", "data/*/space.env"];
/** In `~/.ssh` everything else counts as a private key: they may have any name. */
const SSH_PUBLIC = /\.pub$|^(config|config\.d|known_hosts.*|authorized_keys.*|environment|rc)$/;

/** The paths a pattern of names finds below `dir`; a name without a `*` also when there is no such file yet. */
function find(dir: string, pattern: string): string[] {
  let found = [dir];
  for (const name of pattern.split("/")) {
    found = found.flatMap((at) => (name.includes("*") ? names(at).filter((n) => new Bun.Glob(name).match(n)) : [name]).map((n) => join(at, n)));
  }
  return found;
}

function names(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** The Space's directory: the one this process belongs to, and the usual one. */
const workspaces = ({ person, env }: Homes): string[] => [...new Set([env.SPACE_HOME?.trim().replace(/^~(?=\/|$)/, person) || "", join(person, ".ai-space")])].filter(Boolean);

/** Files and directories with credentials, by where they really are. One that has a work directory in it is not among them: the person gave it. */
export function secretPaths(homes: Homes, work: string[]): string[] {
  const { person, home, env } = homes;
  const moved = [[env.CLAUDE_CONFIG_DIR, ".credentials.json"], [env.CODEX_HOME, "auth.json"], [env.DSH_HOME, ".credentials.yaml"]].flatMap(([dir, file]) => (dir ? find(dir, file!) : []));
  const found = [
    ...PERSONAL.flatMap((p) => find(person, p)),
    ...names(join(person, ".ssh")).filter((name) => !SSH_PUBLIC.test(name)).map((name) => join(person, ".ssh", name)),
    ...find(home, "settings*.json"),
    ...workspaces(homes).flatMap((dir) => SPACE.flatMap((p) => find(dir, p))),
    ...moved,
  ];
  return [...new Set(found.map(realTarget).filter((path) => path && !work.some((dir) => within(path, dir))))];
}

/**
 * The ports the Space's own Server answers on, from its `.env` as it reads it: the panel and its API, the package
 * gateway, the pages and the router, which hands requests on to it.
 */
export function spacePorts(homes: Homes): number[] {
  const ports = new Set<number>();
  const add = (raw: string | undefined, usual?: number) => {
    const port = raw?.trim() ? Number(raw) : usual;
    if (port !== undefined && Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port);
  };
  for (const dir of workspaces(homes)) {
    const env: Env = { ...read(join(dir, ENV_FILE), parseEnvText), ...Object.fromEntries(Object.entries(homes.env).filter(([k, v]) => k.startsWith("SPACE_") && v !== undefined)) };
    const port = portOf(env);
    add(String(port));
    add(env.SPACE_PACKAGE_PORT, port + 2);
    add(env.SPACE_PAGES_PORT, port + 3);
    if (env.SPACE_ROUTER?.trim().toLowerCase() === "caddy") {
      add(env.SPACE_ROUTER_PORT, 8080);
      if (env.SPACE_DIRECT_DOMAIN?.trim()) add(env.SPACE_DIRECT_PORT, 8443);
      if (env.SPACE_MESH_DOMAIN?.trim()) add(env.SPACE_MESH_PORT, 8443);
    }
    // With `SPACE_PORT=0` only the running Server knows its port.
    add(/"port":\s*(\d+)/.exec(read(join(dir, "run", "service.json"), String) ?? "")?.[1]);
  }
  // How the Server tells its agents where it is; and where the model is asked.
  for (const url of [homes.env.SPACE_API_URL, homes.env.ANTHROPIC_BASE_URL]) {
    const at = url && URL.canParse(url) ? new URL(url) : null;
    if (at && /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(at.hostname)) add(at.port);
  }
  return [...ports];
}

function read<T>(path: string, as: (text: string) => T): T | undefined {
  try {
    return as(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
