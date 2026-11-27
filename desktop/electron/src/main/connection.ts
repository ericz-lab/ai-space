/**
 * Where the Space is and how to prove who we are, as one `{ baseUrl, bearer }` pair. No Electron
 * here (tests run it under Bun).
 *
 * - `AI_SPACE_URL` (and optionally `AI_SPACE_TOKEN`) names any Space: a remote one, or a fake one
 *   for screenshots and tests.
 * - Otherwise the Space on this machine: `SPACE_PORT` from `$SPACE_HOME/.env` (default
 *   `~/.ai-space/.env`, port 8700) at `http://127.0.0.1:<port>`, and the operator token from
 *   `$SPACE_HOME/run/operator-token` as the bearer. The token is read on every call, never kept,
 *   never logged and never handed to the renderer.
 *
 * Phase 2's Settings adds a stored remote Space with a device credential (`spd_…`,
 * docs/auth.md): another `ConnectionSource` returning the same shape.
 */
import { join } from "node:path";

export type Connection = {
  baseUrl: string;
  /** The credential for the next request, read when needed; undefined = none. */
  bearer: () => Promise<string | undefined>;
  /** This machine's own Space (decides the "not found on this computer" wording). */
  local: boolean;
};

export type ConnectionSource = () => Promise<Connection>;

export const DEFAULT_PORT = 8700;

/** `SPACE_PORT` from a `.env` text; undefined when absent or not a port. */
export function parseEnvPort(text: string): number | undefined {
  let port: number | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?SPACE_PORT\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    let v = m[1]!.trim();
    const q = /^(["'])(.*)\1/.exec(v);
    v = q ? q[2]! : v.replace(/\s+#.*$/, "").trim();
    const n = Number(v);
    port = Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
  }
  return port;
}

export const spaceHome = (env: Record<string, string | undefined>, homedir: string) => env.SPACE_HOME?.trim() || join(homedir, ".ai-space");

/** A base URL the client accepts: http(s), no credentials in it, no path beyond `/`. */
export function normalizeBaseUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export type Env = { env: Record<string, string | undefined>; homedir: string; readText: (path: string) => Promise<string | undefined> };

/** The connection the environment names (see the file's comment). */
export async function resolveConnection({ env, homedir, readText }: Env): Promise<Connection> {
  const override = env.AI_SPACE_URL ? normalizeBaseUrl(env.AI_SPACE_URL) : null;
  if (override) {
    const token = env.AI_SPACE_TOKEN?.trim();
    const host = new URL(override).hostname;
    return { baseUrl: override, bearer: async () => token || undefined, local: host === "127.0.0.1" || host === "localhost" || host === "::1" };
  }
  const home = spaceHome(env, homedir);
  const port = parseEnvPort((await readText(join(home, ".env"))) ?? "") ?? DEFAULT_PORT;
  const tokenFile = join(home, "run", "operator-token");
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    bearer: async () => (await readText(tokenFile))?.trim() || undefined,
    local: true,
  };
}
