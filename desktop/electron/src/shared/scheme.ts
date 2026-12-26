/**
 * The client's own pages are served from one custom scheme (src/main/protocol.ts), on these hosts:
 *
 *   aispace-ui://shell/…          the window's own page (the bar, the Space switcher, Settings,
 *                                 the first launch); it has the whole bridge
 *   aispace-ui://settings/…       the client's settings in a view of their own over the new shell's
 *                                 Settings page (src/main/settings-view.ts); it has the bridge for
 *                                 those channels only
 *   aispace-ui://space-<id>/…     the web panel of one saved Space (src/web, bundled with the
 *                                 client): its own files under /_desktop/, and every other path
 *                                 answered by that Space through the Space's own session
 *                                 (src/main/proxy.ts), so the panel's same-origin requests work
 *                                 unchanged. Each Space is its own origin: its own storage, and no
 *                                 way into the shell or another Space's panel.
 */
export const SCHEME = "aispace-ui";
export const SHELL_HOST = "shell";
export const SHELL_ORIGIN = `${SCHEME}://${SHELL_HOST}`;
export const SHELL_URL = `${SHELL_ORIGIN}/index.html`;

export const SETTINGS_HOST = "settings";
export const SETTINGS_URL = `${SCHEME}://${SETTINGS_HOST}/index.html`;
export const isSettingsUrl = (url: string) => url.startsWith(`${SCHEME}://${SETTINGS_HOST}/`);

/** The prefix of the panel's own files on a Space's host. */
export const PANEL_FILES = "/_desktop/";

export const spaceHost = (connId: string) => `space-${connId.toLowerCase()}`;
export const spaceOrigin = (connId: string) => `${SCHEME}://${spaceHost(connId)}`;

/** The connection a URL of the scheme belongs to (lower-cased), or undefined. */
export function connOfUrl(url: string): string | undefined {
  const m = /^aispace-ui:\/\/space-([a-z0-9-]{1,64})(?:[/?#]|$)/i.exec(url);
  return m ? m[1]!.toLowerCase() : undefined;
}

export const isShellUrl = (url: string) => url === SHELL_ORIGIN || url.startsWith(`${SHELL_ORIGIN}/`);

/** The path, query and fragment of a URL of the scheme ("/" when it has none). */
export function pathOfSchemeUrl(url: string): string {
  const m = /^aispace-ui:\/\/[^/?#]*(.*)$/i.exec(url);
  const rest = m?.[1] ?? "";
  return rest.startsWith("/") ? rest : `/${rest}`;
}
