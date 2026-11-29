/**
 * A socket to a Space opened by the main process as the Space's own page would open it: at the
 * Space's origin (ws for http, wss for https), with the Space's origin as `Origin` (the Space refuses
 * any other), the session's cookies for that address (an access layer's and the Space's own
 * sign-in) and the client's user agent. The panel's sockets (ws-bridge.ts) and voice input's live
 * socket (features/voice.ts) both open theirs this way; the cookies are read from the Electron
 * session by protocol.ts `sessionCookies`. The certificates are the system's as well as Node's for
 * both (`trustSystemCertificates` in ws-bridge.ts sets them for the whole process). No Electron here.
 */
import { origin } from "../../../linux/src/core/url.ts";

/** `ws(s)://<the Space's origin><path>`; undefined for an address that is not a Space's or a path that is not absolute. */
export function spaceSocketUrl(space: string, path: string): string | undefined {
  const o = origin(space);
  if (!o || !path.startsWith("/")) return undefined;
  return o.replace(/^http/i, "ws") + path;
}

/** A `Cookie` header from a session's cookies. */
export const cookieHeader = (cookies: readonly { name: string; value: string }[]): string => cookies.map((c) => `${c.name}=${c.value}`).join("; ");

/** The headers of a socket to the Space: its origin, the user agent and, when there are any, the cookies. */
export function spaceSocketHeaders(space: string, cookie: string, userAgent: string): Record<string, string> {
  const h: Record<string, string> = { Origin: origin(space) ?? space.replace(/\/+$/, ""), "User-Agent": userAgent };
  if (cookie) h.Cookie = cookie;
  return h;
}
