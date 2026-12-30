import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { GeminiLive } from "./livedesk/gemini.ts";
import { FeishuSocket } from "./messengers/feishu-socket.ts";
import { Connections } from "./packages/connections.ts";
import { PackageLinks } from "./packages/links.ts";
import { PeerClient } from "./peers/client.ts";
import { openSocket } from "./proxy-env.ts";
import { GeminiAdapter } from "./speech/gemini.ts";

const KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"];
const before = KEYS.map((k) => process.env[k]);
const stops: (() => void)[] = [];
afterEach(() => {
  for (const f of stops.splice(0)) f();
  KEYS.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; });
});

/** A stand-in proxy on loopback that lets nothing through and keeps the first line of what it was asked. */
function proxy() {
  const asked: string[] = [];
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(s, d) { asked.push(d.toString().split("\r\n")[0]!); s.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n"); } } });
  stops.push(() => server.stop(true));
  return { asked, url: `http://127.0.0.1:${server.port}` };
}
const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(10); };
const over = (ws: WebSocket) => new Promise<void>((done) => { ws.onclose = ws.onerror = () => done(); });

test("an encrypted socket goes through the proxy, not one NO_PROXY lists, a plain one or this machine", async () => {
  const p = proxy();
  const env = { HTTPS_PROXY: p.url };
  await over(openSocket("wss://far.invalid/live", { headers: { a: "b" } }, env));
  await over(openSocket("wss://far.invalid:8443/live", {}, env));
  expect(p.asked.splice(0)).toEqual(["CONNECT far.invalid:443 HTTP/1.1", "CONNECT far.invalid:8443 HTTP/1.1"]);
  await over(openSocket("wss://far.invalid/", {}, { ...env, NO_PROXY: "far.invalid" }));
  await over(openSocket("ws://far.invalid/", {}, env));
  // Without loopback in NO_PROXY too.
  for (const host of ["127.0.0.1", "localhost", "[::1]", "a.localhost"]) await over(openSocket(`wss://${host}:1/`, {}, env));
  expect(p.asked).toEqual([]);
  expect(() => openSocket("not an address", {}, env)).toThrow();
});

test("every connection outwards asks the proxy the environment names", async () => {
  const p = proxy();
  // Cleared first: on Windows a variable's name has no case, so https_proxy is HTTPS_PROXY.
  for (const k of KEYS) delete process.env[k];
  process.env.HTTPS_PROXY = p.url;
  const asks = async (host: string) => { await until(() => p.asked.length > 0); expect(p.asked.splice(0)[0]).toBe(`CONNECT ${host}:443 HTTP/1.1`); };

  const heard = new GeminiAdapter({ name: "gemini", kind: "gemini", apiKeyEnv: "K", apiKey: "k", model: "m", url: "wss://speech.invalid/x" }).live().open!();
  await asks("speech.invalid");
  heard.close();

  const desk = new GeminiLive({ target: { url: "wss://desk.invalid/x", headers: {}, model: "m" } }).open({ model: "g/m", system: "", tools: [], onEvent: () => {} }).catch(() => {});
  await asks("desk.invalid");
  await desk;

  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ code: 0, data: { URL: "wss://feishu.invalid/ws?service_id=1" } }) });
  const feishu = new FeishuSocket({ appId: "a", appSecret: "s", api: `http://127.0.0.1:${api.port}`, onEvent: () => {}, onState: () => {} });
  stops.push(() => void api.stop(true), () => feishu.stop());
  feishu.start();
  await asks("feishu.invalid");

  const peer = new PeerClient({ name: "far", url: "https://peer.invalid", token: "t" } as ConstructorParameters<typeof PeerClient>[0]).socket("/api/peer/terminal/ws");
  await asks("peer.invalid");
  peer.close();

  const db = new Database(":memory:");
  const connections = new Connections(db, crypto.randomUUID());
  connections.create({ remoteSpaceId: crypto.randomUUID(), direction: "outgoing", url: "https://space.invalid", tokenEnv: "T" });
  const links = new PackageLinks(connections, { env: { T: "x".repeat(43) }, apps: () => [] });
  stops.push(() => links.close(), () => db.close());
  links.refresh();
  await asks("space.invalid");
});
