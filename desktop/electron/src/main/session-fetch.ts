/**
 * `fetch` through one Space's Electron session, never following a redirect: a 3xx comes back as
 * itself, with its `Location` (src/main/proxy.ts and space-client.ts decide what it means).
 * Electron's own `session.fetch` fails a manual redirect with "Redirect was cancelled" instead of
 * answering it, so this is built on `net.request`: the session's cookies go with each request and
 * the cookies of each answer are kept in it (`useSessionCookies`), and the answer's body streams
 * (an event stream stays open).
 */
import { net, session as electronSession, type Session } from "electron";
import type { ProxyFetch } from "./proxy.ts";
import { cookieHeader } from "./space-socket.ts";

/** `credentials`: the session's own cookies both ways, or none of it, with the `cookie` header the caller gives. */
type Cookies = "include" | "omit";

/** Headers Chromium sets itself and refuses from a caller. */
const REFUSED = new Set(["host", "content-length", "connection", "cookie", "transfer-encoding", "upgrade", "keep-alive", "expect", "te", "trailer"]);

export function sessionFetch(ses: Session, credentials: Cookies = "include"): ProxyFetch {
  return (url, init) =>
    new Promise<Response>((resolve, reject) => {
      const req = net.request({ url, method: init.method ?? "GET", session: ses, useSessionCookies: credentials === "include", redirect: "manual", credentials });
      new Headers(init.headers).forEach((v, k) => {
        if (!REFUSED.has(k.toLowerCase()) || (credentials === "omit" && k.toLowerCase() === "cookie")) req.setHeader(k, v);
      });
      let settled = false;
      const fail = (e: unknown) => {
        if (settled) return;
        settled = true;
        reject(e instanceof Error ? e : new Error(String(e)));
      };
      const signal = init.signal;
      if (signal) {
        if (signal.aborted) return fail(signal.reason ?? new Error("aborted"));
        signal.addEventListener("abort", () => {
          req.abort();
          fail(signal.reason ?? new Error("aborted"));
        });
      }
      req.on("redirect", (status, _method, location, headers) => {
        if (settled) return;
        settled = true;
        req.abort();
        const h = new Headers();
        for (const [k, v] of Object.entries(headers)) for (const one of [v].flat()) if (k.toLowerCase() !== "set-cookie") h.append(k, String(one));
        h.set("location", location);
        resolve(new Response(null, { status, headers: h }));
      });
      req.on("response", (res) => {
        if (settled) return;
        settled = true;
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) for (const one of [v].flat()) h.append(k, String(one));
        const empty = res.statusCode === 204 || res.statusCode === 304 || init.method === "HEAD";
        const body = empty
          ? null
          : new ReadableStream<Uint8Array>({
              start(c) {
                res.on("data", (chunk: Buffer) => c.enqueue(new Uint8Array(chunk)));
                res.on("end", () => c.close());
                res.on("error", (e: Error) => c.error(e));
                res.on("aborted", () => c.error(new Error("aborted")));
              },
              cancel() {
                req.abort();
              },
            });
        resolve(new Response(body, { status: res.statusCode, statusText: res.statusMessage, headers: h }));
      });
      req.on("error", fail);
      req.on("abort", () => fail(new Error("aborted")));
      const b = init.body;
      if (b instanceof ArrayBuffer) req.write(Buffer.from(b));
      else if (ArrayBuffer.isView(b)) req.write(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
      else if (typeof b === "string") req.write(b);
      req.end();
    });
}

/**
 * `fetch` for a long-lived stream of one Space (src/main/proxy.ts `longStream`): Node's own, with
 * what the session would send (its cookies for the address, the client's user agent) and the
 * system's certificates as well as Node's (ws-bridge.ts `trustSystemCertificates`), never following
 * a redirect. It is outside Chromium's pool of six connections per host, as the panel's sockets are
 * (src/main/ws-bridge.ts); like them, it does not use the session's proxy. A stream sets no cookie.
 */
export function streamFetch(ses: Session): ProxyFetch {
  return async (url, init) => {
    const headers = new Headers(init.headers);
    const cookie = cookieHeader(await ses.cookies.get({ url }));
    if (cookie) headers.set("cookie", cookie);
    headers.set("user-agent", ses.getUserAgent());
    return fetch(url, { ...init, headers, redirect: "manual" });
  };
}

/** Sessions in memory, each with a pool of connections of its own; no more than the writes that ever were on their way at once. */
const lanes: { ses: Session; busy: boolean }[] = [];

/**
 * `fetch` for the writes of a paired Space (steady-fetch.ts): each on a connection nothing was sent on
 * before. Letting go of a pool's connections also ends those just being made, so this is done in a pool
 * that nothing else is using, never in the Space's own, where its pages would lose what they ask for. The
 * credential stays in the Space's session: a write carries it, and what an answer sets is not kept.
 */
export function writeFetch(ses: Session): ProxyFetch {
  return async (url, init) => {
    let lane = lanes.find((l) => !l.busy);
    if (!lane) lanes.push((lane = { ses: electronSession.fromPartition(`writes-${lanes.length}`, { cache: false }), busy: false }));
    lane.busy = true;
    try {
      await lane.ses.closeAllConnections();
      const headers = new Headers(init.headers);
      const cookie = cookieHeader(await ses.cookies.get({ url }));
      if (cookie) headers.set("cookie", cookie);
      headers.set("user-agent", ses.getUserAgent());
      return await sessionFetch(lane.ses, "omit")(url, { ...init, headers });
    } finally {
      lane.busy = false;
    }
  };
}
