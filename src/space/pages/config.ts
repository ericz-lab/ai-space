/**
 * Pages' settings (docs/pages.md#configuration): where the files live in the workspace, the second
 * listener that serves the published pages, the addresses pages are given and the limits of an
 * upload. Read from the Space's environment (`SPACE_PAGES_*`).
 */
import { join } from "node:path";

export type Config = {
  /** The pages listener's port on 127.0.0.1; null: no listener (`SPACE_PAGES_PORT=off`). */
  sitePort: number | null;
  /** `<workspace>/data/pages`. */
  dataDir: string;
  /** Content-addressed page files: `<objectsDir>/<sha256>`. */
  objectsDir: string;
  /** Where a page's files are exported for an agent: `<workDir>/<name>/`. */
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
};

/** The pages listener's default: the Server's port + 3 (8703), beside the package gateway's + 2. */
export const PAGES_PORT_OFFSET = 3;

export function loadConfig(data: string, serverPort: number, env: Record<string, string | undefined> = process.env): Config {
  const dataDir = join(data, "pages");
  const mb = (v: string | undefined, d: number) => (v?.trim() ? Number(v) : d) * 1024 * 1024;
  const raw = env.SPACE_PAGES_PORT?.trim() ?? "";
  let sitePort: number | null = serverPort + PAGES_PORT_OFFSET;
  if (/^(off|0|false|no)$/i.test(raw)) sitePort = null;
  else if (raw) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("SPACE_PAGES_PORT must be an integer from 1 to 65535, or off");
    sitePort = n;
  }
  return {
    sitePort,
    dataDir,
    objectsDir: join(dataDir, "objects"),
    workDir: join(dataDir, "work"),
    domain: (env.SPACE_PAGES_DOMAIN ?? "").trim().toLowerCase().replace(/^\.+|\.+$/g, ""),
    publicScheme: env.SPACE_PAGES_PUBLIC_SCHEME?.trim() || "http",
    publicPort: env.SPACE_PAGES_PUBLIC_PORT?.trim() ?? "",
    publicUrl: (env.SPACE_PAGES_PUBLIC_URL?.trim() || `http://127.0.0.1:${sitePort ?? serverPort + PAGES_PORT_OFFSET}`).replace(/\/+$/, ""),
    maxSiteBytes: mb(env.SPACE_PAGES_MAX_SITE_MB, 50),
    maxFiles: Number(env.SPACE_PAGES_MAX_FILES?.trim() || 2000),
    keepVersions: Number(env.SPACE_PAGES_KEEP_VERSIONS?.trim() || 30),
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
