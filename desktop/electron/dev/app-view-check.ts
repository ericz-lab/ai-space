/**
 * `bun dev/app-view-check.ts`: proves the app view's rules in the real Electron, against the fake
 * Space (dev/fake-space.ts) and a second server standing for an app on its own port (and for the
 * package gateway's isolated `*.localhost` origin). It builds, runs the client's app probe
 * (`--dev-app-probe` under AI_SPACE_DEV_DRIVE=1, where the system browser is a stub that prints
 * "[external] <url>") on four apps and checks what it printed and which requests carried the
 * credential. Exit 1 on the first failed check. Nothing here talks to a real Space.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildElectron } from "../build.ts";
import { probePage, startFakeSpace } from "./fake-space.ts";

const HERE = resolve(import.meta.dir, "..");
const TOKEN = "fake-operator-token-for-the-check";
const GW_HOST = "gw-0123456789abcdef.localhost";

type Hit = { host: string; path: string; kind: string; auth: string | null };
const otherHits: Hit[] = [];
let spaceUrl = "";
// The app on its own origin. Its page also reaches back to the Space: a fetch, a POST, an image and
// a WebSocket, none of which may carry the credential.
const other = Bun.serve<string, never>({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req, srv) {
    const u = new URL(req.url);
    const auth = req.headers.get("authorization");
    otherHits.push({ host: u.host, path: u.pathname, kind: u.searchParams.get("kind") ?? "", auth });
    const yes = `auth=${auth ? "yes" : "no"}`;
    if (u.pathname === "/apps/notes/ws") return srv.upgrade(req, { data: yes }) ? undefined : new Response("no", { status: 400 });
    if (u.pathname === "/apps/notes/probe") return new Response(yes);
    if (u.pathname === "/apps/notes/sse") return new Response(`data: ${yes}\n\n`, { headers: { "content-type": "text/event-stream" } });
    const ws = spaceUrl.replace(/^http/, "ws");
    const extra = `
fetch("${spaceUrl}/apps/notes/probe?kind=cross-fetch", { mode: "no-cors" }).then(() => log("cross-fetch sent"), () => log("cross-fetch failed"));
fetch("${spaceUrl}/apps/notes/probe?kind=cross-post", { method: "POST", mode: "no-cors", body: "x" }).then(() => log("cross-post sent"), () => log("cross-post failed"));
new Image().src = "${spaceUrl}/apps/notes/probe?kind=cross-img";
const w2 = new WebSocket("${ws}/apps/notes/ws?kind=cross-ws"); w2.onmessage = (e) => log("cross-ws " + e.data); w2.onerror = () => log("cross-ws refused");`;
    return new Response(probePage(u.host.startsWith("gw-") ? "Gateway app" : "Own-port app", extra), { headers: { "content-type": "text/html; charset=utf-8" } });
  },
  websocket: {
    open: (ws) => void ws.send(ws.data),
    message: () => {},
  },
});
const otherUrl = `http://127.0.0.1:${other.port}`;

const space = startFakeSpace({
  extraApps: [
    { id: "other", name: "other", title: "Own port", icon: "", url: `${otherUrl}/?lang={lang}`, hidden: false },
    { id: "gw", name: "gw", title: "Gateway", icon: "", url: "/_space/apps/gw", hidden: false },
    { id: "slow", name: "slow", title: "Slow", icon: "", url: "/apps/notes/slow", hidden: false },
    // A tunnelled app: a public hostname that never resolves, and its own server on a loopback port.
    { id: "tunnel", name: "tunnel", title: "Tunnelled", icon: "", url: "https://tunnel-app.example.invalid/?lang={lang}", service: { port: other.port, health: "ok" }, hidden: false },
  ],
  gatewayUrl: `http://${GW_HOST}:${other.port}/gw/?ticket=one-time`,
  requireAuth: TOKEN,
});
spaceUrl = space.url;

await buildElectron({ minify: false });
const electron = join(HERE, "node_modules", ".bin", "electron");

const pids: number[] = [];
async function probe(id: string, token = TOKEN, extra: string[] = []): Promise<string[]> {
  const userData = await mkdtemp(join(tmpdir(), "ai-space-appcheck-"));
  const p = Bun.spawn([electron, HERE, `--route=/app/${id}`, "--dev-app-probe", "--lang=en", `--user-data=${userData}`, "--size=1100x720", ...extra], {
    env: { ...(process.env as Record<string, string>), AI_SPACE_URL: space.url, AI_SPACE_TOKEN: token, AI_SPACE_DEV_DRIVE: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  pids.push(p.pid);
  const timer = setTimeout(() => p.kill(), 60_000);
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const out = `${stdout}\n${stderr.split("\n").filter((l) => l.startsWith("[fatal]")).join("\n")}`;
  const code = await p.exited;
  clearTimeout(timer);
  // The run is over: make sure nothing of it is left (it quits itself; this is the backstop).
  try {
    process.kill(p.pid, "SIGKILL");
  } catch {}
  if (code !== 0) console.log(`[exit] ${code}`);
  await rm(userData, { recursive: true, force: true });
  const lines = out.split("\n").filter((l) => l.startsWith("["));
  console.log(`--- ${id}\n${lines.join("\n")}`);
  return lines;
}

let failed = 0;
const check = (what: string, ok: boolean) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};
const line = (lines: string[], prefix: string) => lines.find((l) => l.startsWith(prefix)) ?? "";
const clean = (lines: string[]) => !lines.some((l) => l.startsWith("[fatal]") || l.startsWith("[exit]"));

// 1. An app on the Space's own origin; then the window closed while it is shown, and while another loads.
let lines = await probe("notes", TOKEN, ["--dev-app-slow=slow"]);
check("closing the window with the app shown leaves no error", lines.some((l) => l.startsWith("[app] closed-shown ok")) && clean(lines));
check("closing the window while an app still loads leaves no error", lines.includes("[app] slow loading true") && lines.some((l) => l.startsWith("[app] closed-loading ok")) && clean(lines));
check("notes loads in the view, signed in", line(lines, "[app] loaded").endsWith(`${space.url}/apps/notes/`));
check("the page has no bridge, no require, no process", line(lines, "[app] globals") === `[app] globals {"space":"undefined","require":"undefined","process":"undefined","ipcRenderer":"undefined","electron":"undefined"}`);
const log1 = line(lines, "[app] log");
check("the Space page's fetch, SSE and WebSocket to the Space carry the credential", log1.includes("fetch auth=yes") && log1.includes("sse auth=yes") && log1.includes("ws auth=yes"));
check("a same-origin link navigates in the view", line(lines, "[app] after-same").endsWith("/apps/notes/page2"));
check("back goes back", line(lines, "[app] after-back").endsWith("/apps/notes/"));
check("an external link goes to the system browser", lines.includes("[external] https://example.com/outside") && line(lines, "[app] after-external").endsWith("/apps/notes/"));
check("an external window.open goes to the system browser", lines.includes("[external] https://example.com/popup") && line(lines, "[app] after-popup-external").endsWith("/apps/notes/"));
check("a same-origin window.open loads in the same view", line(lines, "[app] after-popup-same").endsWith("/apps/notes/page2?popup=1"));
check("every credential the Space saw was the client's own", space.hits.every((h) => h.auth === null || h.auth === `Bearer ${TOKEN}`));

// 2. An app on its own port.
const before = space.hits.length;
lines = await probe("other");
check("the own-port app loads in the view", line(lines, "[app] loaded").startsWith(`[app] loaded ${otherUrl}/?lang=en`));
check("the own-port app never sees the credential", otherHits.length > 0 && otherHits.every((h) => h.auth === null));
const cross = space.hits.slice(before).filter((h) => h.kind.startsWith("cross-"));
check("the own-port run ended cleanly", clean(lines) && lines.some((l) => l.startsWith("[app] closed-shown ok")));
check(`its requests to the Space carry nothing (${cross.map((h) => h.kind).join(", ")})`, cross.length >= 3 && cross.every((h) => h.auth === null));
check("its external link goes to the system browser", lines.includes("[external] https://example.com/outside"));

// 2b. A tunnelled app on this computer's Space: the window opens its own loopback server, path for path.
lines = await probe("tunnel");
check("the tunnelled app loads from its local port, not its public hostname", line(lines, "[app] loaded").startsWith(`[app] loaded ${otherUrl}/?lang=en`) && !lines.some((l) => l.includes("tunnel-app.example.invalid")));
check("the tunnelled run ended cleanly", clean(lines));

// 3. A Space path that redirects to the gateway's isolated origin.
lines = await probe("gw");
check("the gateway run ended cleanly", clean(lines));
check("the gateway redirect is followed in the view", line(lines, "[app] loaded").startsWith(`[app] loaded http://${GW_HOST}:${other.port}/gw/`));
check("the entry on the Space carried the credential", space.hits.some((h) => h.path === "/_space/apps/gw" && h.auth === `Bearer ${TOKEN}`));
check("the gateway origin never sees it", otherHits.filter((h) => h.host.startsWith("gw-")).every((h) => h.auth === null) && otherHits.some((h) => h.host.startsWith("gw-")));
check("a same-origin link on the gateway origin stays in the view", line(lines, "[app] after-same").startsWith(`[app] after-same http://${GW_HOST}:${other.port}/gw/page2`));

// 4. A wrong credential: the Space's sign-in, shown as the client's own state.
lines = await probe("notes", "wrong-token");
check("a refused credential shows the sign-in state", lines.some((l) => l.startsWith("[app-state]") && l.includes('"problem":"signin"')));

other.stop(true);
space.stop();
console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
