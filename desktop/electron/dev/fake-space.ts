/**
 * A stand-in Space for tests and screenshots: what the client and the web panel read, answered from
 * fixtures; it never talks to a real Space.
 *
 *   bun desktop/electron/dev/fake-space.ts [--port=8790] [--mode=ready|access|builtin|not-a-space]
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
 *   not-a-space  `/api/space` answers, but not as an ai-space
 *
 * Every request is recorded in `hits` with whether it carried the cookie, its user agent and its
 * Origin, so a test can check what the client sent.
 *
 * Chat (`POST /api/agents/<app>/<agent>/chat`) answers as a Space's run does: server-sent events
 * with `id:` sequence numbers and the run in `X-Run-Id`, replayed and followed by
 * `/runs/<id>/events?after=`, ended by `/runs/<id>/stop`, joined by `/runs/<id>/steer`. The reply is
 * scripted by the message: "approv…" asks for an approval first (answered by
 * `/runs/<id>/approvals/<rid>`), "slow" writes for a minute, anything else a short reply.
 * The inbox keeps what `POST /api/inbox/mark` sets; `addThread()` brings a new unread thread.
 */
import { join, resolve } from "node:path";

export type FakeMode = "ready" | "access" | "builtin" | "not-a-space";

export type Hit = { method: string; path: string; cookie: boolean; ua: string; origin: string | null };

export type FakeSpace = {
  url: string;
  port: number;
  /** The access layer's sign-in origin. */
  accessUrl: string;
  hits: Hit[];
  /** Writes the client sent (method, path, JSON body). */
  writes: { method: string; path: string; body: unknown }[];
  mode: FakeMode;
  setMode(m: FakeMode): void;
  /** Unread threads in the inbox. */
  unread: number;
  /** A new unread thread at the top of the inbox (a notification's worth). */
  addThread(t: { thread: string; app: string; title?: string; text: string; url?: string; level?: string }): void;
  /** The chat runs started, by id. */
  runs: Map<string, FakeRun>;
  stop(): void;
};

/** One chat turn of the fake Space: its events so far and who follows them. */
export type FakeRun = { id: string; agent: string; message: string; sessionId: string; status: "running" | "done"; events: string[]; listeners: Set<(frame: string) => void>; waiting?: () => void; stopped?: boolean };

const PUBLIC = resolve(import.meta.dir, "..", "..", "..", "src", "web", "public");
const ACCESS_COOKIE = "fake_access";
const SESSION_COOKIE = "fake_session";

const now = Date.now();
const iso = (ms: number) => new Date(now - ms).toISOString();

const agent = (app: string, name: string, title: string, avatar: string) => ({ id: `${app}/${name}`, app, name, title, avatar, appIcon: "", runtime: "claude", modelOptions: [] });

export const FIXTURE = {
  identity: { product: "ai-space", api: 1, version: "0.3.9", edition: "server", name: "Studio", id: "fake-space" },
  apps: [
    { id: "notes", name: "notes", title: "Notes", description: "Quick notes and lists", icon: "📝", url: "/apps/notes/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    { id: "ledger", name: "ledger", title: "Ledger", description: "Money in and out", icon: "📒", url: "/apps/ledger/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    { id: "photos", name: "photos", title: "Photos", description: "The family album", icon: "🖼️", url: "/apps/photos/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    { id: "reader", name: "reader", title: "Reader", description: "Saved articles", icon: "📰", url: "/apps/reader/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    { id: "calendar", name: "calendar", title: "Calendar", icon: "📅", url: "/apps/calendar/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
    { id: "habits", name: "habits", title: "Habits", icon: "✅", url: "/apps/habits/", status: "active", manifestOnly: false, hidden: false, service: { port: 0, health: "ok" }, agents: [], widgets: [] },
  ],
  agents: [agent("space", "assistant", "Space Assistant", "🤖"), agent("notes", "writer", "Writer", "✍️"), agent("ledger", "bookkeeper", "Bookkeeper", "🧮")],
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
  ],
};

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
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The scripted turn: what the fake agent "does" for a message (see the file's head). */
async function script(run: FakeRun, push: (ev: unknown) => void): Promise<void> {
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

const appPage = (title: string, url: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:15px/1.5 -apple-system,system-ui,sans-serif;margin:0;background:#fffdf7;color:#222}header{padding:18px 28px;border-bottom:1px solid #eee;font-weight:600;font-size:18px}main{padding:24px 28px}li{margin:6px 0}a{color:#6b4fd8}@media (prefers-color-scheme:dark){body{background:#1d1f27;color:#eee}header{border-color:#333}}</style></head>
<body><header>${title}</header><main><p>An app of the fake Space, at <code>${url}</code>.</p>
<ul><li>Groceries for the weekend</li><li>Ideas for the talk</li><li>Books to read</li></ul>
<p><a href="page2">A page of the same app</a> · <a href="https://example.com/">A link to another site</a></p></main></body></html>`;

const parseCookies = (h: string | null) => Object.fromEntries((h ?? "").split(/;\s*/).filter(Boolean).map((p) => [p.split("=")[0]!, p.slice(p.indexOf("=") + 1)]));

export function startFakeSpace(o: { port?: number; mode?: FakeMode; unread?: number } = {}): FakeSpace {
  const hits: Hit[] = [];
  const writes: FakeSpace["writes"] = [];
  const state = { mode: o.mode ?? "ready", unread: o.unread ?? 3 };
  const extra: Thread[] = [];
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
    void script(run, push).finally(() => !run.stopped && end());
    return run;
  };
  type Live = FakeRun & { push: (ev: unknown) => void; end: () => void };
  let spaceUrl = "";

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

  const server = Bun.serve({
    port: o.port ?? 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const path = u.pathname;
      const cookies = parseCookies(req.headers.get("cookie"));
      hits.push({ method: req.method, path: path + u.search, cookie: !!(cookies[ACCESS_COOKIE] || cookies[SESSION_COOKIE]), ua: req.headers.get("user-agent") ?? "", origin: req.headers.get("origin") });
      const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers });
      if (req.method !== "GET" && req.method !== "HEAD") {
        let body: unknown = null;
        try {
          body = await req.json();
        } catch {}
        writes.push({ method: req.method, path, body });
      }

      if (path === "/_fake/authorized") {
        const next = u.searchParams.get("next") ?? "/";
        return new Response(null, { status: 302, headers: { location: next.startsWith("/") ? next : "/", "set-cookie": `${ACCESS_COOKIE}=ok; Path=/; HttpOnly; SameSite=Lax` } });
      }
      if (state.mode === "access" && cookies[ACCESS_COOKIE] !== "ok") {
        return new Response(null, { status: 302, headers: { location: `${access.url.origin}/login?return=${encodeURIComponent(spaceUrl + path)}` } });
      }
      if (path === "/api/space") return state.mode === "not-a-space" ? json({ hello: "world" }) : json(FIXTURE.identity);

      const builtinOut = state.mode === "builtin" && cookies[SESSION_COOKIE] !== "ok";
      if (path === "/api/auth/session") return json(state.mode === "builtin" ? { mode: "builtin", signedIn: !builtinOut, initialized: true } : { mode: "external" });
      if (path === "/api/auth/login" && req.method === "POST") {
        const w = writes[writes.length - 1]?.body as { password?: string } | null;
        if (w?.password !== "fake") return json({ error: "wrong password" }, 401);
        return json({ ok: true }, 200, { "set-cookie": `${SESSION_COOKIE}=ok; Path=/; HttpOnly; SameSite=Lax` });
      }
      if (builtinOut && path.startsWith("/api/")) return json({ error: "sign in required", auth: "builtin" }, 401);

      const pub = /^\/([a-z-]+\.(?:svg|png|webp|webmanifest))$/.exec(path);
      if (pub) {
        const f = Bun.file(join(PUBLIC, pub[1]!));
        if (await f.exists()) return new Response(f);
      }
      switch (path) {
        case "/api/panel/layout":
          return json({ ok: true, layout: { order: { apps: [], agents: [], widgets: [] }, hidden: [], sizes: {}, hiddenWidgets: [], screens: null, frames: {}, widgetAlign: "start" } });
        case "/api/apps":
          return json({ ok: true, apps: FIXTURE.apps });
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
        case "/api/agents/runs":
          return json({ ok: true, runs: [{ id: "r1", agent: "notes/writer", status: "running", message: "Tidy up last week's meeting notes", sessionId: "sess-r1", sid: "sess-r1", trigger: "chat" }] });
        case "/api/team":
          return json({ ok: true, members: [] });
        case "/api/peers":
          return json({ ok: true, peers: [] });
        case "/api/router":
          return json({ ok: true, enabled: false });
        case "/api/app-catalog/updates":
          return json({ ok: true, count: 0 });
        case "/api/usage":
          return json({ ok: true, usage: [] });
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
        if (what === "sessions") return id ? json({ ok: true, messages: [] }) : json({ ok: true, sessions: [...runs.values()].filter((r) => r.agent === agentId).map((r) => ({ sid: r.sessionId, title: r.message.slice(0, 60), ts: now })) });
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
      const app = /^\/apps\/([a-z]+)\/(.*)$/.exec(path);
      if (app) {
        const a = FIXTURE.apps.find((x) => x.name === app[1]);
        if (a) return new Response(appPage(app[2] === "page2" ? `${a.title} · page 2` : a.title, path), { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (path === "/" || path === "/index.html") return new Response(`<!doctype html><title>Fake Space</title><h1>The fake Space's own panel page</h1>`, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (path.endsWith("/watch") || path.endsWith("/stream")) return new Response(": quiet\n\n", { headers: { "content-type": "text/event-stream" } });
      if (path.startsWith("/api/")) return json({ ok: true });
      return new Response("not found", { status: 404 });
    },
  });
  spaceUrl = `http://127.0.0.1:${server.port}`;
  return {
    url: spaceUrl,
    port: server.port!,
    accessUrl: access.url.origin,
    hits,
    writes,
    get mode() {
      return state.mode;
    },
    setMode(m) {
      state.mode = m;
    },
    get unread() {
      return state.unread;
    },
    set unread(n: number) {
      state.unread = n;
    },
    addThread(t) {
      extra.unshift({ level: "info", count: 1, done: false, unread: true, lastAt: new Date().toISOString(), ...t });
    },
    runs,
    stop() {
      server.stop(true);
      access.stop(true);
    },
  };
}

if (import.meta.main) {
  const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
  const s = startFakeSpace({ port: Number(arg("port") ?? 8790), mode: (arg("mode") as FakeMode | undefined) ?? "ready" });
  console.log(`fake Space at ${s.url} (mode ${s.mode}; access layer at ${s.accessUrl})`);
}
