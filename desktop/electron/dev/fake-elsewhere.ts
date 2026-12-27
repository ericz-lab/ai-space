/**
 * An app of another machine for a fake Space (`elsewhere`): https on a site of its own, behind an access layer on a
 * third one whose sign-in refuses frames, as Cloudflare Access does. The page asks its own origin for things as an app
 * does (a request, a cookie, a socket), marks its header for the system bar and loads the real `/_space/bar.js`.
 * The run needs `ELSEWHERE_FLAGS`: the names lead to this computer, and the certificate is made here, for this run.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { barResponse, SHELL_HEADER } from "../../../src/space/app-bar.ts";
import { buildBarScript } from "../../../src/web/app-bar/build.ts";

export const ELSEWHERE_FLAGS = ["--host-resolver-rules=MAP *.test 127.0.0.1", "--ignore-certificate-errors"];
const parseCookies = (h: string | null): Record<string, string | undefined> => Object.fromEntries((h ?? "").split(/;\s*/).filter(Boolean).map((c) => c.split("=")));
const NO_FRAMES = { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY" };

export type Elsewhere = { app: Record<string, unknown>; stop(): void };

export async function startElsewhere(): Promise<Elsewhere> {
  const dir = await mkdtemp(join(tmpdir(), "ai-space-cert-"));
  const key = join(dir, "key.pem"), cert = join(dir, "cert.pem");
  await Bun.$`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${key} -out ${cert} -days 2 -subj /CN=fake`.quiet();
  const tls = { key: await Bun.file(key).text(), cert: await Bun.file(cert).text() };
  await rm(dir, { recursive: true });
  const script = buildBarScript();
  /** What requests of another site's page brought: must stay empty. */
  let leaked = "";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls,
    async fetch(req, srv) {
      const u = new URL(req.url), host = (req.headers.get("host") ?? "").split(":")[0];
      const at = (name: string) => `https://${name}:${srv.port}`;
      const cookies = parseCookies(req.headers.get("cookie"));
      const to = (location: string, cookie?: string) => new Response(null, { status: 302, headers: { location, ...(cookie ? { "set-cookie": cookie } : {}) } });
      if (host === "login.access.test") {
        if (u.pathname === "/in") return to(at("desk.apps.test") + "/authorized", "team=1; Path=/; Secure; HttpOnly");
        if (cookies.team) return to(at("desk.apps.test") + "/authorized");
        return new Response(`<!doctype html><title>Access layer</title><a id="signin" href="/in">Sign in</a>`, { headers: NO_FRAMES });
      }
      if (host === "other.site.test") return new Response(`<script>for (const p of ["a", "b"]) fetch("${at("desk.apps.test")}/leak-" + p, { mode: "no-cors", credentials: "include" });</script>`, { headers: { "content-type": "text/html" } });
      if (u.pathname === "/authorized") return to("/", "desk=1; Path=/; Secure; HttpOnly");
      if (u.pathname.startsWith("/leak-")) {
        leaked += Object.keys(cookies).join();
        return new Response("ok");
      }
      if (!cookies.desk) return to(at("login.access.test") + "/login");
      if (u.pathname === "/socket") return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
      if (u.pathname === "/set") return new Response("ok", { headers: { "set-cookie": "kept=1; Path=/; SameSite=Lax" } });
      if (u.pathname === "/seen") return Response.json({ kept: cookies.kept === "1", leaked, shell: req.headers.get(SHELL_HEADER) });
      if (u.pathname === "/_space/bar.js") return barResponse(req, script, null);
      if (u.pathname !== "/") return new Response("not found", { status: 404 });
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Signal Desk</title><script src="/_space/bar.js"></script><style>body{font:16px system-ui;margin:0}header{display:flex;gap:12px;padding:12px 20px}main{padding:20px}</style></head>
<body><header data-space-bar><b>Signal Desk</b><button id="refresh" data-space-item>Refresh the digest</button></header><main><h1>Today's signals</h1><p id="did">asking</p></main>
<script>(async () => {
  await fetch("/set"); const seen = await (await fetch("/seen", { method: "POST" })).json();
  const socket = await new Promise((done) => { const s = new WebSocket("wss://" + location.host + "/socket"); s.onmessage = () => done(true); s.onerror = () => done(false); });
  document.getElementById("did").textContent = "cookie kept: " + seen.kept + ", socket: " + socket;
})(); document.getElementById("refresh").onclick = () => (document.querySelector("h1").textContent = "Refreshed");</script></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    },
    websocket: { open: (ws) => void ws.send("hello"), message() {} },
  });
  return {
    app: { id: "studio/desk", name: "desk", title: "Signal Desk", description: "On another machine", icon: "📡", peer: "studio", url: `https://desk.apps.test:${server.port}/`, status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    stop: () => void server.stop(true),
  };
}
