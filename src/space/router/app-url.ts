import type { Manifest } from "../manifest/manifest.ts";

/**
 * The per-machine overrides that let a public app's manifest stay generic.
 *
 * `SPACE_APP_URL_<NAME>` (the app name uppercased, `-` and `.` as `_`)
 * replaces the `url` of that app's manifest, so an app checked out from a
 * public repository can point its tile at this machine's hostname. An
 * override without a query of its own keeps the manifest url's query, so its
 * placeholders (`?lang={lang}&accent={accent}`) survive a bare hostname.
 */

/** The environment variable that overrides an app's `url`: `ai-usage` -> `SPACE_APP_URL_AI_USAGE`. */
export function urlOverrideKey(app: string): string {
  return `SPACE_APP_URL_${app.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

/**
 * The manifest with this machine's overrides applied; unchanged when none is
 * set. `SPACE_APP_URL_<NAME>` wins. Otherwise a path `url` (`/`, `/docs`)
 * resolves to `https://<app>.<domain><path>` when the space has a domain
 * (`SPACE_DOMAIN`, docs/router.md) and to the service's loopback address
 * when it has none, so a public app can write `url: /` and be right on
 * every machine. A path needs a service port to resolve against.
 */
export function applyEnvOverrides(manifest: Manifest, env: Record<string, string | undefined>, opts: { domain?: string } = {}): Manifest {
  const url = env[urlOverrideKey(manifest.app)]?.trim();
  if (url) {
    if (!/^https?:\/\//.test(url)) throw new Error(`${urlOverrideKey(manifest.app)} must start with http:// or https://`);
    return { ...manifest, url: withManifestQuery(url, manifest.url) };
  }
  if (manifest.url?.startsWith("/")) {
    const port = manifest.service?.port;
    if (!port) throw new Error(`url "${manifest.url}" is a path, which needs a service with a port to resolve against`);
    const base = opts.domain ? `https://${manifest.app}.${opts.domain}` : `http://127.0.0.1:${port}`;
    return { ...manifest, url: base + manifest.url };
  }
  return manifest;
}

/**
 * The address a viewer at this machine opens the app at (docs/router.md#a-viewer-on-this-machine):
 * `http://127.0.0.1:<port><path>`, kept beside the url `applyEnvOverrides` resolved, for a path `url`
 * with a service port that a domain made public. None for an absolute `url` or an override (the
 * operator pointed it somewhere on purpose), and none without a domain, where the url is this already.
 */
export function loopbackUrl(manifest: Manifest, env: Record<string, string | undefined>, opts: { domain?: string } = {}): string | undefined {
  if (!opts.domain || env[urlOverrideKey(manifest.app)]?.trim() || !manifest.url?.startsWith("/") || !manifest.service?.port) return undefined;
  return `http://127.0.0.1:${manifest.service.port}${manifest.url}`;
}

/**
 * The override with the manifest url's query string carried over when the override has none of its
 * own (`https://usage.example.com` + `/?lang={lang}` -> `https://usage.example.com/?lang={lang}`). An
 * override with a query, even an empty `?`, is used as written; a fragment stays at the end.
 */
export function withManifestQuery(override: string, manifestUrl: string | undefined): string {
  const query = manifestUrl ? /\?[^#]*/.exec(manifestUrl)?.[0] : undefined;
  if (!query || query === "?" || override.includes("?")) return override;
  const hash = override.indexOf("#");
  let base = hash < 0 ? override : override.slice(0, hash);
  const fragment = hash < 0 ? "" : override.slice(hash);
  if (/^https?:\/\/[^/]+$/.test(base)) base += "/";
  return base + query + fragment;
}
