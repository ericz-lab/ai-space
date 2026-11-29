/**
 * Voice's calls to a Space beyond JSON (src/main/space-client.ts has those): a multipart upload
 * (the clip to `POST /api/voice/transcribe`, a note with its screenshot to
 * `POST /api/capture/image`) through the Space's session fetch, with the Space's origin, never
 * following a redirect; and the live socket's address and headers. The live socket goes through
 * the Space's sign-in as every other call does: the session's cookies for the Space's address in a
 * `Cookie` header, the Space's origin as `Origin`, the session's user agent (src/main/voice-socket.ts
 * reads them from the Electron session). No Electron here.
 */
import { checkResponse, SpaceError } from "../../../linux/src/core/check.ts";
import { origin } from "../../../linux/src/core/url.ts";
import type { ProxyFetch } from "./proxy.ts";
import type { FormFile, SocketLike } from "./voice-flow.ts";

/** A multipart/form-data body: the fields in order, then the file. */
export function multipart(fields: Record<string, string>, file: FormFile, boundary = `----ai-space-${crypto.randomUUID()}`): { body: Uint8Array; contentType: string } {
  const enc = new TextEncoder();
  const quote = (s: string) => s.replace(/["\r\n\\]/g, "_");
  const parts: Uint8Array[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${quote(k)}"\r\n\r\n${v}\r\n`));
  parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${quote(file.field)}"; filename="${quote(file.name)}"\r\nContent-Type: ${file.type}\r\n\r\n`));
  parts.push(file.data);
  parts.push(enc.encode(`\r\n--${boundary}--\r\n`));
  const body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    body.set(p, at);
    at += p.length;
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

/** `POST <path>` with a multipart body: the answer's JSON, or a `SpaceError` (core's rules). */
export async function postForm(fetchImpl: ProxyFetch, space: string, path: string, fields: Record<string, string>, file: FormFile, timeoutMs = 60_000): Promise<unknown> {
  const base = origin(space) ?? space.replace(/\/+$/, "");
  const { body, contentType } = multipart(fields, file);
  let res: Response;
  try {
    res = await fetchImpl(base + path, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": contentType, Origin: base },
      body: body as BodyInit,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new SpaceError("network", e instanceof Error ? e.message : String(e));
  }
  const text = res.status >= 300 && res.status < 400 ? "" : await res.text().catch(() => "");
  checkResponse(res.status, text);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
}

/** The live socket's address: the Space's own, ws for http and wss for https. */
export function socketUrl(space: string, path: string): string {
  const base = origin(space) ?? space.replace(/\/+$/, "");
  return base.replace(/^http/i, "ws") + path;
}

/** The headers a socket to the Space sends: its cookies, its origin, the client's user agent. */
export function socketHeaders(space: string, cookies: readonly { name: string; value: string }[], userAgent: string): Record<string, string> {
  const base = origin(space) ?? space.replace(/\/+$/, "");
  const h: Record<string, string> = { Origin: base, "User-Agent": userAgent };
  if (cookies.length) h.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  return h;
}

/** The runtime's WebSocket (Node's undici in Electron's main process, Bun's in a test), which take headers. */
export function headerSocket(url: string, headers: Record<string, string>): SocketLike {
  const WS = (globalThis as { WebSocket?: new (url: string, init?: unknown) => SocketLike }).WebSocket;
  if (!WS) throw new Error("no WebSocket in this runtime");
  const ws = new WS(url, { headers });
  ws.binaryType = "arraybuffer";
  return ws;
}

/**
 * A socket handed out at once and opened when `open` resolves (the session's cookies are read
 * asynchronously): what is sent before is held, a close before cancels it, the real socket's
 * events are passed on to whatever handlers are set by then.
 */
export function deferredSocket(open: () => Promise<SocketLike>): SocketLike {
  let real: SocketLike | null = null;
  let pending: SocketLike | null = null;
  let closed = false;
  const held: (string | Uint8Array)[] = [];
  const s: SocketLike = {
    binaryType: "arraybuffer",
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      if (real) real.send(data);
      else held.push(data);
    },
    close(code) {
      closed = true;
      (real ?? pending)?.close(code);
    },
  };
  open().then(
    (ws) => {
      if (closed) {
        try {
          ws.close(1000);
        } catch {}
        return;
      }
      pending = ws;
      ws.onopen = (ev) => {
        real = ws;
        for (const d of held.splice(0)) ws.send(d);
        s.onopen?.(ev);
      };
      ws.onmessage = (ev) => s.onmessage?.(ev);
      ws.onerror = (ev) => s.onerror?.(ev);
      ws.onclose = (ev) => s.onclose?.(ev);
    },
    (e) => {
      if (!closed) s.onerror?.(e);
    },
  );
  return s;
}
