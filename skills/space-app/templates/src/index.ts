/**
 * Minimal ai-space app service. Contract (docs/app-spec.md, "service"):
 * read PORT, bind 127.0.0.1 only, answer GET /healthz with 200, log to stdout,
 * exit on SIGTERM within 10 seconds. Replace the handlers, keep the contract.
 */

const port = Number(process.env.PORT ?? 8710);
const publicBase = (process.env.PUBLIC_BASE ?? "").replace(/\/$/, "");

type WidgetItem = { text: string; url?: string; time?: string };

/** Widget feed: at most twenty items, newest first. Return { ok: false, error } when the data is unavailable. */
async function widget(): Promise<{ ok: true; items: WidgetItem[] } | { ok: false; error: string }> {
  return { ok: true, items: [{ text: "Hello from my-app", url: publicBase || undefined, time: new Date().toISOString() }] };
}

/** One round of work for the `refresh` task. Report honestly; the scheduler records the verdict. */
async function refresh(): Promise<{ status: "ok" | "error" | "skipped"; error?: string }> {
  return { status: "ok" };
}

/**
 * The app's page, a bare start. Inside ai-space the header marked `data-space-bar` folds away and the panel's
 * one header stands over the page, with the controls marked `data-space-item` in it (docs/app-spec.md#the-system-bar).
 * New conversation up there is the one way in to the AI: the page says what is on screen and reads its data again
 * after an answer (docs/app-spec.md#one-way-in-to-the-ai). usage.js counts the time in use, feedback.js is
 * Fix this. Keep these lines in every page; the first real page also gets the page rules of docs/app-spec.md#page-rules.
 */
const page = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>my-app</title>
    <script>if (self !== top && /^space-bar /.test(name)) document.write('<script src="/_space/bar.js"><\\/script>');</script>
    <script src="/_space/usage.js" defer></script>
    <script src="/_space/feedback.js" defer></script>
    <script src="/_space/talk.js" defer></script>
    <style>
      :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
      :root[data-theme="light"] { color-scheme: light; }
      :root[data-theme="dark"] { color-scheme: dark; }
      body { margin: 0; }
      header { padding: 0.5rem 1rem; border-bottom: 1px solid color-mix(in srgb, currentColor 15%, transparent); }
      h1 { margin: 0; font-size: 1.05rem; }
      main { padding: 1rem; }
    </style>
  </head>
  <body>
    <header data-space-bar><h1>my-app</h1></header>
    <main id="latest"></main>
    <script type="module">
      async function load() {
        const answer = await fetch("/api/widget").then((r) => r.json()).catch((e) => ({ ok: false, error: String(e) }));
        const lines = answer.ok ? answer.items.map((i) => i.text) : [answer.error];
        document.querySelector("#latest").replaceChildren(...lines.map((text) => Object.assign(document.createElement("p"), { textContent: text })));
        // Names and ids of what is on screen, again whenever it changes. Not there on the app's bare port.
        window.spaceTalk?.context(answer.ok ? { summary: "my-app: " + lines.length + " latest" } : null);
      }
      await load();
      window.spaceTalk?.onAnswer(load);
    </script>
  </body>
</html>
`;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  routes: {
    "/": () => new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }),
    "/healthz": () => new Response("ok"),
    "/api/widget": async () => json(await widget()),
    "/jobs/refresh": { POST: async () => json(await refresh()) },
  },
  fetch: () => new Response("not found", { status: 404 }),
});

console.log(`[my-app] listening on http://127.0.0.1:${server.port}`);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    console.log(`[my-app] ${signal}, shutting down`);
    server.stop();
    setTimeout(() => process.exit(0), 8_000).unref();
  });
}
