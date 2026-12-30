import { connect as connectSocket, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";

/** A proxy's answer is a few lines; more than this is something else. */
const MAX_HEAD = 16 * 1024;

/**
 * A connection to `host:port` through an HTTP proxy (`CONNECT`), for a network where only a proxy leads out
 * (docs/install.md#behind-a-proxy). `ready` is called once the proxy has opened it; when it does not, within `ms`, the
 * socket closes. What it answered is not told apart: it may hold the proxy's own page.
 */
export function openTunnel(proxy: URL, host: string, port: number, ms: number, ready: (s: Socket) => void): Socket {
  const secure = proxy.protocol === "https:";
  const at = { host: proxy.hostname.replace(/^\[|\]$/g, ""), port: Number(proxy.port) || (secure ? 443 : 80) };
  // A visitor may end its side first and still read the answer.
  const s: Socket = secure ? connectTls({ ...at, servername: at.host }) : connectSocket({ ...at, allowHalfOpen: true });
  s.allowHalfOpen = true;
  const late = setTimeout(() => s.destroy(), ms);
  s.once("close", () => clearTimeout(late));
  s.on("error", () => s.destroy());
  const ended = () => s.destroy();
  s.once("end", ended);
  const login = proxy.username ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}\r\n` : "";
  s.once(secure ? "secureConnect" : "connect", () => s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${login}\r\n`));
  let head = Buffer.alloc(0);
  const read = (d: Buffer) => {
    head = Buffer.concat([head, d]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) { if (head.length > MAX_HEAD) s.destroy(); return; }
    // The relay says nothing before this side's TLS begins, so nothing may follow the proxy's answer.
    if (!/^HTTP\/1\.[01] 2\d\d\b/.test(head.toString("latin1", 0, end)) || head.length > end + 4) return void s.destroy();
    clearTimeout(late);
    s.off("data", read); s.off("end", ended);
    ready(s);
  };
  s.on("data", read);
  return s;
}
