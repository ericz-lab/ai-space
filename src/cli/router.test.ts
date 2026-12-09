import { before, goldenFile } from "./testing-golden.ts";

// `space router`: what each verb asks the Server and prints, in __golden__/router.txt.
const g = goldenFile(import.meta.path);

const status = (over: Record<string, unknown> = {}) => ({
  router: "caddy",
  domain: "ai-space.example",
  port: 443,
  file: "/srv/space/router/Caddyfile",
  routes: [
    { app: "notes", host: "notes.ai-space.example", target: "127.0.0.1:4101", status: "ok" },
    { app: "board", host: "board.ai-space.example", target: "127.0.0.1:4102", status: "down" },
  ],
  lastSync: { at: before(3 * 60_000), ok: true, changed: true },
  ...over,
});
const sync = (s: Record<string, unknown>) => ({ status: 200, body: { sync: { at: before(0), ...s } } });

g.case("show: routes and the last sync written", ["router", "show"], (t) => t.scripted.reply({ status: 200, body: status() }));
g.case("show: the last sync unchanged", ["router", "show"], (t) => t.scripted.reply({ status: 200, body: status({ lastSync: { at: before(90_000), ok: true, changed: false } }) }));
g.case("show: the last sync failed, no routes", ["router", "show"], (t) =>
  t.scripted.reply({ status: 200, body: status({ routes: [], lastSync: { at: before(2 * 3_600_000), ok: false, changed: false, error: "caddy reload: exit 1" } }) }),
);
g.case("show: the last sync failed without a reason", ["router", "show"], (t) => t.scripted.reply({ status: 200, body: status({ routes: [], lastSync: { at: before(60_000), ok: false, changed: false } }) }));
g.case("show: never synced", ["router", "show"], (t) => t.scripted.reply({ status: 200, body: status({ routes: [], lastSync: undefined }) }));
g.case("show --json passes the body through", ["router", "show", "--json"], (t) => t.scripted.reply({ status: 200, body: status({ routes: [] }) }));
g.case("show takes no argument", ["router", "show", "extra"]);

g.case("sync: written and reloaded", ["router", "sync"], (t) => t.scripted.reply(sync({ ok: true, changed: true })));
g.case("sync: unchanged", ["router", "sync"], (t) => t.scripted.reply(sync({ ok: true, changed: false })));
g.case("sync: failed exits 1", ["router", "sync"], (t) => t.scripted.reply(sync({ ok: false, changed: false, error: "port 443 in use" })));
g.case("sync: failed without a reason", ["router", "sync"], (t) => t.scripted.reply(sync({ ok: false, changed: false })));
g.case("sync --json: failed exits 1", ["router", "sync", "--json"], (t) => t.scripted.reply(sync({ ok: false, changed: false })));
g.case("sync --json: ok exits 0", ["router", "sync", "--json"], (t) => t.scripted.reply(sync({ ok: true, changed: true })));
g.case("sync takes no argument", ["router", "sync", "now"]);
g.case("help: the verbs", ["router", "help"]);
g.case("the Server refuses", ["router", "sync"], (t) => t.scripted.reply({ status: 500, body: { ok: false, error: "router not configured" } }));
