/**
 * Loopback ports nothing listens on: for a package's process (packages/runtime.ts), the package
 * gateway of a new workspace (`init`, src/cli/lifecycle.ts) and the package pilot. Both ask on
 * 127.0.0.1, the address those listeners use; a port free there may still be taken on another
 * address. A port found free can be taken by someone else before its user binds it.
 */

/** A loopback port nothing listens on now, picked by the system. */
export function freePort(): number {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
}

/** Whether nothing listens on the loopback port `port`: whether a server could bind it now, as the Server's own listeners do. */
export function portFree(port: number): boolean {
  try {
    Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() }).stop(true);
    return true;
  } catch {
    return false;
  }
}
