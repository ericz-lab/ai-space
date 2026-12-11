/**
 * `SPACE_PORT`, the port the Server's API and panel listen on, read by one rule wherever it is read:
 * by the Server itself, the `space` command, `setup`, `init`, `space service info` and AI Space
 * Desktop. It imports nothing, so the command line takes it without the Server's configuration.
 */

/** The port when `SPACE_PORT` is unset or blank. */
export const DEFAULT_PORT = 8700;

/**
 * The port the Server listens on: unset or blank (`SPACE_PORT=`) is `DEFAULT_PORT`; digits from 0 to
 * 65535 are that port, 0 letting the system pick a free one (tests start Servers so); anything else
 * (`abc`, `9e3`, `-1`, `70000`) is `undefined`, which the Server refuses to start on.
 */
export function listenPortOf(env: Record<string, string | undefined>): number | undefined {
  const raw = env.SPACE_PORT?.trim() ?? "";
  if (!raw) return DEFAULT_PORT;
  if (!/^\d{1,5}$/.test(raw)) return undefined;
  const port = Number(raw);
  return port <= 65535 ? port : undefined;
}

/**
 * Where another process reaches this workspace's Server: `listenPortOf`, with 0 (a port only the
 * Server knows) and a malformed value read as `DEFAULT_PORT`.
 */
export function portOf(env: Record<string, string | undefined>): number {
  const port = listenPortOf(env);
  return port === undefined || port === 0 ? DEFAULT_PORT : port;
}
