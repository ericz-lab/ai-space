import { answers, goldenFile } from "./testing-golden.ts";

// `space app catalog`, and `space app install|upgrade NAME`: transcripts in __golden__/catalog.txt.
const g = goldenFile(import.meta.path);

const publisher = { id: "ericz-lab", name: "Eric Z Lab", keyId: "ed25519:4f2a", trusted: true };
const entry = (over: Record<string, unknown> = {}) => ({
  name: "notes",
  title: { en: "Notes", zh: "笔记" },
  needs: [],
  publisher,
  latest: { version: "1.2.0", tag: "v1.2.0", sourcePackage: true },
  installed: null,
  state: "available",
  ...over,
});
const view = (over: Record<string, unknown> = {}) => ({
  sources: [{ url: "https://store.example/catalog.json", ok: true, apps: 3 }],
  apps: [
    entry(),
    entry({ name: "board", title: { en: "Board" }, needs: ["model", "storage"], installed: { version: "0.3.0", origin: "package", ref: null, dev: false }, state: "update" }),
    entry({ name: "lab", title: { en: "Lab" }, latest: null, installed: { version: "0.1.0", origin: "source", ref: "main", dev: true }, state: "dev", publisher: { ...publisher, name: "Someone", trusted: false } }),
  ],
  git: true,
  ...over,
});
const ok = (result: Record<string, unknown>) => ({ status: 200, body: { result: { app: "notes", version: "1.2.0", action: "installed", from: "package", ...result } } });
const trustRequired = { status: 403, body: { ok: false, code: "trust-required", error: "publisher not trusted", publisher: { name: "Eric Z Lab", keyId: "ed25519:4f2a", url: "https://ericz.example" } } };

g.case("catalog: every app with its release, install and publisher", ["app", "catalog"], (t) => t.scripted.reply({ status: 200, body: view() }));
g.case("catalog --refresh asks for a fresh copy", ["app", "catalog", "--refresh"], (t) => t.scripted.reply({ status: 200, body: view({ apps: [entry()] }) }));
g.case("catalog: a source down, one showing its last copy", ["app", "catalog"], (t) =>
  t.scripted.reply({
    status: 200,
    body: view({
      sources: [
        { url: "https://a.example/catalog.json", ok: false, stale: true, error: "timeout", apps: 2 },
        { url: "https://b.example/catalog.json", ok: false, apps: 0 },
      ],
      apps: [entry()],
    }),
  }),
);
g.case("catalog: none configured", ["app", "catalog"], (t) => t.scripted.reply({ status: 200, body: view({ sources: [], apps: [] }) }));
g.case("catalog --json", ["app", "catalog", "--json"], (t) => t.scripted.reply({ status: 200, body: view({ apps: [] }) }));
g.case("catalog takes no argument", ["app", "catalog", "notes"]);

g.case("install NAME: the signed package", ["app", "install", "notes"], (t) => t.scripted.reply(ok({ dir: "/srv/space/app-src/notes", source: { dir: "/srv/space/app-src/notes", action: "copied" } })));
g.case("install NAME --source: cloned and built", ["app", "install", "notes", "--source"], (t) => t.scripted.reply(ok({ from: "source", ref: "v1.2.0", dir: "/srv/space/app-src/notes" })));
g.case("install NAME --ref: from source at that ref", ["app", "install", "notes", "--ref", "main", "--trust", "--no-source"], (t) => t.scripted.reply(ok({ from: "source", ref: "main" })));
g.case("install --with-source --quiet: no progress line", ["app", "install", "notes", "--with-source", "--quiet"], (t) => t.scripted.reply(ok({})));
g.case("install --json", ["app", "install", "notes", "--json"], (t) => t.scripted.reply(ok({})));
g.case("install: --source and --package exclude each other", ["app", "install", "notes", "--source", "--package"]);
g.case("install: NAME is required", ["app", "install"]);
g.case("install: one NAME only", ["app", "install", "notes", "board"]);
g.case("install: a publisher not trusted, no terminal", ["app", "install", "notes"], (t) => t.scripted.reply(trustRequired));
g.case("install: a publisher not trusted, trusted on the terminal", ["app", "install", "notes"], (t) => {
  answers(t, "yes");
  t.scripted.reply(trustRequired, ok({}));
});
g.case("install: a publisher not trusted, refused on the terminal", ["app", "install", "notes"], (t) => {
  answers(t, "n");
  t.scripted.reply(trustRequired);
});
g.case("install: a publisher without a page, no terminal", ["app", "install", "notes"], (t) =>
  t.scripted.reply({ status: 403, body: { ok: false, code: "trust-required", publisher: { name: "Someone", keyId: "ed25519:77" } } }),
);
g.case("install --ref with a slash still names a catalog app", ["app", "install", "--ref", "feature/x", "notes"], (t) => t.scripted.reply(ok({ from: "source", ref: "feature/x" })));
g.case("install: trust required without the publisher is an error", ["app", "install", "notes"], (t) => t.scripted.reply({ status: 403, body: { ok: false, code: "trust-required", error: "no publisher" } }));
g.case("install: another refusal", ["app", "install", "notes"], (t) => t.scripted.reply({ status: 404, body: { ok: false, error: "no app notes in the catalog" } }));

const nameConflict = { status: 409, body: { ok: false, code: "name-conflict", error: "the installed notes is not the one Someone publishes", publisher: { name: "Someone", keyId: "ed25519:77" } } };
g.case("install: another app has the name, no terminal", ["app", "install", "notes"], (t) => t.scripted.reply(nameConflict));
g.case("install: another app has the name, replaced and trusted on the terminal", ["app", "install", "notes"], (t) => {
  answers(t, "y");
  t.scripted.reply(nameConflict, trustRequired, ok({ action: "upgraded" }));
});
g.case("install --replace-app", ["app", "install", "notes", "--replace-app"], (t) => t.scripted.reply(ok({ action: "upgraded" })));

g.case("upgrade NAME: the new release", ["app", "upgrade", "notes"], (t) => t.scripted.reply(ok({ action: "upgraded", dir: "/srv/space/app-src/notes", source: { dir: "/srv/space/app-src/notes", action: "updated" } })));
g.case("upgrade --package", ["app", "upgrade", "notes", "--package"], (t) => t.scripted.reply(ok({ action: "upgraded" })));
g.case("upgrade: changed source kept", ["app", "upgrade", "notes"], (t) => t.scripted.reply(ok({ action: "upgraded", dir: "/srv/space/app-src/notes", source: { dir: "/srv/space/app-src/notes", action: "kept" } })));
g.case("upgrade --replace-source: changed source moved aside", ["app", "upgrade", "notes", "--replace-source"], (t) =>
  t.scripted.reply(ok({ action: "upgraded", dir: "/srv/space/app-src/notes", source: { dir: "/srv/space/app-src/notes", action: "replaced", saved: "/srv/space/app-src/notes.mine-1" } })),
);
g.case("upgrade: the source was changed here", ["app", "upgrade", "notes"], (t) => t.scripted.reply({ status: 409, body: { ok: false, code: "source-modified", error: "app-src/notes has changes of its own" } }));
g.case("upgrade --source: the source was changed here, no hint", ["app", "upgrade", "notes", "--source"], (t) => t.scripted.reply({ status: 409, body: { ok: false, code: "source-modified" } }));
g.case("upgrade: --operation-id is for a package file only", ["app", "upgrade", "notes", "--operation-id", "x"]);
g.case("upgrade: trusted on the terminal", ["app", "upgrade", "notes"], (t) => {
  answers(t, "y");
  t.scripted.reply(trustRequired, ok({ action: "upgraded" }));
});
g.case("install FILE goes to the package installer", ["app", "install", "./missing.spaceapp"]);
