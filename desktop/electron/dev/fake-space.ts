/**
 * A stand-in Space for tests and screenshots: what the client and the web panel read, answered from
 * fixtures; it never talks to a real Space.
 *
 *   bun desktop/electron/dev/fake-space.ts [--port=8790] [--mode=ready|access|builtin|both|not-a-space] [--older]
 *
 * Modes (also `space.setMode()` while it runs):
 *   ready        signed in as far as the Space cares (no sign-in anywhere)
 *   access       an access layer in front of everything, as Cloudflare Access: without its cookie
 *                a page or an API call is sent (302) to the sign-in page of another origin (a
 *                second server here), whose Sign In button goes back to `<space>/_fake/authorized`,
 *                which sets the cookie on the Space's origin and goes on to the page
 *   builtin      the Space's own sign-in (SPACE_AUTH=builtin): `/api/auth/session` says signed out,
 *                the API answers 401 `{auth:"builtin"}`, `POST /api/auth/login {password:"fake"}`
 *                sets the session cookie
 *   both         the access layer in front of a Space with its own sign-in: one after the other
 *   not-a-space  `/api/space` answers, but not as an ai-space
 *
 * `--local` (`{ local: true }`): the Space runs on this computer and its app Clock on a port of its
 * own, as with the router on (docs/router.md#a-viewer-at-this-machine): a viewer here (a request
 * from loopback with no forwarding header and no bearer, `localViewer` in src/space/auth/hosts.ts) gets
 * the app's loopback address, anyone else its public one, and both get its `direct` site.
 * `--app-origin` (`{ appOrigin: true }`): one more package app, Decks, as the real Space's gateway
 * serves one (src/space/packages/gateway.ts, the owner's Web Slides): its catalogue address
 * `/_space/apps/decks` redirects (302) with a ticket to `/_space/package-session` on an origin of its
 * own (`http://decks-<label>.localhost:<port>`, a second server), which sets the app's cookie and
 * goes on to its page; there Present is a relative `target=_blank rel="noopener noreferrer"` link and
 * Elsewhere a link to another site in the tab.
 * It has the new shell, served at `/` and `/next`, and the panel before it at `/classic`, with what they
 * read (dev/fake-shell.ts). `--older` (`{ shell: false }`, `space.shell = …` while it runs): a Server from
 * before the shell, with the old panel at `/` and none of the others.
 * `--files` (`{ files: true }`): the app Files on an origin of its own, with each way a page can
 * start a download, a file on the Space's origin (`/files/<name>`), and a server as another site's
 * storage (dev/fake-files.ts).
 * `{ latency: <ms> }`: every answer waits that long, as a Space farther away than loopback.
 * `{ pace: <factor> }`: the scripted chat's pauses (below) times that factor, 1 by default; tests
 * take a fraction, the same turn written faster. A theme's
 * wallpaper (`/backdrops/<name>.html`) is served from src/web/public, as the Space serves it.
 * `/api/pets/mood` answers the mood set with `--mood=` / `mood` (`space.mood = …` while it runs):
 * idle, working, waiting, error, done or sleep, each as src/space/panel/mood.ts words it.
 * Voice input's routes (`/api/voice`, `/api/voice/transcribe`, the live socket `/api/voice/realtime`)
 * and capture (`/api/capture`) are dev/fake-voice.ts's, with their records in `voice`.
 *
 * Every request is recorded in `hits` with whether it carried the cookie, its user agent and its
 * Origin, so a test can check what the client sent.
 *
 * Its sockets, as the Space's (each refused unless `Origin` is the Space's own, as `sameOrigin` in
 * src/space/auth/caller.ts, and behind the same sign-ins as the API); each is recorded in `sockets`:
 *   /api/terminal/ws?ticket=   the terminal (a ticket from POST /api/terminal/sessions): binary comes
 *                              back as it was sent, as a shell's echo; text `close:<code>:<reason>`
 *                              closes with that code; other text comes back as `text:<it>`
 *   /api/speech/live           the panel's live dictation (docs/speech.md#live-protocol): `start` → `ready`;
 *                              binary audio is counted; `stop` → a `final` naming the bytes, `done`
 * and voice input's `/api/voice/realtime` (dev/fake-voice.ts, recorded in `voice.live`, not here).
 * Chat (`POST /api/agents/<app>/<agent>/chat`) answers as a Space's run does: server-sent events
 * with `id:` sequence numbers and the run in `X-Run-Id`, replayed and followed by
 * `/runs/<id>/events?after=`, ended by `/runs/<id>/stop`, joined by `/runs/<id>/steer`. The reply is
 * scripted by the message: "approv…" asks for an approval first (answered by
 * `/runs/<id>/approvals/<rid>`), "slow" writes for a minute, anything else a short reply.
 * The inbox keeps what `POST /api/inbox/mark` and `POST /api/inbox/read-all` set; `addThread()` brings a new unread thread.
 *
 * The shapes of a real Space where the panel's own pages are reached (desktop/electron `builtins`
 * flow): home stores its built-in tiles (`builtin:store`, `builtin:inbox`, …) and the second screen
 * `builtin:orders`; a package app (Digest) is on the Space's own origin at `/_space/apps/digest`,
 * its page linking to `/` and `/?page=…`; a widget's rows link to each built-in's `/?page=…`; and the
 * inbox has an Orders thread whose link is `/#order=7`, as src/space/orders/service.ts sends.
 */
import type { ServerWebSocket } from "bun";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import release from "../../../package.json";
import { type Screen, seedScreens } from "../../../src/web/screens.ts";
import { BUILTIN_PAGES } from "../src/shared/open.ts";
import { framed, isFrameRenewal, SHELL_PAGES, shellRoute } from "./fake-shell.ts";
import { type FakeFiles, spaceFileRoute, startFiles } from "./fake-files.ts";
import { READS } from "./fake-reads.ts";
import { newVoiceState, type VoiceState, voiceRoute, voiceSocket, type WsData } from "./fake-voice.ts";

export type FakeMode = "ready" | "access" | "builtin" | "both" | "not-a-space";

export type FakeMood = "idle" | "working" | "waiting" | "error" | "done" | "sleep";

/** `GET /api/pets/mood` for each state, as src/space/panel/mood.ts answers it. */
export function moodAnswer(state: FakeMood) {
  const base = { ok: true, counts: { running: 0, waiting: 0, failed: 0, unread: 0, feedback: 0 }, asOf: new Date().toISOString() };
  switch (state) {
    case "working":
      return { ...base, state, move: "roam", say: { en: "Writer is working", zh: "Writer 在干活" }, open: { kind: "chat", agent: "notes/writer" } };
    case "waiting":
      return { ...base, state, reason: "approval", move: "stay", say: { en: "Planner is waiting for you", zh: "Planner 在等你" }, open: { kind: "chat", agent: "ai-todo/planner" } };
    case "error":
      return { ...base, state, move: "stay", say: { en: "Bookkeeper ran into a problem", zh: "Bookkeeper 出错了" }, open: { kind: "chat", agent: "ledger/bookkeeper" } };
    case "done":
      return { ...base, state, move: "roam", say: { en: "Keeper is done", zh: "Keeper 做完了" }, open: { kind: "chat", agent: "keep/keeper" } };
    case "sleep":
      return { ...base, state, move: "stay" };
    default:
      return { ...base, state: "idle", move: "roam" };
  }
}

export type Hit = { method: string; path: string; cookie: boolean; ua: string; origin: string | null };
export type SocketHit = { path: string; cookie: boolean; ua: string; origin: string | null; protocols: string; received: number; closed?: { code: number; reason: string } };
/** The fake's own sockets (the terminal, the panel's live dictation) and voice input's live socket. */
type SocketData = { kind: "terminal" | "speech"; hit: SocketHit; audio: number } | WsData;

export type FakeSpace = {
  url: string;
  port: number;
  /** The access layer's sign-in origin. */
  accessUrl: string;
  hits: Hit[];
  /** The sockets opened, with what they carried and how they closed. */
  sockets: SocketHit[];
  /** Writes the client sent (method, path, JSON body). */
  writes: { method: string; path: string; body: unknown }[];
  mode: FakeMode;
  setMode(m: FakeMode): void;
  /** The Space has the new shell; false: a Server from before it. */
  shell: boolean;
  /** Unread threads in the inbox. */
  unread: number;
  /** With `appOrigin`: the package app Decks' own origin, the one its catalogue address redirects to. */
  appOrigin?: string;
  /** With `files`: the other site's storage the app Files links to (dev/fake-files.ts). */
  storage?: string;
  /** With `local`: the app Clock's own server (its loopback address) and its public address. */
  localApp?: { url: string; publicUrl: string };
  /** What `/api/pets/mood` answers. */
  mood: FakeMood;
  /** The speech and capture routes' state (dev/fake-voice.ts). */
  voice: VoiceState;
  /** A new unread thread at the top of the inbox (a notification's worth). */
  addThread(t: { thread: string; app: string; title?: string; text: string; url?: string; level?: string }): void;
  /** The chat runs started, by id. */
  runs: Map<string, FakeRun>;
  stop(): void;
};

/** One chat turn of the fake Space: its events so far and who follows them. */
export type FakeRun = { id: string; agent: string; message: string; sessionId: string; status: "running" | "done"; events: string[]; listeners: Set<(frame: string) => void>; waiting?: () => void; stopped?: boolean };

const PUBLIC = resolve(import.meta.dir, "..", "..", "..", "src", "web", "public");

/** The web panel's own page, built once per process into a temporary folder (as `bun build src/web/index.html`). */
let panelBuild: Promise<string> | null = null;
function webPanel(): Promise<string> {
  panelBuild ??= (async () => {
    const out = await mkdtemp(join(tmpdir(), "fake-space-web-"));
    const r = await Bun.build({ entrypoints: [resolve(import.meta.dir, "..", "..", "..", "src", "web", "index.html")], outdir: out, minify: true, throw: false });
    if (!r.success) throw new Error(`the web panel did not build: ${r.logs.map(String).join("; ")}`);
    process.on("exit", () => rmSync(out, { recursive: true, force: true }));
    return out;
  })();
  return panelBuild;
}
const ACCESS_COOKIE = "fake_access";
const SESSION_COOKIE = "fake_session";

const now = Date.now();
const iso = (ms: number) => new Date(now - ms).toISOString();

const agent = (app: string, name: string, title: string, avatar: string) => ({ id: `${app}/${name}`, app, name, title, avatar, appIcon: "", runtime: "claude", modelOptions: [] });

export const FIXTURE = {
  identity: { product: "ai-space", api: 1, version: release.version, edition: "server", name: "Studio", id: "fake-space" },
  apps: [
    { id: "notes", name: "notes", title: "Notes", description: "Quick notes and lists", icon: "📝", url: "/apps/notes/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    { id: "ledger", name: "ledger", title: "Ledger", description: "Money in and out", icon: "📒", url: "/apps/ledger/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    { id: "photos", name: "photos", title: "Photos", description: "The family album", icon: "🖼️", url: "/apps/photos/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    { id: "reader", name: "reader", title: "Reader", description: "Saved articles", icon: "📰", url: "/apps/reader/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    { id: "calendar", name: "calendar", title: "Calendar", icon: "📅", url: "/apps/calendar/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    { id: "habits", name: "habits", title: "Habits", icon: "✅", url: "/apps/habits/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    // The floating ball's default sections: Keep and Todo have agents, Design Studio has none (Space Assistant takes its work).
    { id: "keep", name: "keep", title: "Keep", icon: "📌", url: "/apps/keep/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    { id: "ai-todo", name: "ai-todo", title: "Todo", icon: "📋", url: "/apps/ai-todo/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    { id: "ai-design", name: "ai-design", title: "Design Studio", icon: "🎨", url: "/apps/ai-design/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    // A slide app that presents in windows of its own (a presenter view and an audience window that talk).
    { id: "slides", name: "slides", title: "Slides", icon: "🖥️", url: "/apps/slides/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    // An app whose page loads and shows nothing (a bare ground): its tab must say so, with Reload.
    { id: "blank", name: "blank", title: "Blank", icon: "⬜", url: "/apps/blank/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    // A package app, as the real Space lists one (Model Watch, Summarize): on the Space's own origin
    // under /_space/apps/, with no service of its own. Its page links into the panel (`/`, a
    // built-in's `/?page=…`), which must open the client's panel, never the Space's panel in a tab.
    { id: "digest", name: "digest", title: "Digest", description: "A package app", icon: "🗞️", url: "/_space/apps/digest", status: "active", manifestOnly: false, hidden: false, agents: [], widgets: [] },
  ],
  agents: [
    agent("space", "assistant", "Space Assistant", "🤖"),
    agent("notes", "writer", "Writer", "✍️"),
    agent("ledger", "bookkeeper", "Bookkeeper", "🧮"),
    agent("keep", "keeper", "Keeper", "📌"),
    agent("ai-todo", "planner", "Planner", "🗓️"),
  ],
  widgets: [
    {
      id: "notes/recent",
      app: "notes",
      name: "recent",
      title: "Recent notes",
      icon: "📝",
      link: "/apps/notes/",
      kind: "items",
      size: "medium",
      ok: true,
      items: [
        { text: "Groceries for the weekend", url: "/apps/notes/#1", time: iso(12 * 60_000) },
        { text: "Ideas for the talk", url: "/apps/notes/#2", time: iso(3 * 3600_000) },
        { text: "Books to read", url: "/apps/notes/#3", time: iso(26 * 3600_000) },
      ],
    },
    {
      id: "ledger/month",
      app: "ledger",
      name: "month",
      title: "This month",
      icon: "📒",
      link: "/apps/ledger/",
      kind: "items",
      size: "small",
      ok: true,
      items: [
        { text: "Spent ¥3,240", url: "/apps/ledger/", time: iso(3600_000) },
        { text: "Saved ¥1,800", url: "/apps/ledger/", time: iso(3600_000) },
      ],
    },
    {
      // Rows that lead into the panel: each built-in's page (`/?page=…`), as a widget's link may.
      id: "digest/today",
      app: "digest",
      name: "today",
      title: "Today",
      icon: "🗞️",
      link: "/_space/apps/digest",
      kind: "items",
      size: "medium",
      ok: true,
      items: BUILTIN_PAGES.map((b, i) => ({ text: `Go to ${b}`, url: `/?page=${b}`, time: iso((i + 1) * 600_000) })),
    },
  ],
};

/** The package app's page: links into the panel, as a page of the Space's own origin may have. */
const digestPage = () => `<!doctype html><html><head><meta charset="utf-8"><title>Digest</title><style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:24px 28px;background:#fffdf7;color:#222}a{margin-right:14px}</style></head>
<body><h1>Digest</h1><p><a id="home" href="/">Back to the Space</a><a id="settings" href="/?page=settings" target="_blank">Settings</a><a id="inbox" href="/?page=inbox">Inbox</a></p></body></html>`;

type Thread = { thread: string; app: string; level: string; title?: string; text: string; url?: string; count: number; lastAt: string; unread: boolean; done: boolean };

function inbox(unread: number, extra: Thread[] = [], marks: Map<string, { read?: boolean; done?: boolean }> = new Map()) {
  const base: Thread[] = Array.from({ length: Math.max(unread, 1) + 1 }, (_, i) => ({
    thread: `t${i}`,
    app: i % 2 ? "ledger" : "notes",
    level: "info",
    title: i % 2 ? "Ledger" : "Notes",
    text: i % 2 ? "Your monthly summary is ready" : "A note was shared with you",
    count: 1,
    lastAt: iso((i + 1) * 600_000),
    unread: i < unread,
    done: false,
  }));
  const items = [...extra, ...base]
    .map((t) => {
      const m = marks.get(t.thread);
      return { ...t, ...(m?.read !== undefined ? { unread: !m.read } : {}), ...(m?.done !== undefined ? { done: m.done } : {}) };
    })
    .filter((t) => !t.done);
  return { items, summary: { unread: items.filter((t) => t.unread).length, open: items.length } };
}

const sse = (seq: number, ev: unknown) => `id: ${seq}\ndata: ${JSON.stringify(ev)}\n\n`;

/** The scripted turn: what the fake agent "does" for a message (see the file's head). */
async function script(run: FakeRun, push: (ev: unknown) => void, pace: number): Promise<void> {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms * pace));
  const say = async (text: string, every: number) => {
    for (const word of text.split(/(?<= )/)) {
      if (run.stopped) return;
      push({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: word } } });
      await pause(every);
    }
  };
  push({ type: "system", subtype: "init", session_id: run.sessionId, model: "claude-fake" });
  await pause(150);
  const m = run.message.toLowerCase();
  if (m.includes("approv")) {
    const first = "I'll clear out the old build output first. ";
    await say(first, 40);
    push({ type: "assistant", message: { content: [{ type: "text", text: first }, { type: "tool_use", id: "tool1", name: "Bash", input: { command: "rm -rf build/" } }] } });
    push({ type: "approval_request", id: "req1", tool: "Bash", title: "rm -rf build/", detail: "Removes the build folder before a clean build." });
    await new Promise<void>((r) => (run.waiting = r));
    if (run.stopped) return;
    const rest = "Done: the build folder is gone, and the next build starts clean.";
    await say(rest, 40);
    push({ type: "assistant", message: { content: [{ type: "text", text: rest }] } });
  } else if (m.includes("slow")) {
    const text = "Here is a plan for the weekend. **Saturday:** the farmers' market in the morning, then a long walk by the river and lunch with friends. **Sunday:** a slow breakfast, tidy the flat, prepare the week's meals, and read in the evening. Keep the afternoon free for whatever comes up; nothing on this list has to happen. ".repeat(3);
    await say(text, 450);
    if (run.stopped) return;
    push({ type: "assistant", message: { content: [{ type: "text", text }] } });
  } else {
    const text = `Hello! You wrote: “${run.message.slice(0, 200)}”. How can I help next?`;
    await say(text, 30);
    push({ type: "assistant", message: { content: [{ type: "text", text }] } });
  }
  push({ type: "result", subtype: "success", session_id: run.sessionId, is_error: false });
}

/**
 * The colours of an app's page (the bar takes them, docs/electron-desktop.md#the-bar-follows-the-app):
 * Ledger declares a warm `theme-color` per scheme, Habits a dark one in both; the others declare
 * none, so the bar takes their background (Notes: a warm white, or a dark slate). Todo switches its
 * own theme 1.5 s after load with no navigation, as the real Todo's light/dark button does
 * (`data-theme` on `<html>`, its background a CSS variable with a short fade): the bar must follow.
 */
const APP_LOOKS: Record<string, { meta: string; css: string; script?: string }> = {
  Ledger: {
    meta: `<meta name="theme-color" content="#f6ead8" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#2b2118" media="(prefers-color-scheme: dark)">`,
    css: `body{background:#fbf5ec}header{background:#f6ead8;border-color:#e9dcc6}@media (prefers-color-scheme:dark){body{background:#211a14}header{background:#2b2118;border-color:#3a2e22}}`,
  },
  Habits: {
    meta: `<meta name="theme-color" content="#1f3a5f">`,
    css: `body{background:#f3f6fa}header{background:#1f3a5f;color:#fff;border-color:#1f3a5f}@media (prefers-color-scheme:dark){body{background:#141c27}}`,
  },
  Todo: {
    meta: "",
    css: `:root{--canvas:#fbfaf7;--ink:#222;--line:#eee}:root[data-theme=dark]{--canvas:#17181c;--ink:#eee;--line:#2c2e35}body{background:var(--canvas);color:var(--ink);transition:background-color .4s,color .4s}header{border-color:var(--line)}`,
    script: `<script>setTimeout(() => document.documentElement.setAttribute("data-theme", "dark"), 1500)</script>`,
  },
};

const appPage = (title: string, url: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${APP_LOOKS[title]?.meta ?? ""}
<style>body{font:15px/1.5 -apple-system,system-ui,sans-serif;margin:0;background:#fffdf7;color:#222}header{padding:18px 28px;border-bottom:1px solid #eee;font-weight:600;font-size:18px}main{padding:24px 28px}li{margin:6px 0}a{color:#6b4fd8}@media (prefers-color-scheme:dark){body{background:#1d1f27;color:#eee}header{border-color:#333}}${APP_LOOKS[title]?.css ?? ""}</style></head>
<body><header>${title}</header><main><p>An app of the fake Space, at <code>${url}</code>.</p>
<ul><li>Groceries for the weekend</li><li>Ideas for the talk</li><li>Books to read</li></ul>
<p><a href="page2">A page of the same app</a> · <a href="https://example.com/">A link to another site</a></p></main>${APP_LOOKS[title]?.script ?? ""}</body></html>`;

/**
 * The slide app's pages: the deck (Present opens the presenter view in a new window of the same
 * origin, keeping its opener (`rel=opener`; a bare target=_blank has none, as in any browser)); a link to another site; a fullscreen button), the presenter view (Audience opens the
 * audience window by name and they exchange a message: `window.__exchange`) and the audience window.
 */
const slidesPage = (sub: string) => {
  const head = (t: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${t}</title><style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:24px 28px;background:#fffdf7;color:#222}a,button{font:inherit;margin-right:12px}</style></head><body>`;
  if (sub === "present")
    return `${head("Slides · presenter")}<h1>Presenter view</h1><p>Opened by: <b id="by"></b></p><button id="audience">Audience</button><p id="log"></p>
<script>
document.getElementById("by").textContent = window.opener ? "the deck" : "nobody";
window.__exchange = new Promise((done) => {
  window.addEventListener("message", (e) => { if (String(e.data).startsWith("pong:")) { document.getElementById("log").textContent = e.data; done(e.data); } });
});
document.getElementById("audience").onclick = () => {
  const w = window.open("audience", "audience", "width=800,height=500");
  const ping = setInterval(() => { try { w.postMessage("ping", location.origin); } catch {} }, 200);
  window.__exchange.then(() => clearInterval(ping));
};
</script></body></html>`;
  if (sub === "audience")
    return `${head("Slides · audience")}<h1>Audience</h1><p id="got"></p>
<script>window.addEventListener("message", (e) => { if (e.data === "ping" && e.origin === location.origin) { document.getElementById("got").textContent = "ping from " + (e.source === window.opener ? "the presenter" : "?"); e.source.postMessage("pong:" + (window.opener ? "opener" : "none"), e.origin); } });</script></body></html>`;
  return `${head("Slides")}<h1>A deck</h1><p><a id="present" href="present" target="_blank" rel="opener">Present</a><a id="ext" href="https://example.com/slides" target="_blank">Another site</a><button id="fs" onclick="document.documentElement.requestFullscreen()">Fullscreen</button></p></body></html>`;
};

/** The package app Decks on its own origin (`appOrigin`): the gateway's ticket page, the deck with Present, the presenter view. */
const decksPage = (path: string, space: string) => {
  const head = (t: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${t}</title><style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:24px 28px;background:#f6f8ff;color:#222}a{margin-right:14px}</style></head><body>`;
  if (path.startsWith("/present/")) return `${head("Decks · presenting")}<h1 id="presenting">Presenting</h1><p>Opener: <b id="by"></b></p><script>document.getElementById("by").textContent = window.opener ? "the deck" : "none";</script></body></html>`;
  return `${head("Decks")}<h1>A deck on its own origin</h1><p><a class="btn" id="present" href="present/d1/" target="_blank" rel="noopener noreferrer">Present</a><a id="away" href="https://example.com/decks">Elsewhere</a><a id="handout" href="${space}/files/handout.pdf" target="_blank">Handout</a></p></body></html>`;
};

const parseCookies = (h: string | null) => Object.fromEntries((h ?? "").split(/;\s*/).filter(Boolean).map((p) => [p.split("=")[0]!, p.slice(p.indexOf("=") + 1)]));

const FORWARDED = ["x-forwarded-for", "forwarded", "cf-connecting-ip", "x-real-ip"];

export function startFakeSpace(o: { port?: number; mode?: FakeMode; unread?: number; local?: boolean; mood?: FakeMood; appOrigin?: boolean; files?: boolean; latency?: number; pace?: number; shell?: boolean; /** Apps of other machines (dev/fake-elsewhere.ts). */ more?: Record<string, unknown>[] } = {}): FakeSpace {
  const files: FakeFiles | undefined = o.files ? startFiles(() => spaceUrl) : undefined;
  const filesApp = files && { id: "files", name: "files", title: "Files", description: "Each way to download a file", icon: "🗂️", url: files.url, status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] };
  // The package app Decks' own origin (`appOrigin`): a ticket from the Space's entry becomes its cookie.
  const decksTickets = new Set<string>();
  const decks = o.appOrigin
    ? Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) => {
          const u = new URL(req.url);
          const html = (body: string, headers: Record<string, string> = {}) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });
          if (u.pathname === "/_space/package-session") {
            const t = u.searchParams.get("ticket") ?? "";
            if (!decksTickets.delete(t)) return new Response("Invalid or expired application ticket", { status: 403 });
            return html(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"><title>Opening application</title>`, { "set-cookie": "fake_app_session=1; HttpOnly; SameSite=Strict; Path=/" });
          }
          // A frame of the shell: the page at once, without a cookie, which a frame on another site keeps only partitioned.
          if (u.searchParams.has("framed")) return html(framed(decksPage(u.pathname, spaceUrl)));
          if (!parseCookies(req.headers.get("cookie")).fake_app_session) return new Response("Open this application from Space", { status: 401 });
          return html(decksPage(u.pathname, spaceUrl));
        },
      })
    : undefined;
  const decksOrigin = decks && `http://decks-0a1b2c3d4e5f6071.localhost:${decks.port}`;
  const decksApp = decks && { id: "decks", name: "decks", title: "Decks", description: "A package app on its own origin", icon: "🎞️", url: "/_space/apps/decks", status: "active", manifestOnly: false, hidden: false, agents: [], widgets: [] };
  const clock = o.local
    ? Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) => new Response(appPage("Clock", new URL(req.url).pathname), { headers: { "content-type": "text/html; charset=utf-8" } }),
      })
    : undefined;
  const clockPublic = "https://clock.space.example.invalid/";
  const clockApp = clock && { id: "clock", name: "clock", title: "Clock", description: "The time, on this computer", icon: "⏰", status: "active", manifestOnly: false, hidden: false, service: { port: clock.port, health: "ok" }, agents: [], widgets: [], direct: { url: "https://clock.lan.example.invalid:8443/", space: FIXTURE.identity.id } };
  const hits: Hit[] = [];
  const sockets: SocketHit[] = [];
  let ticket = 0;
  const tickets = new Set<string>();
  const writes: FakeSpace["writes"] = [];
  // The panel's screens: home as the panel seeds it, and a second screen, so the client's screens
  // (the bar's dots, a swipe, Next Page) have somewhere to go. A PUT keeps what the panel stores.
  // As the owner's real Space stores them: home with the apps, five built-ins (`builtin:store`, …),
  // the agents and widgets; Orders and a package app on the second screen.
  const seeded = seedScreens(
    FIXTURE.apps.map((a) => a.id),
    FIXTURE.agents.map((a) => a.id),
    FIXTURE.widgets.map((w) => w.id),
  );
  let screens: Screen[] = [
    { ...seeded[0]!, items: [...seeded[0]!.items.filter((k) => k !== "builtin:orders"), "widget:digest/today"] },
    { id: "desk", name: "", items: ["app:ai-design", "app:ledger", "builtin:orders", "app:digest", "widget:ledger/month"] },
  ];
  const state = { mode: o.mode ?? "ready", unread: o.unread ?? 3, mood: o.mood ?? ("idle" as FakeMood), shell: o.shell ?? true };
  // The real inbox's Orders thread: its link is the panel's `/#order=<id>` (src/space/orders/service.ts).
  const extra: Thread[] = [{ thread: "orders:3", app: "space", level: "warn", title: "Waiting for you: Tidy the build", text: "The Director asks which folder to keep.", url: "/#order=7", count: 1, lastAt: iso(5 * 60_000), unread: false, done: false }];
  const marks = new Map<string, { read?: boolean; done?: boolean }>();
  const runs = new Map<string, FakeRun>();
  let runSerial = 0;
  /** The events of a run after `after`, then the live ones, as an event stream that ends with the run. */
  const follow = (run: FakeRun, after: number) => {
    let listener: ((frame: string) => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        const enc = new TextEncoder();
        run.events.slice(after).forEach((f) => c.enqueue(enc.encode(f)));
        if (run.status === "done") return c.close();
        listener = (frame) => {
          try {
            if (frame) c.enqueue(enc.encode(frame));
            else c.close();
          } catch {}
        };
        run.listeners.add(listener);
      },
      cancel() {
        if (listener) run.listeners.delete(listener);
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-run-id": run.id } });
  };
  const startRun = (agentId: string, message: string, sessionId?: string) => {
    const run: FakeRun = { id: `run-${++runSerial}`, agent: agentId, message, sessionId: sessionId || `sess-${runSerial}`, status: "running", events: [], listeners: new Set() };
    runs.set(run.id, run);
    const push = (ev: unknown) => {
      if (run.status === "done") return;
      const frame = sse(run.events.length + 1, ev);
      run.events.push(frame);
      for (const l of run.listeners) l(frame);
    };
    const end = () => {
      if (run.status === "done") return;
      push({ type: "done" });
      run.status = "done";
      for (const l of run.listeners) l("");
      run.listeners.clear();
    };
    (run as FakeRun & { push: typeof push; end: typeof end }).push = push;
    (run as FakeRun & { push: typeof push; end: typeof end }).end = end;
    void script(run, push, o.pace ?? 1).finally(() => !run.stopped && end());
    return run;
  };
  type Live = FakeRun & { push: (ev: unknown) => void; end: () => void };
  let spaceUrl = "";
  const voice = newVoiceState();

  const access = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      const back = u.searchParams.get("return") ?? `${spaceUrl}/`;
      const go = `${spaceUrl}/_fake/authorized?next=${encodeURIComponent(new URL(back).pathname)}`;
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title><style>body{font:15px system-ui;display:grid;place-items:center;height:100vh;margin:0;background:#f3f4f8}form{background:#fff;padding:32px 40px;border-radius:14px;box-shadow:0 8px 30px #0001;text-align:center}a{display:inline-block;margin-top:16px;padding:10px 26px;border-radius:999px;background:#111;color:#fff;text-decoration:none}</style></head><body><form><h2>Access layer</h2><p>Sign in to reach the Space.</p><a id="signin" href="${go}">Sign In</a></form></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    },
  });

  const realtime = voiceSocket(voice);
  // One handler for every socket, by the kind its upgrade put in `ws.data`.
  const server = Bun.serve<SocketData, never>({
    port: o.port ?? 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    websocket: {
      open(ws) {
        if (ws.data.kind !== "realtime") sockets.push(ws.data.hit);
      },
      message(ws, m) {
        const d = ws.data;
        if (d.kind === "realtime") return realtime.message(ws as ServerWebSocket<WsData>, m);
        d.hit.received++;
        if (d.kind === "terminal") {
          if (typeof m !== "string") return void ws.send(m);
          const c = /^close:(\d+):(.*)$/.exec(m);
          if (c) return ws.close(Number(c[1]), c[2]);
          if (m.startsWith("{")) return;
          return void ws.send(`text:${m}`);
        }
        if (typeof m !== "string") {
          d.audio += m.byteLength;
          return;
        }
        const e = (() => {
          try {
            return JSON.parse(m) as { type?: string };
          } catch {
            return {};
          }
        })();
        if (e.type === "start") ws.send(JSON.stringify({ type: "ready" }));
        else if (e.type === "stop") {
          ws.send(JSON.stringify({ type: "final", segment_id: 0, text: `Heard ${d.audio} bytes from the desktop` }));
          ws.send(JSON.stringify({ type: "done" }));
          ws.close(1000, "done");
        }
      },
      close(ws, code, reason) {
        if (ws.data.kind !== "realtime") ws.data.hit.closed = { code, reason };
      },
    },
    async fetch(req, srv) {
      const u = new URL(req.url);
      const path = u.pathname;
      const cookies = parseCookies(req.headers.get("cookie"));
      hits.push({ method: req.method, path: path + u.search, cookie: !!(cookies[ACCESS_COOKIE] || cookies[SESSION_COOKIE]), ua: req.headers.get("user-agent") ?? "", origin: req.headers.get("origin") });
      const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers });
      // A Space farther away than this one (`latency`): every answer waits that long.
      if (o.latency) await Bun.sleep(o.latency);
      if (req.method !== "GET" && req.method !== "HEAD") {
        let body: unknown = null;
        try {
          body = await req.clone().json();
        } catch {}
        writes.push({ method: req.method, path, body });
      }

      if (path === "/_fake/authorized") {
        const next = u.searchParams.get("next") ?? "/";
        return new Response(null, { status: 302, headers: { location: next.startsWith("/") ? next : "/", "set-cookie": `${ACCESS_COOKIE}=ok; Path=/; HttpOnly; SameSite=Lax` } });
      }
      if ((state.mode === "access" || state.mode === "both") && cookies[ACCESS_COOKIE] !== "ok") {
        return new Response(null, { status: 302, headers: { location: `${access.url.origin}/login?return=${encodeURIComponent(spaceUrl + path)}` } });
      }
      if (path === "/api/space") return state.mode === "not-a-space" ? json({ hello: "world" }) : json(FIXTURE.identity);

      const builtin = state.mode === "builtin" || state.mode === "both";
      const builtinOut = builtin && cookies[SESSION_COOKIE] !== "ok";
      if (path === "/api/auth/session") return json(builtin ? { mode: "builtin", signedIn: !builtinOut, initialized: true } : { mode: "external" });
      if (path === "/api/auth/login" && req.method === "POST") {
        const w = writes[writes.length - 1]?.body as { password?: string } | null;
        if (w?.password !== "fake") return json({ error: "wrong password" }, 401);
        return json({ ok: true }, 200, { "set-cookie": `${SESSION_COOKIE}=ok; Path=/; HttpOnly; SameSite=Lax` });
      }
      if (builtinOut && path.startsWith("/api/")) return json({ error: "sign in required", auth: "builtin" }, 401);
      // Settings › Account's sessions (src/web/Auth.tsx), as the owner's Space lists them.
      if (path === "/api/auth/sessions" && builtin) return json({ sessions: [{ id: 1, createdAt: iso(86_400_000), lastSeenAt: iso(60_000), userAgent: "AISpaceDesktop (this client)", current: true }, { id: 2, createdAt: iso(172_800_000), lastSeenAt: iso(3_600_000), userAgent: "Safari on iPhone", current: false }] });
      const spoken = await voiceRoute(req, srv, voice, spaceUrl, !!(cookies[ACCESS_COOKIE] || cookies[SESSION_COOKIE]));
      if (spoken === "upgraded") return undefined;
      if (spoken) return spoken;

      const pub = /^\/([a-z-]+\.(?:svg|png|webp|webmanifest))$/.exec(path);
      if (pub) {
        const f = Bun.file(join(PUBLIC, pub[1]!));
        if (await f.exists()) return new Response(f);
      }
      const read = req.method === "GET" && READS.get(path);
      if (read) return json({ ok: true, ...read });
      const own = shellRoute(req, path, state.shell);
      if (own) return own;
      switch (path) {
        case "/api/panel/layout": {
          const put = req.method === "PUT" ? (writes[writes.length - 1]?.body as { screens?: unknown } | null) : null;
          if (put && Array.isArray(put.screens)) screens = put.screens as Screen[];
          return json({ ok: true, layout: { order: { apps: [], agents: [], widgets: [] }, hidden: [], sizes: {}, hiddenWidgets: [], screens, frames: {}, widgetAlign: "start" } });
        }
        case "/api/apps": {
          const apps: unknown[] = [...FIXTURE.apps, ...(decksApp ? [decksApp] : []), ...(filesApp ? [filesApp] : []), ...(o.more ?? [])];
          if (!clockApp) return json({ ok: true, apps });
          const here = !FORWARDED.some((h) => req.headers.has(h)) && !req.headers.has("authorization");
          return json({ ok: true, apps: [...apps, { ...clockApp, url: here ? `http://127.0.0.1:${clock!.port}/` : clockPublic }] });
        }
        case "/api/agents":
          return json({ ok: true, agents: FIXTURE.agents });
        case "/api/widgets":
          return json({ ok: true, widgets: FIXTURE.widgets, hidden: [] });
        case "/api/inbox":
          return json({ ok: true, ...inbox(state.unread, extra, marks) });
        case "/api/inbox/mark": {
          const b = writes[writes.length - 1]?.body as { threads?: unknown; read?: unknown; done?: unknown } | null;
          if (req.method !== "POST" || !b || !Array.isArray(b.threads) || !b.threads.length || (b.read === undefined && b.done === undefined)) return json({ ok: false, error: "set read or done" }, 400);
          for (const t of b.threads as string[]) marks.set(t, { ...marks.get(t), ...(typeof b.read === "boolean" ? { read: b.read } : {}), ...(typeof b.done === "boolean" ? { done: b.done } : {}) });
          return json({ ok: true, changed: b.threads.length, summary: inbox(state.unread, extra, marks).summary });
        }
        case "/api/inbox/read-all": {
          if (req.method !== "POST") return json({ ok: false, error: "POST" }, 405);
          for (const t of inbox(state.unread, extra, marks).items) marks.set(t.thread, { ...marks.get(t.thread), read: true });
          return json({ ok: true, summary: inbox(state.unread, extra, marks).summary });
        }
        case "/api/agents/runs":
          return json({ ok: true, runs: [{ id: "r1", agent: "notes/writer", status: "running", message: "Tidy up last week's meeting notes", sessionId: "sess-r1", sid: "sess-r1", trigger: "chat" }] });
        case "/api/team":
          return json({ ok: true, members: [], options: [], permissions: ["ask", "edit", "full"], agents: [] });
        case "/api/orders":
          return json({ ok: true, topics: [], groups: [], sorting: 0, settings: { topicDays: 3, notify: "default" }, channels: [], full: false });
        case "/api/orders/7":
          return json({ ok: true, order: null, topic: null });
        case "/api/develop":
          return json({ ok: true, projects: [], sessions: [] });
        case "/api/develop/summary":
          return json({ ok: true, summary: { running: 0, needsYou: 0, failed: 0, changed: 0 } });
        case "/api/peers":
          return json({ ok: true, peers: [] });
        case "/api/router":
          return json({ ok: true, enabled: false });
        case "/api/app-catalog/updates":
          return json({ ok: true, count: 0 });
        case "/api/usage":
          return json({ ok: true, usage: [] });
        // The real routes' shapes (a bare {ok:true} breaks the panel: `v.apps.some`, `found.filter`).
        case "/api/app-catalog":
          return json({ ok: true, sources: [], apps: [], trusted: [], git: false });
        case "/api/shortcuts/runs":
          return json({ ok: true, runs: [] });
        case "/api/pets/mood":
          return json(moodAnswer(state.mood));
        case "/api/terminal":
          return json({ ok: true, enabled: true, shell: "/bin/zsh", passphrase: false, idleMs: 1_800_000, maxSessions: 4, active: 0, machines: [{ name: "Studio", enabled: true, health: "ok" }], sessions: [], recent: [] });
      }
      if (path === "/api/shortcuts/interpret" && req.method === "POST") return json({ ok: true, interpretation: null });
      if (path === "/api/shortcuts/resolve" && req.method === "POST") return json({ ok: true, intents: [], agentIntents: [], ambiguous: false });
      if (path === "/api/terminal/sessions" && req.method === "POST") {
        const t = `fake-ticket-${++ticket}`;
        tickets.add(t);
        return json({ ok: true, id: `s${ticket}`, ticket: t });
      }
      if (path === "/api/terminal/ws" || path === "/api/speech/live") {
        // The Space's own rule: a socket comes from the panel's own origin.
        const from = req.headers.get("origin");
        if (from !== null && (() => { try { return new URL(from).host; } catch { return ""; } })() !== req.headers.get("host")) return json({ ok: false, error: "cross-origin request refused" }, 403);
        const kind = path === "/api/terminal/ws" ? "terminal" : "speech";
        if (kind === "terminal" && !tickets.delete(u.searchParams.get("ticket") ?? "")) return json({ ok: false, error: "ticket is unknown, used or expired" }, 401);
        const hit: SocketHit = { path: path + u.search, cookie: !!(cookies[ACCESS_COOKIE] || cookies[SESSION_COOKIE]), ua: req.headers.get("user-agent") ?? "", origin: from, protocols: req.headers.get("sec-websocket-protocol") ?? "", received: 0 };
        if (srv.upgrade(req, { data: { kind, hit, audio: 0 } })) return undefined;
        return json({ ok: false, error: "expected a websocket upgrade" }, 426);
      }
      // The agents' chat routes (src/space/agents/api.ts), on this Space only.
      const ag = /^\/api\/agents\/([a-z0-9-]+)\/([a-z0-9-]+)\/(chat|sessions|runs|watch)(?:\/([^/]+))?(?:\/(events|stop|steer|approvals))?(?:\/([^/]+))?$/.exec(path);
      if (ag) {
        const agentId = `${ag[1]}/${ag[2]}`;
        const [, , , what, id, sub] = ag;
        if (what === "watch") return new Response(": quiet\n\n", { headers: { "content-type": "text/event-stream" } });
        if (what === "chat" && req.method === "POST") {
          const b = writes[writes.length - 1]?.body as { message?: unknown; sessionId?: unknown } | null;
          const message = typeof b?.message === "string" ? b.message : "";
          if (!message.trim()) return json({ ok: false, error: "message required" }, 400);
          return follow(startRun(agentId, message, typeof b?.sessionId === "string" ? b.sessionId : undefined), 0);
        }
        // notes/writer's running turn (`/api/agents/runs`, r1) is its conversation sess-r1.
        const running = agentId === "notes/writer" ? [{ sid: "sess-r1", title: "Tidy up last week's meeting notes", ts: now }] : [];
        if (what === "sessions") return id ? json({ ok: true, messages: id === "sess-r1" ? [{ role: "user", text: "Tidy up last week's meeting notes" }] : [] }) : json({ ok: true, sessions: [...running, ...[...runs.values()].filter((r) => r.agent === agentId).map((r) => ({ sid: r.sessionId, title: r.message.slice(0, 60), ts: now }))] });
        if (what === "runs" && !id) return json({ ok: true, runs: [] });
        const run = id ? (runs.get(id) as Live | undefined) : undefined;
        // The turn the live state lists as running (notes/writer): it goes on for as long as it is followed.
        if (what === "runs" && id === "r1" && sub === "events") {
          const body = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode(": working\n\n")) });
          return new Response(body, { headers: { "content-type": "text/event-stream", "x-run-id": "r1" } });
        }
        if (!run) return json({ ok: false, error: "no such run" }, 404);
        if (sub === "events") return follow(run, Number(u.searchParams.get("after") ?? 0) || 0);
        if (sub === "stop" && req.method === "POST") {
          run.stopped = true;
          run.waiting?.();
          run.push({ type: "error", status: "stopped", error: "stopped" });
          run.end();
          return json({ ok: true });
        }
        if (sub === "steer" && req.method === "POST") {
          const b = writes[writes.length - 1]?.body as { message?: unknown } | null;
          if (run.status === "done") return json({ ok: false, error: "the turn has ended" }, 409);
          run.push({ type: "steer", text: typeof b?.message === "string" ? b.message : "" });
          return json({ ok: true });
        }
        if (sub === "approvals" && req.method === "POST") {
          const b = writes[writes.length - 1]?.body as { decision?: unknown } | null;
          const decision = b?.decision === "allow" ? "allow" : "deny";
          run.push({ type: "approval_resolved", id: ag[6], decision });
          if (decision === "deny") {
            run.stopped = true;
            run.push({ type: "assistant", message: { content: [{ type: "text", text: "All right, I left the build folder as it is." }] } });
            run.end();
          }
          run.waiting?.();
          return json({ ok: true });
        }
        return json({ ok: false, error: "not found" }, 404);
      }
      if (decksOrigin && (path === "/_space/apps/decks" || path.startsWith("/_space/apps/decks/"))) {
        if (u.searchParams.has("frame")) return isFrameRenewal(u) ? new Response(null, { status: 204 }) : new Response(null, { status: 302, headers: { location: `${decksOrigin}/?framed=1` } });
        const t = `ticket-${++ticket}`;
        decksTickets.add(t);
        return new Response(null, { status: 302, headers: { location: `${decksOrigin}/_space/package-session?ticket=${t}` } });
      }
      if (path === "/_space/apps/digest" || path.startsWith("/_space/apps/digest/")) return new Response(digestPage(), { headers: { "content-type": "text/html; charset=utf-8" } });
      const file = files && spaceFileRoute(path);
      if (file) return file;
      const app = /^\/apps\/([a-z-]+)\/(.*)$/.exec(path);
      if (app) {
        const a = FIXTURE.apps.find((x) => x.name === app[1]);
        if (a?.name === "slides") return new Response(slidesPage(app[2] ?? ""), { headers: { "content-type": "text/html; charset=utf-8" } });
        if (a?.name === "blank") return new Response(`<!doctype html><html><head><meta charset="utf-8"><title>Blank</title></head><body style="margin:0;background:#ece8ff"></body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
        if (a) return new Response(appPage(app[2] === "page2" ? `${a.title} · page 2` : a.title, path), { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      // The Space's own panel page, as a real Space serves it (src/web/index.html, built): the access
      // layer's sign-in view loads it, and the builtins flow checks that no tab ever does.
      if (path === "/" || path === "/index.html" || SHELL_PAGES.has(path)) return new Response(Bun.file(join(await webPanel(), "index.html")), { headers: { "content-type": "text/html; charset=utf-8" } });
      const built = /^\/([a-z0-9-]+\.(?:js|css|svg|png|webmanifest))$/.exec(path);
      if (built && /^(chunk|favicon|apple|manifest)-/.test(built[1]!)) {
        const f = Bun.file(join(await webPanel(), built[1]!));
        if (await f.exists()) return new Response(f);
      }
      // A theme's wallpaper (src/web/theme.ts `backdrop`), as the Space serves src/web/public.
      const art = /^\/backdrops\/([a-z]+)\.html$/.exec(path);
      if (art) {
        const f = Bun.file(resolve(import.meta.dir, "../../../src/web/public/backdrops", `${art[1]}.html`));
        if (await f.exists()) return new Response(f, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (path.endsWith("/watch") || path.endsWith("/stream")) return new Response(": quiet\n\n", { headers: { "content-type": "text/event-stream" } });
      if (path.startsWith("/api/")) {
        // FAKE_LOG_FALLBACK=1 names the routes answered with a bare {ok:true}, to find what the fake lacks.
        if (process.env.FAKE_LOG_FALLBACK) console.error(`[fake] no fixture: ${req.method} ${path}`);
        return json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    },
  });
  spaceUrl = `http://127.0.0.1:${server.port}`;
  return {
    url: spaceUrl,
    port: server.port!,
    accessUrl: access.url.origin,
    hits,
    sockets,
    writes,
    get mode() {
      return state.mode;
    },
    setMode(m) {
      state.mode = m;
    },
    get shell() {
      return state.shell;
    },
    set shell(on: boolean) {
      state.shell = on;
    },
    get unread() {
      return state.unread;
    },
    set unread(n: number) {
      state.unread = n;
    },
    get mood() {
      return state.mood;
    },
    set mood(m: FakeMood) {
      state.mood = m;
    },
    ...(decksOrigin ? { appOrigin: decksOrigin } : {}),
    ...(files ? { storage: files.storage } : {}),
    ...(clock ? { localApp: { url: `http://127.0.0.1:${clock.port}/`, publicUrl: clockPublic } } : {}),
    voice,
    addThread(t) {
      extra.unshift({ level: "info", count: 1, done: false, unread: true, lastAt: new Date().toISOString(), ...t });
    },
    runs,
    stop() {
      clock?.stop(true);
      decks?.stop(true);
      files?.stop();
      server.stop(true);
      access.stop(true);
    },
  };
}

if (import.meta.main) {
  const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
  const s = startFakeSpace({ port: Number(arg("port") ?? 8790), mode: (arg("mode") as FakeMode | undefined) ?? "ready", local: process.argv.includes("--local"), appOrigin: process.argv.includes("--app-origin"), files: process.argv.includes("--files"), shell: !process.argv.includes("--older"), mood: (arg("mood") as FakeMood | undefined) ?? "idle" });
  console.log(`fake Space at ${s.url} (mode ${s.mode}; access layer at ${s.accessUrl})`);
}
