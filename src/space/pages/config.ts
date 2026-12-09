/** Environment. Real values come from `.env` (ignored), `space.yaml`'s `service.env` or the `space.env` ai-space generates. */
import { join } from "node:path";

export type Config = {
  /** The app page, its API and the sandboxed preview. Bound to 127.0.0.1. */
  port: number;
  /** The pages, read only. Nothing else answers on it. */
  sitePort: number;
  dataDir: string;
  dbPath: string;
  /** Content-addressed page files: `<objectsDir>/<sha256>`. */
  objectsDir: string;
  /** Where a page's files are exported for the editor agent: `<workDir>/<name>/`. */
  workDir: string;
  /** Subdomain mode: pages also answer on `<name>.<domain>`. Empty = path mode only. */
  domain: string;
  /** Subdomain links: scheme and port. */
  publicScheme: string;
  publicPort: string;
  /** Path mode links: `<publicUrl>/p/<name>/`. */
  publicUrl: string;
  maxSiteBytes: number;
  maxFiles: number;
  /** Versions kept per page, the current one included. */
  keepVersions: number;
  /** The Space's API, when the app runs inside ai-space: the agents' chat routes. */
  spaceApiUrl: string;
  spaceAppToken: string;
  /** This app's name in the Space and its own agent, for a conversation it starts itself. */
  app: string;
  editorAgent: string;
  /** The app directory, so the editor is told where the CLI is. */
  appDir: string;
};

function sqlitePath(url: string | undefined): string | undefined {
  if (!url) return undefined;
  if (url.startsWith("sqlite://")) return url.slice("sqlite://".length);
  if (url.startsWith("file:")) return Bun.fileURLToPath(url);
  throw new Error(`unsupported DATABASE_URL (sqlite only): ${url.split(":")[0]}:`);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const dataDir = env.SPACE_APP_DATA_DIR || join(import.meta.dir, "..", "data");
  const mb = (v: string | undefined, d: number) => (v ? Number(v) : d) * 1024 * 1024;
  const port = Number(env.PORT || 9190);
  const sitePort = Number(env.WPAGES_SITE_PORT || port + 1);
  return {
    port,
    sitePort,
    dataDir,
    dbPath: env.WPAGES_DB || sqlitePath(env.DATABASE_URL) || join(dataDir, "wpages.db"),
    objectsDir: env.WPAGES_OBJECTS_DIR || join(dataDir, "objects"),
    workDir: env.WPAGES_WORK_DIR || join(dataDir, "work"),
    domain: (env.WPAGES_DOMAIN ?? "").toLowerCase().replace(/^\.+|\.+$/g, ""),
    publicScheme: env.WPAGES_PUBLIC_SCHEME || "http",
    publicPort: env.WPAGES_PUBLIC_PORT ?? "",
    publicUrl: (env.WPAGES_PUBLIC_URL || `http://127.0.0.1:${sitePort}`).replace(/\/+$/, ""),
    maxSiteBytes: mb(env.WPAGES_MAX_SITE_MB, 50),
    maxFiles: Number(env.WPAGES_MAX_FILES || 2000),
    keepVersions: Number(env.WPAGES_KEEP_VERSIONS || 30),
    spaceApiUrl: (env.SPACE_API_URL ?? "").replace(/\/+$/, ""),
    spaceAppToken: env.SPACE_APP_TOKEN ?? "",
    app: env.SPACE_APP || "wpages",
    editorAgent: env.WPAGES_EDITOR_AGENT || "editor",
    appDir: env.SPACE_APP_DIR || join(import.meta.dir, ".."),
  };
}

type LinkConfig = Pick<Config, "domain" | "publicScheme" | "publicPort" | "publicUrl">;

/** The address a page is opened at: its subdomain when a domain is set, else its path. */
export function siteUrl(config: LinkConfig, name: string): string {
  if (config.domain) {
    const port = config.publicPort ? `:${config.publicPort}` : "";
    return `${config.publicScheme}://${name}.${config.domain}${port}/`;
  }
  return `${config.publicUrl}/p/${name}/`;
}

export function spaceAvailable(config: Pick<Config, "spaceApiUrl" | "spaceAppToken">): boolean {
  return Boolean(config.spaceApiUrl && config.spaceAppToken);
}
